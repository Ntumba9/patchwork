import { analyseSnapshot } from "./analyze.js";
import type { FactsCache } from "./cache.js";
import { buildGraph } from "./build-graph.js";
import { analyseDiff } from "./diff.js";
import { fileId, symbolNodeId, type Confidence, type DependencyGraph, type GraphEdge } from "./graph.js";
import { GitRepo } from "./git.js";
import type { ChangedFile, DiffAnalysis, FileRecord, SnapshotAnalysis, SymbolChange, SymbolFact } from "./types.js";

export interface ImpactOptions {
  /** Maximum number of graph hops from a changed component. Default 5. */
  maxDepth?: number;
  cache?: FactsCache;
  maxFileBytes?: number;
}

export type SeedChange = "added" | "deleted" | "modified" | "signature_changed" | "unexported" | "module_level";

export interface ImpactSeed {
  node: string;
  path: string;
  symbol?: string;
  kind: string;
  change: SeedChange;
  /** True when the change can break code that uses the component without that code changing. */
  potentiallyBreaking: boolean;
  /** Graph in which dependants were looked up: deleted components are looked up in the base graph. */
  graph: "base" | "head";
  note?: string;
}

export interface ImpactStep {
  from: string;
  to: string;
  kind: string;
  rule: string;
  confidence: Confidence;
  evidence: { path: string; line: number }[];
}

export interface Impact {
  node: string;
  path: string;
  symbol?: string;
  level: "direct" | "indirect";
  depth: number;
  /** Weakest confidence on the explaining path. */
  confidence: Confidence;
  /** Direct dependant of a seed whose change can break its users. */
  potentiallyBreaking: boolean;
  because: string;
  /** Edges from the changed component to this node, in the direction of dependency (this node depends on the changed component). */
  chain: ImpactStep[];
}

export interface InsufficientInfo {
  path?: string;
  reason: string;
}

export interface ImportChange {
  path: string;
  added: string[];
  removed: string[];
}

export interface DependencyChange {
  path: string;
  kind: "added" | "removed" | "changed";
  name: string;
  before?: string;
  after?: string;
  section: string;
}

export interface ImpactReport {
  analyzerVersion: string;
  base: string;
  head: string;
  maxDepth: number;
  seeds: ImpactSeed[];
  impacts: Impact[];
  affectedFiles: string[];
  importChanges: ImportChange[];
  dependencyChanges: DependencyChange[];
  /** Changed files that were not analysed at the symbol level, or findings the graph cannot settle. */
  insufficient: InsufficientInfo[];
  summary: {
    changedFiles: number;
    seeds: number;
    direct: number;
    indirect: number;
    potentiallyBreaking: number;
    insufficient: number;
    affectedFiles: number;
  };
  durationMs: number;
}

const SYMBOL_EDGES = new Set(["REFERENCES", "EXTENDS", "IMPLEMENTS", "IMPORTS_SYMBOL"]);
const RANK: Record<Confidence, number> = { CONFIRMED: 2, INFERRED: 1, UNRESOLVED: 0 };

function pathOfNode(id: string): string {
  const rest = id.replace(/^(file|sym):/, "");
  const i = rest.indexOf("#");
  return i === -1 ? rest : rest.slice(0, i);
}
function symbolOfNode(id: string): string | undefined {
  if (!id.startsWith("sym:")) return undefined;
  const rest = id.slice(4);
  const i = rest.indexOf("#");
  return i === -1 ? undefined : rest.slice(i + 1);
}

function findSymbol(rec: FileRecord | undefined, qualifiedName: string): SymbolFact | undefined {
  return rec?.facts?.symbols.find((s) => s.qualifiedName === qualifiedName);
}

function importSpecs(rec: FileRecord | undefined): Set<string> {
  const out = new Set<string>();
  for (const i of rec?.facts?.imports ?? []) {
    const spec = i.specifier || ".".repeat(i.level ?? 1);
    if (i.names.length > 0) for (const n of i.names) out.add(`${spec}:${n.imported}`);
    else out.add(spec);
  }
  return out;
}

