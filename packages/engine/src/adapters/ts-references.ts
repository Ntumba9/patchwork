import ts from "typescript";
import type { RefFact, RefUse } from "../types.js";

function bindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) out.add(name.text);
  else for (const el of name.elements) if (ts.isBindingElement(el)) bindingNames(el.name, out);
}

function statementDeclarations(stmts: readonly ts.Statement[], out: Set<string>): void {
  for (const s of stmts) {
    if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) bindingNames(d.name, out);
    else if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s) || ts.isEnumDeclaration(s)) && s.name) out.add(s.name.text);
    else if (ts.isModuleDeclaration(s) && ts.isIdentifier(s.name)) out.add(s.name.text);
  }
}

function hoistedVars(node: ts.Node, out: Set<string>): void {
  if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
  if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.BlockScoped) === 0) {
    for (const d of node.declarations) bindingNames(d.name, out);
  }
  ts.forEachChild(node, (c) => hoistedVars(c, out));
}

/** Names introduced by this node's own scope, or undefined when the node does not open one. */
function scopeNames(node: ts.Node): Set<string> | undefined {
  const out = new Set<string>();
  if (ts.isFunctionLike(node) && !ts.isTypeNode(node)) {
    const fn = node as ts.SignatureDeclaration;
    for (const p of fn.parameters) bindingNames(p.name, out);
    if (ts.isFunctionExpression(node) && node.name) out.add(node.name.text);
    if (fn.typeParameters) for (const t of fn.typeParameters) out.add(t.name.text);
    const body = (node as ts.FunctionLikeDeclaration).body;
    if (body) {
      if (ts.isBlock(body)) statementDeclarations(body.statements, out);
      hoistedVars(body, out);
    }
    return out;
  }
  if (ts.isBlock(node) || ts.isModuleBlock(node)) {
    statementDeclarations(node.statements, out);
    return out;
  }
  if (ts.isCaseBlock(node)) {
    for (const c of node.clauses) statementDeclarations(c.statements, out);
    return out;
  }
  if ((ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) && node.initializer && ts.isVariableDeclarationList(node.initializer)) {
    for (const d of node.initializer.declarations) bindingNames(d.name, out);
    return out;
  }
  if (ts.isCatchClause(node) && node.variableDeclaration) {
    bindingNames(node.variableDeclaration.name, out);
    return out;
  }
  if (ts.isClassLike(node) && node.typeParameters) {
    for (const t of node.typeParameters) out.add(t.name.text);
    return out;
  }
  return undefined;
}

function isNamePosition(n: ts.Identifier, p: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(p) && p.name === n) return true;
  if (ts.isQualifiedName(p) && p.right === n) return true;
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isNamespaceExport(p) || ts.isImportEqualsDeclaration(p)) return true;
  if (ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) return true;
  if (ts.isJsxClosingElement(p)) return true;
  if (ts.isShorthandPropertyAssignment(p)) return false;
  const named = p as unknown as { name?: ts.Node; propertyName?: ts.Node };
  return named.name === n || named.propertyName === n;
}

/**
 * Finds uses of tracked module-level names. A use is skipped when a parameter, local declaration,
 * catch variable or loop variable in an enclosing scope shadows the name.
 */
export function collectReferences(sf: ts.SourceFile, tracked: ReadonlySet<string>): { refs: RefFact[]; shadowed: number } {
  const refs: RefFact[] = [];
  const seen = new Set<string>();
  let shadowed = 0;
  const scopes: Set<string>[] = [];

  const classify = (n: ts.Identifier): { chain: string[]; use: RefUse } => {
    let top: ts.Node = n;
    const chain: string[] = [];
    while (chain.length < 3) {
      const p: ts.Node = top.parent;
      if (ts.isPropertyAccessExpression(p) && p.expression === top && ts.isIdentifier(p.name)) {
        chain.push(p.name.text);
        top = p;
      } else if (ts.isQualifiedName(p) && p.left === top) {
        chain.push(p.right.text);
        top = p;
      } else break;
    }
    const p = top.parent;
    let use: RefUse = "read";
    if (ts.isCallExpression(p) && p.expression === top) use = "call";
    else if (ts.isNewExpression(p) && p.expression === top) use = "new";
    else if (ts.isExpressionWithTypeArguments(p)) {
      const clause = p.parent;
      use = ts.isHeritageClause(clause) && clause.token === ts.SyntaxKind.ImplementsKeyword ? "implements" : "extends";
    } else if (ts.isTypeReferenceNode(p) || ts.isTypeQueryNode(p) || ts.isQualifiedName(top) || ts.isImportTypeNode(p)) use = "type";
    else if (ts.isTypeReferenceNode(top.parent)) use = "type";
    return { chain, use };
  };

  const visit = (node: ts.Node): void => {
    const names = scopeNames(node);
    if (names) scopes.push(names);
    if (ts.isIdentifier(node) && tracked.has(node.text) && !isNamePosition(node, node.parent)) {
      if (scopes.some((s) => s.has(node.text))) shadowed++;
      else {
        const { chain, use } = classify(node);
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const key = `${node.text}|${chain.join(".")}|${use}|${line}`;
        if (!seen.has(key)) {
          seen.add(key);
          refs.push({ name: node.text, ...(chain.length ? { chain } : {}), line, use });
        }
      }
    }
    ts.forEachChild(node, visit);
    if (names) scopes.pop();
  };
  visit(sf);
  return { refs, shadowed };
}
