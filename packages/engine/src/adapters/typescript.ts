import { createHash } from "node:crypto";
import ts from "typescript";
import { collectReferences } from "./ts-references.js";
import { collectTestCalls } from "./ts-tests.js";
import { collectRouteCalls } from "./ts-routes.js";
import type { Diagnostic, ExportFact, ImportFact, MemberFact, ParamFact, ParseResult, SymbolFact, SymbolKind } from "../types.js";

function scriptKindOf(path: string): ts.ScriptKind {
  const lower = path.toLowerCase();
  if (lower.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (lower.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.(ts|mts|cts)$/.test(lower)) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function normalise(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Hash of the token stream, so whitespace, comment and semicolon-only edits do not count as modifications. */
function tokenHash(texts: string[], variant: ts.LanguageVariant): string {
  const h = createHash("sha1");
  for (const text of texts) {
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, variant, text);
    for (let t = scanner.scan(); t !== ts.SyntaxKind.EndOfFileToken; t = scanner.scan()) {
      // optional statement terminators are formatting, not behaviour
      if (t === ts.SyntaxKind.SemicolonToken) continue;
      h.update(scanner.getTokenText());
      h.update("\u0000");
    }
    h.update("\u0001");
  }
  return h.digest("hex");
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === kind) ?? false);
}