function parseDeps(path: string, text: string | undefined): Map<string, { version: string; section: string }> | null {
  const out = new Map<string, { version: string; section: string }>();
  if (text === undefined) return out;
  if (/(^|\/)package\.json$/.test(path)) {
    try {
      const json = JSON.parse(text) as Record<string, unknown>;
      for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
        const block = json[section];
        if (block && typeof block === "object") for (const [k, v] of Object.entries(block)) out.set(`${section}:${k}`, { version: String(v), section });
      }
    } catch {
      return null;
    }
  } else if (/(^|\/)requirements[^/]*\.txt$/.test(path)) {
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.replace(/#.*/, "").trim();
      const m = /^([A-Za-z0-9_.-]+)\s*(.*)$/.exec(line);
      if (m && !line.startsWith("-")) out.set(`requirements:${m[1]!.toLowerCase()}`, { version: m[2] || "*", section: "requirements" });
    }
  }
  return out;
}

function isSourceLike(f: ChangedFile) {
  return f.kind === "source" || f.kind === "test-candidate";
}

/**
 * Change impact analysis between two revisions. Seeds are the changed components. Dependants are found by
 * walking graph edges backwards and each one carries the edge path that explains it.
 * Deleted components are looked up in the base graph, since the head graph no longer contains them.
 */
export async function analyseImpact(repo: GitRepo, baseRev: string, headRev: string, options: ImpactOptions = {}): Promise<ImpactReport> {
  return (await runImpact(repo, baseRev, headRev, options)).report;
}

export interface ImpactRun {
  report: ImpactReport;
  diff: DiffAnalysis;
  baseSnap: SnapshotAnalysis;
  headSnap: SnapshotAnalysis;
  baseGraph: DependencyGraph;
  headGraph: DependencyGraph;
}

/** Like analyseImpact, but also returns the intermediate analyses so later stages do not repeat them. */
export async function runImpact(repo: GitRepo, baseRev: string, headRev: string, options: ImpactOptions = {}): Promise<ImpactRun> {
  const started = performance.now();
  const maxDepth = options.maxDepth ?? 5;
  const snapOpts = { ...(options.cache ? { cache: options.cache } : {}), ...(options.maxFileBytes ? { maxFileBytes: options.maxFileBytes } : {}) };
  const diff = await analyseDiff(repo, baseRev, headRev, options.maxFileBytes ? { maxFileBytes: options.maxFileBytes } : {});
  const [baseSnap, headSnap] = await Promise.all([analyseSnapshot(repo, diff.base.commit, snapOpts), analyseSnapshot(repo, diff.head.commit, snapOpts)]);
  const [baseBuilt, headBuilt] = await Promise.all([buildGraph(repo, baseSnap), buildGraph(repo, headSnap)]);
  const texts = new Map<string, string>();
  const wanted = diff.files.filter((f) => f.language !== "other" && isSourceLike(f) && f.hunks.length > 0);
  const blobs = await repo.readBlobs(wanted.flatMap((f) => [f.baseBlob, f.headBlob].filter((x): x is string => Boolean(x))));
  for (const [sha, buf] of blobs) texts.set(sha, buf.toString("utf8"));
  const report = computeImpact(diff, baseSnap, headSnap, baseBuilt.graph, headBuilt.graph, maxDepth, texts);
  const [baseTexts, headTexts] = await readManifests(repo, diff);
  report.dependencyChanges = diffDependencies(baseTexts, headTexts, report.insufficient);
  report.summary.insufficient = report.insufficient.length;
  report.durationMs = Math.round(performance.now() - started);
  return { report, diff, baseSnap, headSnap, baseGraph: baseBuilt.graph, headGraph: headBuilt.graph };
}

async function readManifests(repo: GitRepo, diff: DiffAnalysis) {
  const manifests = diff.files.filter((f) => /(^|\/)(package\.json|requirements[^/]*\.txt)$/.test(f.path));
  const shas = manifests.flatMap((f) => [f.baseBlob, f.headBlob].filter((x): x is string => Boolean(x)));
  const blobs = await repo.readBlobs(shas);
  const text = (sha?: string) => (sha ? blobs.get(sha)?.toString("utf8") : undefined);
  const base = new Map<string, string | undefined>();
  const head = new Map<string, string | undefined>();
  for (const f of manifests) {
    base.set(f.path, text(f.baseBlob));
    head.set(f.path, text(f.headBlob));
  }
  return [base, head] as const;
}

