import { GitRepo } from "./git.js";
import { decodeSource } from "./parse.js";
import {
  DependencyGraph,
  externalId,
  fileId,
  symbolNodeId,
  unknownId,
  type Confidence,
} from "./graph.js";
import { PythonResolver } from "./resolve-py.js";
import { basename } from "./resolve-types.js";
import type { ModuleTarget } from "./resolve-types.js";
import { TsResolver } from "./resolve-ts.js";
import { resolveTypesIsolated, type TypeLimits, type TypeResolution, type TypeResolutionStats } from "./type-resolve.js";
import { throwIfAborted, withAbort, type FileRecord, type ImportFact, type ImportName, type ParseResult, type SnapshotAnalysis, type SymbolFact } from "./types.js";

type Cursor = { path?: string; dotted?: string };

type Binding =
  | { kind: "symbol"; path: string; symbolId: string; hops: number; confidence: Confidence }
  | { kind: "module"; cursor: Cursor; confidence: Confidence }
  | { kind: "external"; name: string }
  | { kind: "unknown"; reason: string };

interface Lookup {
  binding?: Binding;
  /** The name may be provided by a re-export the analysis could not follow. */
  opaque: boolean;
}

interface FileCtx {
  rec: FileRecord;
  facts: ParseResult;
  isPython: boolean;
  top: Map<string, SymbolFact>;
  byId: Map<string, SymbolFact>;
}

export interface BuildStats {
  files: number;
  imports: { total: number; toFile: number; external: number; unresolved: number };
  references: { total: number; resolved: number; external: number; unresolved: number; shadowedSkipped: number };
  typeResolution: TypeResolutionStats;
}

export interface BuildOptions {
  /** "auto" runs the type checker when the repository is small enough, "off" never does. Default "auto". */
  types?: "auto" | "off";
  typeLimits?: TypeLimits;
  /** Cooperative cancellation: checked between stages. Aborted builds throw CancelledError. */
  signal?: AbortSignal;
}

export interface BuiltGraph {
  graph: DependencyGraph;
  stats: BuildStats;
  durationMs: number;
}

const CONFIG_FILE = /(^|\/)(tsconfig[^/]*\.json|jsconfig\.json|package\.json)$/;