export function extractTypeScript(path: string, text: string): ParseResult {
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKindOf(path));
  const variant = sf.languageVariant;
  const rawDiagnostics = ((sf as unknown as { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics ?? []) as ts.Diagnostic[];
  const diagnostics: Diagnostic[] = rawDiagnostics.slice(0, 50).map((d) => ({
    line: sf.getLineAndCharacterOfPosition(d.start ?? 0).line + 1,
    message: ts.flattenDiagnosticMessageText(d.messageText, " "),
  }));

  const imports: ImportFact[] = [];
  const exports: ExportFact[] = [];
  const symbols: SymbolFact[] = [];
  const localExports = new Set<string>();
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const startLine = (n: ts.Node) => lineOf(n.getStart(sf));
  const endLine = (n: ts.Node) => lineOf(Math.max(n.getStart(sf), n.getEnd() - 1));
  const src = (n: ts.Node) => n.getText(sf);

  const paramFacts = (params: readonly ts.ParameterDeclaration[]): ParamFact[] =>
    params
      .filter((p) => !(ts.isIdentifier(p.name) && p.name.text === "this"))
      .map((p) => ({
        name: normalise(src(p.name)),
        kind: p.dotDotDotToken ? ("rest" as const) : ("positional" as const),
        optional: Boolean(p.questionToken || p.initializer || p.dotDotDotToken),
        hasDefault: Boolean(p.initializer),
        ...(p.type ? { type: normalise(src(p.type)) } : {}),
      }));

  const signatureOf = (name: string, fn: ts.SignatureDeclarationBase): string => {
    const tp = fn.typeParameters ? `<${fn.typeParameters.map((t) => normalise(src(t))).join(", ")}>` : "";
    const params = fn.parameters.map((p) => normalise(src(p))).join(", ");
    const ret = fn.type ? `: ${normalise(src(fn.type))}` : "";
    return `${name}${tp}(${params})${ret}`;
  };

  const push = (s: Omit<SymbolFact, "id">) => {
    const same = symbols.filter((x) => x.qualifiedName === s.qualifiedName).length;
    symbols.push({ ...s, id: same === 0 ? s.qualifiedName : `${s.qualifiedName}#${same + 1}` });
  };

  const functionLike = (
    node: ts.FunctionDeclaration | ts.MethodDeclaration | ts.ConstructorDeclaration | ts.GetAccessorDeclaration | ts.SetAccessorDeclaration,
    name: string,
    qualifiedName: string,
    kind: SymbolKind,
    exported: boolean,
    isStatic: boolean,
  ): Omit<SymbolFact, "id"> => ({
    name,
    qualifiedName,
    kind,
    exported,
    startLine: startLine(node),
    endLine: endLine(node),
    signature: signatureOf(name, node),
    params: paramFacts(node.parameters),
    ...(node.type ? { returnType: normalise(src(node.type)) } : {}),
    ...(isStatic ? { isStatic: true } : {}),
    bodyHash: tokenHash([node.body ? src(node.body) : "", node.parameters.map(src).join(","), node.type ? src(node.type) : ""], variant),
  });

  /** Merges overload signatures into the implementation, which owns the span and the body hash. */
  const functionGroup = (decls: ts.FunctionDeclaration[], name: string, exported: boolean) => {
    const impl = decls.find((d) => d.body) ?? decls[decls.length - 1]!;
    const base = functionLike(impl, name, name, "function", exported, false);
    const overloads = decls.filter((d) => !d.body);
    if (decls.length > 1) {
      if (overloads.length > 0) base.signature = overloads.map((d) => signatureOf(name, d)).join(" | ");
      base.startLine = startLine(decls[0]!);
    }
    push(base);
  };

  const interfaceMembers = (members: readonly ts.TypeElement[]): MemberFact[] => {
    const out: MemberFact[] = [];
    for (const m of members) {
      if (ts.isPropertySignature(m) || ts.isMethodSignature(m)) {
        out.push({
          name: m.name ? normalise(src(m.name)) : "?",
          optional: Boolean(m.questionToken),
          readonly: hasModifier(m, ts.SyntaxKind.ReadonlyKeyword),
          type: ts.isPropertySignature(m) ? (m.type ? normalise(src(m.type)) : "any") : normalise(src(m)),
        });
      } else {
        out.push({ name: `[${m.kind}]`, optional: false, readonly: false, type: normalise(src(m)) });
      }
    }
    return out;
  };

  const classSymbols = (node: ts.ClassDeclaration, name: string, exported: boolean) => {
    const props = node.members.filter((m) => ts.isPropertyDeclaration(m));
    const heritage = (node.heritageClauses ?? []).map(src);
    push({
      name,
      qualifiedName: name,
      kind: "class",
      exported,
      startLine: startLine(node),
      endLine: endLine(node),
      signature: `class ${name}${node.typeParameters ? `<${node.typeParameters.map((t) => normalise(src(t))).join(", ")}>` : ""}${heritage.length ? " " + heritage.map(normalise).join(" ") : ""}`,
      bodyHash: tokenHash([heritage.join(" "), ...props.map(src)], variant),
    });
    const methodGroups = new Map<string, ts.MethodDeclaration[]>();
    for (const m of node.members) {
      const isStatic = hasModifier(m, ts.SyntaxKind.StaticKeyword);
      const hidden =
        hasModifier(m, ts.SyntaxKind.PrivateKeyword) ||
        hasModifier(m, ts.SyntaxKind.ProtectedKeyword) ||
        Boolean(m.name && ts.isPrivateIdentifier(m.name));
      const memberExported = exported && !hidden;
      if (ts.isMethodDeclaration(m) && m.name) {
        const key = `${isStatic ? "static " : ""}${normalise(src(m.name))}`;
        const group = methodGroups.get(key) ?? [];
        group.push(m);
        methodGroups.set(key, group);
      } else if (ts.isConstructorDeclaration(m)) {
        push(functionLike(m, "constructor", `${name}.constructor`, "method", exported, false));
      } else if ((ts.isGetAccessorDeclaration(m) || ts.isSetAccessorDeclaration(m)) && m.name) {
        const accessor = ts.isGetAccessorDeclaration(m) ? "get" : "set";
        const n = normalise(src(m.name));
        push(functionLike(m, `${accessor} ${n}`, `${name}.${accessor} ${n}`, "method", memberExported, isStatic));
      } else if (ts.isPropertyDeclaration(m) && m.name && m.initializer && (ts.isArrowFunction(m.initializer) || ts.isFunctionExpression(m.initializer))) {
        const fn = m.initializer;
        const n = normalise(src(m.name));
        push({
          name: n,
          qualifiedName: `${name}.${n}`,
          kind: "method",
          exported: memberExported,
          startLine: startLine(m),
          endLine: endLine(m),
          signature: signatureOf(n, fn),
          params: paramFacts(fn.parameters),
          ...(isStatic ? { isStatic: true } : {}),
          bodyHash: tokenHash([src(fn)], variant),
        });
      }
    }
    for (const [key, group] of methodGroups) {
      const isStatic = key.startsWith("static ");
      const n = isStatic ? key.slice(7) : key;
      const impl = group.find((g) => g.body) ?? group[group.length - 1]!;
      const hidden =
        hasModifier(impl, ts.SyntaxKind.PrivateKeyword) ||
        hasModifier(impl, ts.SyntaxKind.ProtectedKeyword) ||
        Boolean(impl.name && ts.isPrivateIdentifier(impl.name));
      const base = functionLike(impl, n, `${name}.${n}`, "method", exported && !hidden, isStatic);
      if (group.length > 1) {
        base.signature = group.filter((g) => !g.body).map((g) => signatureOf(n, g)).join(" | ") || base.signature;
        base.startLine = startLine(group[0]!);
      }
      push(base);
    }
  };

  /** `const x = require("m")` binds an import, so it must not also define a local symbol that would shadow the import binding. */
  const isRequireInit = (init: ts.Expression | undefined): boolean => {
    const e = init && ts.isAwaitExpression(init) ? init.expression : init;
    return !!e && ts.isCallExpression(e) && (e.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(e.expression) && e.expression.text === "require")) && e.arguments.length > 0 && ts.isStringLiteralLike(e.arguments[0]!);
  };

  const variableSymbol = (decl: ts.VariableDeclaration, exported: boolean) => {
    if (!exported && isRequireInit(decl.initializer)) return;
    if (!ts.isIdentifier(decl.name)) {
      // destructuring: every bound name is a variable defined by this statement
      const container = decl.parent.parent;
      const span = ts.isVariableStatement(container) ? container : decl;
      const bound: string[] = [];
      const collect = (n: ts.BindingName): void => {
        if (ts.isIdentifier(n)) bound.push(n.text);
        else for (const el of n.elements) if (ts.isBindingElement(el)) collect(el.name);
      };
      collect(decl.name);
      for (const name of bound) {
        push({ name, qualifiedName: name, kind: "variable", exported, startLine: startLine(span), endLine: endLine(span), bodyHash: tokenHash([decl.initializer ? src(decl.initializer) : "", name], variant) });
        if (exported) declExport(name, span);
      }
      return;
    }
    const name = decl.name.text;
    const init = decl.initializer;
    const container = decl.parent.parent;
    const span = ts.isVariableStatement(container) ? container : decl;
    if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
      push({
        name,
        qualifiedName: name,
        kind: "function",
        exported,
        startLine: startLine(span),
        endLine: endLine(span),
        signature: signatureOf(name, init),
        params: paramFacts(init.parameters),
        ...(init.type ? { returnType: normalise(src(init.type)) } : {}),
        bodyHash: tokenHash([src(init)], variant),
      });
    } else {
      push({
        name,
        qualifiedName: name,
        kind: "variable",
        exported,
        startLine: startLine(span),
        endLine: endLine(span),
        ...(decl.type ? { signature: `${name}: ${normalise(src(decl.type))}` } : {}),
        bodyHash: tokenHash([init ? src(init) : "", decl.type ? src(decl.type) : ""], variant),
      });
    }
  };

  const declExport = (name: string, node: ts.Node, localName?: string) => {
    exports.push({ name, kind: "declaration", ...(localName && localName !== name ? { localName } : {}), line: startLine(node) });
  };

  const functionDecls = new Map<string, ts.FunctionDeclaration[]>();
  const functionOrder: string[] = [];

  for (const stmt of sf.statements) {
    const exported = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
    const isDefault = hasModifier(stmt, ts.SyntaxKind.DefaultKeyword);

    if (ts.isImportDeclaration(stmt)) {
      const spec = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : "";
      const names: ImportFact["names"] = [];
      const clause = stmt.importClause;
      if (clause?.name) names.push({ imported: "default", local: clause.name.text });
      if (clause?.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) names.push({ imported: "*", local: clause.namedBindings.name.text });
        else for (const el of clause.namedBindings.elements) names.push({ imported: (el.propertyName ?? el.name).text, local: el.name.text });
      }
      imports.push({ specifier: spec, kind: "static", names, line: startLine(stmt), resolvable: true, ...(clause?.isTypeOnly ? { typeOnly: true } : {}) });
    } else if (ts.isImportEqualsDeclaration(stmt) && ts.isExternalModuleReference(stmt.moduleReference)) {
      const e = stmt.moduleReference.expression;
      imports.push({
        specifier: ts.isStringLiteralLike(e) ? e.text : "",
        kind: "require",
        names: [{ imported: "=", local: stmt.name.text }],
        line: startLine(stmt),
        resolvable: ts.isStringLiteralLike(e),
      });
    } else if (ts.isExportDeclaration(stmt)) {
      const line = startLine(stmt);
      const spec = stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : undefined;
      if (spec !== undefined) {
        const names: ImportFact["names"] = [];
        if (!stmt.exportClause) {
          names.push({ imported: "*", local: "*" });
          exports.push({ name: "*", kind: "star", from: spec, line });
        } else if (ts.isNamespaceExport(stmt.exportClause)) {
          names.push({ imported: "*", local: stmt.exportClause.name.text });
          exports.push({ name: stmt.exportClause.name.text, kind: "reexport", localName: "*", from: spec, line });
        } else {
          for (const el of stmt.exportClause.elements) {
            names.push({ imported: (el.propertyName ?? el.name).text, local: el.name.text });
            exports.push({ name: el.name.text, kind: "reexport", localName: (el.propertyName ?? el.name).text, from: spec, line });
          }
        }
        imports.push({ specifier: spec, kind: "reexport", names, line, resolvable: true, ...(stmt.isTypeOnly ? { typeOnly: true } : {}) });
      } else if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          const local = (el.propertyName ?? el.name).text;
          localExports.add(local);
          exports.push({ name: el.name.text, kind: "named", localName: local, line });
        }
      }
    } else if (ts.isExportAssignment(stmt)) {
      exports.push({ name: stmt.isExportEquals ? "=" : "default", kind: "default", ...(ts.isIdentifier(stmt.expression) ? { localName: stmt.expression.text } : {}), line: startLine(stmt) });
      if (ts.isIdentifier(stmt.expression)) localExports.add(stmt.expression.text);
    } else if (ts.isFunctionDeclaration(stmt)) {
      const name = stmt.name?.text ?? (isDefault ? "default" : undefined);
      if (name) {
        if (!functionDecls.has(name)) functionOrder.push(name);
        functionDecls.set(name, [...(functionDecls.get(name) ?? []), stmt]);
        if (exported) declExport(isDefault ? "default" : name, stmt, name);
      }
    } else if (ts.isClassDeclaration(stmt)) {
      const name = stmt.name?.text ?? (isDefault ? "default" : undefined);
      if (name) {
        classSymbols(stmt, name, exported);
        if (exported) declExport(isDefault ? "default" : name, stmt, name);
      }
    } else if (ts.isInterfaceDeclaration(stmt)) {
      push({
        name: stmt.name.text,
        qualifiedName: stmt.name.text,
        kind: "interface",
        exported,
        startLine: startLine(stmt),
        endLine: endLine(stmt),
        signature: `interface ${stmt.name.text}${stmt.typeParameters ? `<${stmt.typeParameters.map((t) => normalise(src(t))).join(", ")}>` : ""}${stmt.heritageClauses ? " " + stmt.heritageClauses.map((h) => normalise(src(h))).join(" ") : ""}`,
        members: interfaceMembers(stmt.members),
        bodyHash: tokenHash([src(stmt)], variant),
      });
      if (exported) declExport(stmt.name.text, stmt);
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      push({
        name: stmt.name.text,
        qualifiedName: stmt.name.text,
        kind: "type",
        exported,
        startLine: startLine(stmt),
        endLine: endLine(stmt),
        signature: `type ${stmt.name.text} = ${normalise(src(stmt.type))}`,
        ...(ts.isTypeLiteralNode(stmt.type) ? { members: interfaceMembers(stmt.type.members) } : {}),
        bodyHash: tokenHash([src(stmt.type)], variant),
      });
      if (exported) declExport(stmt.name.text, stmt);
    } else if (ts.isEnumDeclaration(stmt)) {
      push({
        name: stmt.name.text,
        qualifiedName: stmt.name.text,
        kind: "enum",
        exported,
        startLine: startLine(stmt),
        endLine: endLine(stmt),
        signature: `enum ${stmt.name.text} { ${stmt.members.map((m) => normalise(src(m.name))).join(", ")} }`,
        bodyHash: tokenHash([src(stmt)], variant),
      });
      if (exported) declExport(stmt.name.text, stmt);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        variableSymbol(decl, exported);
        if (exported && ts.isIdentifier(decl.name)) declExport(decl.name.text, stmt);
      }
    } else if (ts.isModuleDeclaration(stmt) && ts.isIdentifier(stmt.name)) {
      push({
        name: stmt.name.text,
        qualifiedName: stmt.name.text,
        kind: "namespace",
        exported,
        startLine: startLine(stmt),
        endLine: endLine(stmt),
        bodyHash: tokenHash([src(stmt)], variant),
      });
      if (exported) declExport(stmt.name.text, stmt);
    }
  }

  for (const name of functionOrder) {
    const decls = functionDecls.get(name)!;
    functionGroup(decls, name, decls.some((d) => hasModifier(d, ts.SyntaxKind.ExportKeyword)));
  }
  symbols.sort((a, b) => a.startLine - b.startLine || a.qualifiedName.localeCompare(b.qualifiedName));

  for (const s of symbols) {
    if (!s.exported && !s.qualifiedName.includes(".") && localExports.has(s.name)) s.exported = true;
  }

  // dynamic import() and require() anywhere in the file
  const visit = (node: ts.Node, nested: boolean): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isDynamic = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && callee.text === "require";
      if (isDynamic || isRequire) {
        const arg = node.arguments[0];
        const literal = arg !== undefined && ts.isStringLiteralLike(arg);
        // `await import("x")` binds through the await expression.
        const parent = node.parent && ts.isAwaitExpression(node.parent) ? node.parent.parent : node.parent;
        let local: ImportFact["names"] = [];
        if (parent && ts.isVariableDeclaration(parent)) {
          if (ts.isIdentifier(parent.name)) local = [{ imported: isRequire ? "=" : "*", local: parent.name.text }];
          else if (ts.isObjectBindingPattern(parent.name)) {
            // `const { a, b: c } = require("x")` binds named exports. Rest and nested patterns are skipped, so those uses stay file-level.
            for (const el of parent.name.elements) {
              if (el.dotDotDotToken || !ts.isIdentifier(el.name)) continue;
              const imported = el.propertyName ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName) ? el.propertyName.text : undefined) : el.name.text;
              if (imported !== undefined) local.push({ imported, local: el.name.text });
            }
          }
        }
        imports.push({
          specifier: literal ? arg.text : "",
          kind: isDynamic ? "dynamic" : "require",
          names: local,
          line: lineOf(node.getStart(sf)),
          resolvable: literal,
          ...(nested ? { nested: true } : {}),
        });
      }
    }
    const isFn = ts.isFunctionLike(node);
    ts.forEachChild(node, (c) => visit(c, nested || isFn));
  };
  visit(sf, false);
  imports.sort((a, b) => a.line - b.line);

  const tracked = new Set<string>();
  for (const imp of imports) if (!imp.nested && imp.kind !== "reexport") for (const n of imp.names) tracked.add(n.local);
  for (const sym of symbols) if (!sym.qualifiedName.includes(".")) tracked.add(sym.name);
  tracked.delete("default");
  const { refs, shadowed } = collectReferences(sf, tracked);

  const status = rawDiagnostics.length > 0 ? "partial" : "ok";
  const tests = collectTestCalls(sf);
  const routes = collectRouteCalls(sf);
  return { status, symbols, imports, exports, diagnostics, references: refs, shadowedReferences: shadowed, ...(tests.length ? { tests } : {}), ...(routes.length ? { routes } : {}) };
}