function diffDependencies(base: Map<string, string | undefined>, head: Map<string, string | undefined>, insufficient: InsufficientInfo[]): DependencyChange[] {
  const out: DependencyChange[] = [];
  for (const path of base.keys()) {
    const b = parseDeps(path, base.get(path));
    const h = parseDeps(path, head.get(path));
    if (!b || !h) {
      insufficient.push({ path, reason: "manifest is not valid JSON on one side, so dependency changes could not be compared" });
      continue;
    }
    for (const [key, v] of h) {
      const name = key.slice(key.indexOf(":") + 1);
      const old = b.get(key);
      if (!old) out.push({ path, kind: "added", name, after: v.version, section: v.section });
      else if (old.version !== v.version) out.push({ path, kind: "changed", name, before: old.version, after: v.version, section: v.section });
    }
    for (const [key, v] of b) if (!h.has(key)) out.push({ path, kind: "removed", name: key.slice(key.indexOf(":") + 1), before: v.version, section: v.section });
  }
  return out.sort((x, y) => x.path.localeCompare(y.path) || x.name.localeCompare(y.name));
}

/** Edge filter for walking from a changed component to its dependants. Shared with test selection. */
export function dependantEdgeFilter(graph: DependencyGraph, symbolSeed: boolean): (e: GraphEdge) => boolean {
  if (!symbolSeed) return (e) => e.kind === "IMPORTS" || e.kind === "REFERENCES" || e.kind === "IMPORTS_SYMBOL";
  const moduleLevel = new Set<string>();
  for (const e of graph.edges) if (e.kind === "REFERENCES" && e.from.startsWith("file:")) moduleLevel.add(e.from);
  return (e) => SYMBOL_EDGES.has(e.kind) || (e.kind === "IMPORTS" && moduleLevel.has(e.to));
}