/** Reads the configuration files module resolution needs, then builds the graph. */
export async function buildGraph(repo: GitRepo, snapshot: SnapshotAnalysis, options: BuildOptions = {}): Promise<BuiltGraph> {
  throwIfAborted(options.signal);
  const wanted = snapshot.files.filter((f) => CONFIG_FILE.test(f.path) && f.size <= 512 * 1024 && !/(^|\/)node_modules\//.test(f.path));
  const blobs = await repo.readBlobs(wanted.map((f) => f.blobSha));
  const jsonText = new Map<string, string>();
  for (const f of wanted) {
    const buf = blobs.get(f.blobSha);
    if (buf) jsonText.set(f.path, buf.toString("utf8"));
  }
  let types: TypeResolution | undefined;
  if (options.types !== "off") {
    const tsFiles = snapshot.files.filter((f) => (f.language === "typescript" || f.language === "javascript") && f.facts && f.status !== "failed" && !f.skipReason);
    const sources = await repo.readBlobs(tsFiles.map((f) => f.blobSha));
    const inputs = tsFiles.flatMap((f) => {
      const buf = sources.get(f.blobSha);
      return buf ? [{ path: f.path, text: decodeSource(buf).text }] : [];
    });
    types = await withAbort(resolveTypesIsolated(inputs, jsonText, options.typeLimits), options.signal);
  }
  throwIfAborted(options.signal);
  return buildGraphFromFacts(snapshot, jsonText, types);
}

/** Pure graph construction from per-file facts. Deterministic for a given input. */
export function buildGraphFromFacts(snapshot: SnapshotAnalysis, jsonText: ReadonlyMap<string, string>, types?: TypeResolution): BuiltGraph {
  const started = performance.now();
  const allPaths = new Set(snapshot.files.filter((f) => f.skipReason !== "symlink" && f.skipReason !== "submodule").map((f) => f.path));
  const ts = new TsResolver(allPaths, jsonText);
  const py = new PythonResolver(allPaths);
  const graph = new DependencyGraph();
  const stats: BuildStats = {
    files: 0,
    imports: { total: 0, toFile: 0, external: 0, unresolved: 0 },
    references: { total: 0, resolved: 0, external: 0, unresolved: 0, shadowedSkipped: 0 },
    typeResolution: types?.stats ?? { enabled: false, files: 0, calls: 0, confirmed: 0, inferred: 0, untypedReceivers: 0, wideDispatches: 0, durationMs: 0, note: "not requested" },
  };

  const ctxs = new Map<string, FileCtx>();
  for (const rec of snapshot.files) {
    if (!rec.facts || rec.status === "failed") continue;
    const top = new Map<string, SymbolFact>();
    const byId = new Map<string, SymbolFact>();
    for (const s of rec.facts.symbols) {
      byId.set(s.id, s);
      if (!s.qualifiedName.includes(".") && !top.has(s.name)) top.set(s.name, s);
    }
    ctxs.set(rec.path, { rec, facts: rec.facts, isPython: rec.language === "python", top, byId });
  }

  const targetMemo = new Map<string, ModuleTarget>();
  const resolveSpec = (from: string, specifier: string, level: number, python: boolean): ModuleTarget => {
    const key = `${from}\u0000${specifier}\u0000${level}`;
    let t = targetMemo.get(key);
    if (!t) {
      t = python ? py.resolve(from, specifier, level) : ts.resolve(specifier, from);
      targetMemo.set(key, t);
    }
    return t;
  };
  const resolveImport = (from: string, imp: ImportFact, python: boolean): ModuleTarget =>
    imp.resolvable ? resolveSpec(from, imp.specifier, imp.level ?? 0, python) : { kind: "unresolved", reason: "dynamic specifier is not a string literal" };

  const lookupMemo = new Map<string, Lookup>();
  const visiting = new Set<string>();

  const symbolBinding = (path: string, symbolId: string, hops = 0, confidence: Confidence = "CONFIRMED"): Binding => ({ kind: "symbol", path, symbolId, hops, confidence });
  const worse = (a: Confidence, b: Confidence): Confidence => (a === "INFERRED" || b === "INFERRED" ? "INFERRED" : a);
  const bump = (b: Binding): Binding => (b.kind === "symbol" ? { ...b, hops: b.hops + 1 } : b);

  /** Resolves one name exported by a file. Follows re-exports, guarded against cycles. */
  const lookupExport = (path: string, name: string): Lookup => {
    const key = `${path}\u0000${name}`;
    const memo = lookupMemo.get(key);
    if (memo) return memo;
    if (visiting.has(key)) return { binding: { kind: "unknown", reason: "circular re-export" }, opaque: false };
    visiting.add(key);
    const result = computeLookup(path, name);
    visiting.delete(key);
    lookupMemo.set(key, result);
    return result;
  };

  const computeLookup = (path: string, name: string): Lookup => {
    const ctx = ctxs.get(path);
    if (!ctx) return { opaque: true };
    let opaque = false;
    if (ctx.isPython) {
      const sym = ctx.top.get(name);
      if (sym) return { binding: symbolBinding(path, sym.id), opaque: false };
      for (const imp of ctx.facts.imports) {
        if (imp.nested || (imp.kind !== "import" && imp.kind !== "from")) continue;
        for (const n of imp.names) {
          if (n.local !== name || n.local === "*") continue;
          // `from . import name` inside a package's own __init__ names a submodule, not a self-reference
          const t = resolveImport(path, imp, true);
          if (t.kind === "file" && t.path === path && n.imported === name) continue;
          return { binding: bump(bindImportName(path, imp, n)), opaque: false };
        }
      }
      if (basename(path) === "__init__.py") {
        const dotted = py.dottedFor(path);
        const sub = dotted !== undefined ? py.moduleFor(`${dotted}.${name}`) : undefined;
        if (sub) return { binding: { kind: "module", cursor: { path: sub }, confidence: "CONFIRMED" }, opaque: false };
      }
      if (ctx.facts.dynamicAll) opaque = true;
      for (const imp of ctx.facts.imports) {
        if (imp.nested || imp.kind !== "from" || !imp.names.some((n) => n.imported === "*")) continue;
        const t = resolveImport(path, imp, true);
        if (t.kind !== "file") {
          opaque = true;
          continue;
        }
        if (name.startsWith("_")) continue;
        const r = lookupExport(t.path, name);
        if (r.binding) return { binding: bump(r.binding), opaque: false };
        opaque ||= r.opaque;
      }
      return { opaque };
    }

    for (const e of ctx.facts.exports) {
      const exportName = e.name === "=" ? "default" : e.name;
      if (exportName !== name || e.kind === "star" || e.kind === "all") continue;
      if (e.kind === "reexport" && e.from !== undefined) {
        const t = resolveSpec(path, e.from, 0, false);
        if (t.kind === "file") {
          if (e.localName === "*") return { binding: { kind: "module", cursor: { path: t.path }, confidence: t.confidence }, opaque: false };
          const r = lookupExport(t.path, e.localName ?? name);
          if (r.binding) return { binding: bump(withConfidence(r.binding, t.confidence)), opaque: false };
          return { binding: { kind: "unknown", reason: r.opaque ? "name may come from an unfollowed re-export" : "re-exported name not found in target" }, opaque: false };
        }
        if (t.kind === "external") return { binding: { kind: "external", name: t.name }, opaque: false };
        return { binding: { kind: "unknown", reason: t.kind === "unresolved" ? t.reason : "unresolved re-export" }, opaque: false };
      }
      const local = e.localName ?? e.name;
      const sym = ctx.top.get(local);
      if (sym) return { binding: symbolBinding(path, sym.id), opaque: false };
      for (const imp of ctx.facts.imports) {
        if (imp.nested || imp.kind === "reexport") continue;
        for (const n of imp.names) if (n.local === local) return { binding: bindImportName(path, imp, n), opaque: false };
      }
      return { binding: { kind: "unknown", reason: "exported value is not a named declaration" }, opaque: false };
    }
    if (name !== "default") {
      for (const e of ctx.facts.exports) {
        if (e.kind !== "star" || e.from === undefined) continue;
        const t = resolveSpec(path, e.from, 0, false);
        if (t.kind !== "file") {
          opaque = true;
          continue;
        }
        const r = lookupExport(t.path, name);
        if (r.binding) return { binding: bump(withConfidence(r.binding, t.confidence)), opaque: false };
        opaque ||= r.opaque;
      }
    }
    return { opaque };
  };

  const withConfidence = (b: Binding, c: Confidence): Binding => (b.kind === "symbol" || b.kind === "module" ? { ...b, confidence: worse(b.confidence, c) } : b);

  /** The binding a file-local name gets from one imported name. */
  const bindImportName = (path: string, imp: ImportFact, n: ImportName): Binding => {
    const python = ctxs.get(path)?.isPython ?? false;
    const target = resolveImport(path, imp, python);
    if (target.kind === "external") return { kind: "external", name: target.name };
    if (target.kind === "unresolved") return { kind: "unknown", reason: target.reason };

    if (python && imp.kind === "import") {
      const alias = n.local !== n.imported.split(".")[0];
      const full = alias || !n.imported.includes(".") ? target : py.resolve(path, n.imported.split(".")[0] as string, 0);
      if (full.kind === "file") return { kind: "module", cursor: { path: full.path }, confidence: full.confidence };
      if (full.kind === "package-dir") return { kind: "module", cursor: { dotted: full.dotted }, confidence: "CONFIRMED" };
      if (full.kind === "external") return { kind: "external", name: full.name };
      return { kind: "unknown", reason: full.kind === "unresolved" ? full.reason : "unresolved" };
    }
    if (target.kind === "package-dir") {
      const sub = py.moduleFor(`${target.dotted}.${n.imported}`);
      if (sub) return { kind: "module", cursor: { path: sub }, confidence: "CONFIRMED" };
      return { kind: "unknown", reason: "name not found in namespace package" };
    }
    if (n.imported === "*" || n.imported === "=") return { kind: "module", cursor: { path: target.path }, confidence: target.confidence };
    const r = lookupExport(target.path, n.imported);
    if (r.binding) return withConfidence(r.binding, target.confidence);
    if (python) {
      const dotted = py.dottedFor(target.path);
      const sub = dotted !== undefined ? py.moduleFor(`${dotted}.${n.imported}`) : undefined;
      if (sub) return { kind: "module", cursor: { path: sub }, confidence: "CONFIRMED" };
    }
    return { kind: "unknown", reason: r.opaque ? "name may come from a re-export the analysis could not follow" : "name is not exported by the target module" };
  };

  // module-level names visible in each file
  const localMemo = new Map<string, Binding | undefined>();
  const localBinding = (path: string, name: string): Binding | undefined => {
    const key = `${path}\u0000${name}`;
    if (localMemo.has(key)) return localMemo.get(key);
    const ctx = ctxs.get(path) as FileCtx;
    let result: Binding | undefined;
    const sym = ctx.top.get(name);
    if (sym) result = symbolBinding(path, sym.id);
    else {
      for (const imp of ctx.facts.imports) {
        if (imp.nested || imp.kind === "reexport") continue;
        const n = imp.names.find((x) => x.local === name);
        if (n) {
          result = bindImportName(path, imp, n);
          break;
        }
      }
    }
    localMemo.set(key, result);
    return result;
  };

  const containerOf = (ctx: FileCtx, line: number): string => {
    let best: SymbolFact | undefined;
    for (const s of ctx.facts.symbols) {
      if (s.startLine <= line && line <= s.endLine && (!best || s.endLine - s.startLine <= best.endLine - best.startLine)) best = s;
    }
    return best ? symbolNodeId(ctx.rec.path, best.id) : fileId(ctx.rec.path);
  };

  const memberOf = (path: string, cls: SymbolFact, name: string): SymbolFact | undefined => ctxs.get(path)?.byId.get(`${cls.qualifiedName}.${name}`);

  // --- nodes
  for (const ctx of ctxs.values()) {
    stats.files++;
    const fid = fileId(ctx.rec.path);
    graph.addNode({ id: fid, kind: "file", label: ctx.rec.path, path: ctx.rec.path, language: ctx.rec.language });
    for (const s of ctx.facts.symbols) {
      const id = symbolNodeId(ctx.rec.path, s.id);
      const dot = s.qualifiedName.lastIndexOf(".");
      const parentQ = dot > 0 ? s.qualifiedName.slice(0, dot) : undefined;
      const parent = parentQ !== undefined ? ctx.byId.get(parentQ) : undefined;
      graph.addNode({
        id,
        kind: "symbol",
        label: s.qualifiedName,
        path: ctx.rec.path,
        language: ctx.rec.language,
        symbolKind: s.kind,
        qualifiedName: s.qualifiedName,
        exported: s.exported,
        startLine: s.startLine,
        endLine: s.endLine,
        ...(parent ? { parent: symbolNodeId(ctx.rec.path, parent.id) } : {}),
      });
      graph.addEdge({ from: fid, to: id, kind: "DEFINES", confidence: "CONFIRMED", rule: "parse", evidence: [{ path: ctx.rec.path, line: s.startLine }] });
    }
  }

  const ensureFileNode = (path: string) => {
    const id = fileId(path);
    if (!graph.nodes.has(id)) {
      const rec = snapshot.files.find((f) => f.path === path);
      graph.addNode({ id, kind: "file", label: path, path, ...(rec ? { language: rec.language } : {}) });
    }
  };

  const unresolvedEdge = (path: string, imp: ImportFact, reason: string) => {
    const written = imp.specifier || (imp.level ? ".".repeat(imp.level) : "");
    const label = written || "(dynamic)";
    const uid = unknownId(path, imp.line, label);
    graph.addNode({ id: uid, kind: "unknown", label, path });
    graph.addEdge({
      from: fileId(path),
      to: uid,
      kind: "UNRESOLVED",
      confidence: "UNRESOLVED",
      rule: "unresolved-import",
      evidence: [{ path, line: imp.line, note: written || "dynamic import" }],
      meta: { reason },
    });
  };

  // --- imports
  for (const ctx of ctxs.values()) {
    const path = ctx.rec.path;
    for (const imp of ctx.facts.imports) {
      stats.imports.total++;
      const target = resolveImport(path, imp, ctx.isPython);
      const lazy = Boolean(imp.nested) || imp.kind === "dynamic";
      const evidence = [{ path, line: imp.line, note: imp.specifier || undefined }].map((e) => (e.note === undefined ? { path: e.path, line: e.line } : e));
      const names = imp.names.map((n) => n.imported).filter((n) => n !== "*" && n !== "=");
      // `from . import sibling` inside a package: the parent package is always loaded first, so the
      // edge to its __init__ carries no information. Importing names defined there still gets an edge.
      const parentInit =
        ctx.isPython && target.kind === "file" && basename(target.path) === "__init__.py" && target.path !== path &&
        path.startsWith(target.path.slice(0, -"__init__.py".length)) &&
        imp.kind === "from" && imp.names.length > 0 &&
        imp.names.every((n) => n.imported !== "*" && bindImportName(path, imp, n).kind === "module");
      if (target.kind === "file" && target.path === path) {
        stats.imports.toFile++;
      } else if (target.kind === "file" && parentInit) {
        stats.imports.toFile++;
      } else if (target.kind === "file") {
        stats.imports.toFile++;
        ensureFileNode(target.path);
        graph.addEdge({
          from: fileId(path),
          to: fileId(target.path),
          kind: "IMPORTS",
          confidence: target.confidence,
          rule: target.rule,
          evidence,
          meta: { ...(imp.typeOnly ? { typeOnly: true } : {}), ...(lazy ? { lazy: true } : {}), ...(names.length ? { names } : {}) },
        });
      } else if (target.kind === "external") {
        stats.imports.external++;
        const eid = externalId(ctx.rec.language, target.name);
        graph.addNode({ id: eid, kind: "external", label: target.name, builtin: target.builtin });
        graph.addEdge({ from: fileId(path), to: eid, kind: "IMPORTS_EXTERNAL", confidence: "CONFIRMED", rule: "external-package", evidence, meta: { ...(imp.typeOnly ? { typeOnly: true } : {}) } });
      } else if (target.kind === "unresolved") {
        stats.imports.unresolved++;
        unresolvedEdge(path, imp, target.reason);
        continue;
      }

      for (const n of imp.names) {
        if (n.imported === "*" || n.imported === "=") {
          if (ctx.isPython && imp.kind === "from") unresolvedEdge(path, imp, "star import: uses of the imported names are not tracked");
          // A namespace bound inside a function body or by import() is not followed through member accesses,
          // so any export of the target could be what the code uses. Link all of them, marked INFERRED.
          else if ((imp.nested || imp.kind === "dynamic") && target.kind === "file") {
            const exportsOf = ctxs.get(target.path)?.facts.exports ?? [];
            for (const ex of exportsOf) {
              if (ex.name === "*" || ex.name === "default") continue;
              const b = bindImportName(path, imp, { imported: ex.name, local: ex.name });
              if (b.kind === "symbol") graph.addEdge({ from: fileId(path), to: symbolNodeId(b.path, b.symbolId), kind: "IMPORTS_SYMBOL", confidence: "INFERRED", rule: "nested-namespace-import", evidence: [{ path, line: imp.line, note: `${ex.name} (namespace bound inside a function or by import())` }], meta: { lazy: true } });
            }
          }
          continue;
        }
        if (imp.kind === "dynamic" && n.imported === "*") continue;
        if (target.kind !== "file" && target.kind !== "package-dir") continue;
        const b = bindImportName(path, imp, n);
        if (b.kind === "symbol") {
          graph.addEdge({
            from: fileId(path),
            to: symbolNodeId(b.path, b.symbolId),
            kind: "IMPORTS_SYMBOL",
            confidence: b.confidence,
            rule: b.hops > 0 ? "re-export-chain" : "named-export-lookup",
            evidence: [{ path, line: imp.line, note: n.imported }],
            meta: { ...(imp.typeOnly ? { typeOnly: true } : {}), ...(lazy ? { lazy: true } : {}) },
          });
        } else if (b.kind === "module" && b.cursor.path && !(target.kind === "file" && target.path === b.cursor.path)) {
          if (b.cursor.path === path) continue;
          ensureFileNode(b.cursor.path);
          graph.addEdge({ from: fileId(path), to: fileId(b.cursor.path), kind: "IMPORTS", confidence: b.confidence, rule: "py-submodule-import", evidence: [{ path, line: imp.line, note: n.imported }], meta: { ...(lazy ? { lazy: true } : {}) } });
        } else if (b.kind === "unknown") {
          unresolvedEdge(path, { ...imp, specifier: `${imp.specifier}:${n.imported}` }, b.reason);
        }
      }
    }
  }

  // --- references
  const classLike = new Set(["class", "enum", "namespace", "interface"]);
  for (const ctx of ctxs.values()) {
    const path = ctx.rec.path;
    stats.references.shadowedSkipped += ctx.facts.shadowedReferences ?? 0;
    for (const ref of ctx.facts.references ?? []) {
      stats.references.total++;
      const root = localBinding(path, ref.name);
      if (!root || root.kind === "external") {
        if (root) stats.references.external++;
        else stats.references.unresolved++;
        continue;
      }
      let target: { path: string; symbolId: string } | undefined;
      let rule = "lexical-scope";
      let confidence: Confidence = "CONFIRMED";
      const chain = ref.chain ?? [];

      const fromSymbol = (b: Extract<Binding, { kind: "symbol" }>, rest: string[]) => {
        const sym = ctxs.get(b.path)?.byId.get(b.symbolId);
        if (!sym) return;
        if (rest.length > 0 && classLike.has(sym.kind)) {
          const member = memberOf(b.path, sym, rest[0] as string);
          if (member) {
            target = { path: b.path, symbolId: member.id };
            rule = "class-member-access";
            confidence = b.confidence;
            return;
          }
        }
        target = { path: b.path, symbolId: b.symbolId };
        rule = b.hops > 0 ? "re-export-chain" : root.kind === "symbol" && root.path === path && ctx.top.get(ref.name)?.id === b.symbolId ? "lexical-scope" : "import-binding";
        confidence = b.confidence;
      };

      if (root.kind === "symbol") fromSymbol(root, chain);
      else if (root.kind === "module") {
        let cursor = root.cursor;
        let conf = root.confidence;
        for (let i = 0; i < chain.length && !target; i++) {
          const name = chain[i] as string;
          const cur = cursor.path ?? (cursor.dotted !== undefined ? py.moduleFor(cursor.dotted) : undefined);
          const dotted = cursor.dotted ?? (cursor.path !== undefined ? py.dottedFor(cursor.path) : undefined);
          const sub = ctx.isPython && dotted !== undefined ? py.moduleFor(`${dotted}.${name}`) : undefined;
          const hit = cur !== undefined ? lookupExport(cur, name) : { opaque: false };
          if (hit.binding?.kind === "symbol") {
            fromSymbol(hit.binding, chain.slice(i + 1));
            rule = "namespace-member";
            confidence = worse(hit.binding.confidence, conf);
          } else if (hit.binding?.kind === "module") {
            cursor = hit.binding.cursor;
            conf = worse(conf, hit.binding.confidence);
          } else if (sub) {
            cursor = { path: sub };
          } else break;
        }
      }
      if (!target) {
        stats.references.unresolved++;
        continue;
      }
      const from = containerOf(ctx, ref.line);
      const to = symbolNodeId(target.path, target.symbolId);
      if (from === to || !graph.nodes.has(to)) continue;
      stats.references.resolved++;
      graph.addEdge({
        from,
        to,
        kind: ref.use === "extends" ? "EXTENDS" : ref.use === "implements" ? "IMPLEMENTS" : "REFERENCES",
        confidence,
        rule,
        evidence: [{ path, line: ref.line, note: ref.use }],
        meta: { uses: [ref.use] },
      });
    }
  }

  // --- type-resolved member calls and constructors
  if (types?.stats.enabled) {
    const add = (fromPath: string, line: number, toPath: string, qn: string, use: string, rule: string, confidence: Confidence, note: string) => {
      const ctx = ctxs.get(fromPath);
      const target = ctxs.get(toPath)?.byId.get(qn);
      if (!ctx || !target) return;
      const from = containerOf(ctx, line);
      const to = symbolNodeId(toPath, target.id);
      if (from === to || !graph.nodes.has(to)) return;
      graph.addEdge({ from, to, kind: "REFERENCES", confidence, rule, evidence: [{ path: fromPath, line, note }], meta: { uses: [use] } });
    };
    for (const r of types.refs) add(r.fromPath, r.line, r.toPath, r.toQualifiedName, r.use, r.rule, r.confidence, r.note);
    // Calls on values typed any or unknown: link to same-named methods only when few methods share the name.
    const methodsByName = new Map<string, { path: string; qn: string }[]>();
    for (const ctx of ctxs.values()) {
      if (ctx.isPython) continue;
      for (const s of ctx.facts.symbols) if (s.kind === "method" && !s.isStatic && !s.name.includes(" ") && s.name !== "constructor") methodsByName.set(s.name, [...(methodsByName.get(s.name) ?? []), { path: ctx.rec.path, qn: s.qualifiedName }]);
    }
    for (const c of types.dynamicCalls) {
      const candidates = methodsByName.get(c.name) ?? [];
      if (candidates.length === 0 || candidates.length > 3) continue;
      for (const m of candidates) add(c.fromPath, c.line, m.path, m.qn, "call", "untyped-receiver-name-match", "INFERRED", `call to ${c.name} on a value typed any or unknown; matched by method name only`);
    }
    graph.typeResolution = {
      enabled: true,
      dynamicCalls: types.dynamicCalls.map((c) => ({ path: c.fromPath, line: c.line, name: c.name })),
      wideDispatches: types.wideDispatches.map((c) => ({ path: c.fromPath, line: c.line, name: c.name, targets: c.targets })),
    };
  } else if (types) {
    graph.typeResolution = { enabled: false, dynamicCalls: [], wideDispatches: [], ...(types.stats.note ? { note: types.stats.note } : {}) };
  }

  return { graph, stats, durationMs: Math.round((performance.now() - started) * 10) / 10 };
}