/** Pure impact computation over already built graphs. */
export function computeImpact(diff: DiffAnalysis, baseSnap: SnapshotAnalysis, headSnap: SnapshotAnalysis, baseGraph: DependencyGraph, headGraph: DependencyGraph, maxDepth: number, texts: ReadonlyMap<string, string> = new Map()): ImpactReport {
  const baseRecs = new Map(baseSnap.files.map((f) => [f.path, f]));
  const headRecs = new Map(headSnap.files.map((f) => [f.path, f]));
  const seeds: ImpactSeed[] = [];
  const insufficient: InsufficientInfo[] = [];
  const importChanges: ImportChange[] = [];

  const addSeed = (s: ImpactSeed) => seeds.push(s);

  for (const f of diff.files) {
    const oldPath = f.oldPath ?? f.path;
    if (f.language !== "other" && isSourceLike(f)) {
      const b = importSpecs(baseRecs.get(oldPath));
      const h = importSpecs(headRecs.get(f.path));
      const added = [...h].filter((x) => !b.has(x)).sort();
      const removed = [...b].filter((x) => !h.has(x)).sort();
      if (added.length || removed.length) importChanges.push({ path: f.path, added, removed });
    }

    if (f.symbolAnalysis === "unavailable") {
      if (isSourceLike(f) || f.kind === "config" || f.kind === "schema" || f.kind === "generated") {
        insufficient.push({ path: f.path, reason: `${f.kind} file changed and was not analysed: ${f.symbolAnalysisNote ?? "no analysis available"}` });
      }
      continue;
    }
    if (f.symbolAnalysis === "partial") insufficient.push({ path: f.path, reason: "syntax errors present; symbols may be missing from the comparison" });

    if (f.status === "deleted") {
      // every symbol is reported as deleted by the symbol comparison, plus the file itself
      addSeed({ node: fileId(oldPath), path: oldPath, kind: "file", change: "deleted", potentiallyBreaking: true, graph: "base", note: "file deleted" });
    }
    if (f.status !== "deleted" && f.status !== "added" && moduleLevelChanged(f, baseRecs.get(oldPath), headRecs.get(f.path), texts)) {
      addSeed({ node: fileId(f.path), path: f.path, kind: "file", change: "module_level", potentiallyBreaking: false, graph: "head", note: "lines changed outside any symbol (module level code, imports or exports)" });
    }
    for (const c of f.symbolChanges) seedFromChange(f, c, baseRecs, headRecs, baseGraph, headGraph, addSeed, insufficient);
  }

  const impacts = new Map<string, Impact>();
  const record = (graph: DependencyGraph, hits: Map<string, import("./graph.js").TraversalHit>, seedNodes: Map<string, ImpactSeed>) => {
    for (const id of hits.keys()) {
      const edges = graph.explain(hits, id);
      const first = edges[0]!;
      const seed = seedNodes.get(first.to) as ImpactSeed; // edges point from dependant to dependency
      const hit = hits.get(id)!;
      const conf = edges.reduce<Confidence>((acc, e) => (RANK[e.confidence] < RANK[acc] ? e.confidence : acc), "CONFIRMED");
      const steps: ImpactStep[] = [...edges].reverse().map((e) => ({ from: e.from, to: e.to, kind: e.kind, rule: e.rule, confidence: e.confidence, evidence: e.evidence.map((x) => ({ path: x.path, line: x.line })) }));
      const direct = hit.depth === 1;
      const impact: Impact = {
        node: id,
        path: pathOfNode(id),
        ...(symbolOfNode(id) ? { symbol: symbolOfNode(id)! } : {}),
        level: direct ? "direct" : "indirect",
        depth: hit.depth,
        confidence: conf,
        potentiallyBreaking: direct && seed.potentiallyBreaking,
        because: `${seed.change} ${seed.symbol ?? seed.path}`,
        chain: steps,
      };
      const key = id;
      const prev = impacts.get(key);
      const better = !prev || impact.depth < prev.depth || (impact.depth === prev.depth && RANK[impact.confidence] > RANK[prev.confidence]);
      if (better) impacts.set(key, { ...impact, potentiallyBreaking: impact.potentiallyBreaking || (prev?.depth === impact.depth && prev.potentiallyBreaking) });
      else if (impact.potentiallyBreaking && prev.depth === impact.depth) prev.potentiallyBreaking = true;
    }
  };

  const moduleLevelFilesOf = (g: DependencyGraph) => {
    const s = new Set<string>();
    for (const e of g.edges) if (e.kind === "REFERENCES" && e.from.startsWith("file:")) s.add(e.from);
    return s;
  };

  for (const side of ["head", "base"] as const) {
    const graph = side === "head" ? headGraph : baseGraph;
    const moduleLevel = moduleLevelFilesOf(graph);
    const symbolSeeds = new Map<string, ImpactSeed>();
    const fileSeeds = new Map<string, ImpactSeed>();
    for (const s of seeds) {
      if (s.graph !== side || s.change === "added" || !graph.nodes.has(s.node)) continue;
      (s.node.startsWith("sym:") ? symbolSeeds : fileSeeds).set(s.node, s);
    }
    if (symbolSeeds.size) {
      const hits = graph.traverse([...symbolSeeds.keys()], {
        direction: "in",
        maxDepth,
        edgeFilter: (e: GraphEdge) => SYMBOL_EDGES.has(e.kind) || (e.kind === "IMPORTS" && moduleLevel.has(e.to)),
      });
      record(graph, hits, symbolSeeds);
    }
    if (fileSeeds.size) {
      const hits = graph.traverse([...fileSeeds.keys()], { direction: "in", maxDepth, edgeFilter: (e: GraphEdge) => e.kind === "IMPORTS" || e.kind === "REFERENCES" || e.kind === "IMPORTS_SYMBOL" });
      record(graph, hits, fileSeeds);
    }
  }

  // Changed components are not their own dependants.
  const seedNodes = new Set(seeds.map((s) => s.node));
  for (const id of seedNodes) impacts.delete(id);

  // Findings the graph cannot settle.
  const changedPaths = new Set(diff.files.flatMap((f) => [f.path, ...(f.oldPath ? [f.oldPath] : [])]));
  const reportedStar = new Set<string>();
  for (const e of headGraph.edges) {
    if (e.kind === "UNRESOLVED" && String(e.meta?.reason ?? "").startsWith("star import")) {
      const from = pathOfNode(e.from);
      const line = e.evidence[0]?.line;
      const target = headGraph.outgoing(e.from).find((x) => x.kind === "IMPORTS" && x.evidence.some((ev) => ev.line === line) && changedPaths.has(pathOfNode(x.to)));
      if (target && !reportedStar.has(`${from}:${target.to}`)) {
        reportedStar.add(`${from}:${target.to}`);
        insufficient.push({ path: from, reason: `star import of changed module ${pathOfNode(target.to)} (line ${line}): which names are used is not tracked` });
      }
    }
  }
  const dynamic = headGraph.edges.filter((e) => e.kind === "UNRESOLVED" && String(e.meta?.reason ?? "").startsWith("dynamic specifier"));
  if (dynamic.length > 0 && seeds.length > 0) {
    insufficient.push({ reason: `${dynamic.length} dynamic import(s) with a non-literal specifier exist in the repository (for example ${pathOfNode(dynamic[0]!.from)}:${dynamic[0]!.evidence[0]?.line}); they may load changed code and cannot be resolved statically` });
  }
  for (const s of seeds) {
    if (s.kind === "method" && s.change !== "added" && !s.note?.includes("static")) {
      insufficient.push({ path: s.path, reason: `instance method ${s.symbol} changed: calls on instances (obj.method()) are not tracked, so callers may be missing from the impact list` });
    }
  }

  const impactList = [...impacts.values()].sort((a, b) => a.depth - b.depth || a.node.localeCompare(b.node));
  const affectedFiles = [...new Set(impactList.map((i) => i.path).filter((p) => !seeds.some((s) => s.path === p && s.change === "deleted")))].sort();
  const seen = new Set<string>();
  const uniqueInsufficient = insufficient.filter((i) => (seen.has(`${i.path}|${i.reason}`) ? false : (seen.add(`${i.path}|${i.reason}`), true)));
  return {
    analyzerVersion: diff.analyzerVersion,
    base: diff.base.commit,
    head: diff.head.commit,
    maxDepth,
    seeds: seeds.sort((a, b) => a.node.localeCompare(b.node)),
    impacts: impactList,
    affectedFiles,
    importChanges: importChanges.sort((a, b) => a.path.localeCompare(b.path)),
    dependencyChanges: [],
    insufficient: uniqueInsufficient,
    summary: {
      changedFiles: diff.files.length,
      seeds: seeds.length,
      direct: impactList.filter((i) => i.level === "direct").length,
      indirect: impactList.filter((i) => i.level === "indirect").length,
      potentiallyBreaking: impactList.filter((i) => i.potentiallyBreaking).length,
      insufficient: uniqueInsufficient.length,
      affectedFiles: affectedFiles.length,
    },
    durationMs: 0,
  };
}

const COMMENT_OR_BLANK = /^\s*(?:$|\/\/|\/\*|\*|#)/;

/**
 * True when a hunk touches a non-blank, non-comment line outside every symbol span, on either side.
 * Without file text (texts empty) every line counts, which over-reports.
 */
function moduleLevelChanged(f: ChangedFile, base: FileRecord | undefined, head: FileRecord | undefined, texts: ReadonlyMap<string, string>): boolean {
  const covered = (rec: FileRecord | undefined, line: number) => (rec?.facts?.symbols ?? []).some((s) => s.startLine <= line && line <= s.endLine);
  const codeLine = (rec: FileRecord | undefined, line: number) => {
    const text = rec ? texts.get(rec.blobSha) : undefined;
    if (text === undefined) return true;
    return !COMMENT_OR_BLANK.test(text.split("\n")[line - 1] ?? "");
  };
  for (const h of f.hunks) {
    for (let i = 0; i < h.newCount; i++) if (!covered(head, h.newStart + i) && codeLine(head, h.newStart + i)) return true;
    for (let i = 0; i < h.oldCount; i++) if (!covered(base, h.oldStart + i) && codeLine(base, h.oldStart + i)) return true;
  }
  return false;
}

function seedFromChange(
  f: ChangedFile,
  c: SymbolChange,
  baseRecs: Map<string, FileRecord>,
  headRecs: Map<string, FileRecord>,
  _baseGraph: DependencyGraph,
  _headGraph: DependencyGraph,
  addSeed: (s: ImpactSeed) => void,
  insufficient: InsufficientInfo[],
) {
  const oldPath = f.oldPath ?? f.path;
  const before = findSymbol(baseRecs.get(oldPath), c.qualifiedName);
  const after = findSymbol(headRecs.get(f.path), c.qualifiedName);
  const sym = c.change === "deleted" ? before : after;
  if (!sym) {
    insufficient.push({ path: f.path, reason: `symbol ${c.qualifiedName} changed but could not be located in the facts` });
    return;
  }
  const exportedRemoved = c.exportedBefore && !c.exportedAfter && c.change !== "deleted";
  const change: SeedChange = exportedRemoved ? "unexported" : c.change;
  const breaking = c.change === "deleted" || c.change === "signature_changed" || exportedRemoved;
  const side = c.change === "deleted" ? "base" : "head";
  const path = c.change === "deleted" ? oldPath : f.path;
  addSeed({
    node: symbolNodeId(path, sym.id),
    path,
    symbol: sym.qualifiedName,
    kind: sym.kind,
    change,
    potentiallyBreaking: breaking,
    graph: side,
    ...(sym.isStatic ? { note: "static" } : {}),
  });
}
