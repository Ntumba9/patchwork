import { analyseSnapshot } from "./analyze.js";
import type { FactsCache } from "./cache.js";
import { buildGraph } from "./build-graph.js";
import { analyseDiff } from "./diff.js";
import { fileId, symbolNodeId, type Confidence, type DependencyGraph, type GraphEdge } from "./graph.js";
import { GitRepo } from "./git.js";
import { throwIfAborted, type ChangedFile, type DiffAnalysis, type FileRecord, type SnapshotAnalysis, type SymbolChange, type SymbolFact } from "./types.js";

export interface ImpactOptions {
  /** Maximum number of graph hops from a changed component. Default 5. */
  maxDepth?: number;
  cache?: FactsCache;
  maxFileBytes?: number;
  /** Repositories with more tree entries than this are refused outright. Default 20000. */
  maxFiles?: number;
  /** "auto" resolves TypeScript instance calls with the type checker, "off" never does. Default "auto". */
  types?: "auto" | "off";
  /** Cooperative cancellation: checked between stages. Aborted runs throw CancelledError. */
  signal?: AbortSignal;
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
  /** True when the component declares its own type (return type or annotated variable), so a body-only change cannot alter it. */
  typed?: boolean;
}

export interface ImpactStep {
  from: string;
  to: string;
  kind: string;
  rule: string;
  confidence: Confidence;
  evidence: { path: string; line: number }[];
  /** How the source uses the target on this edge (call, new, read, type, extends, implements), when known. */
  uses?: string[];
}

/**
 * Why a component is on the impact list.
 * - direct_reference: it uses the changed component (call, instantiation, read) and the edge is confirmed.
 * - transitive_reference: it uses something that uses the changed component, through confirmed edges only.
 * - import_dependency: it imports the changed component or module. For a changed symbol this only matters if the import breaks
 *   (deleted or un-exported symbol) or the file also uses it. For a changed module it is a load-time dependency.
 * - structural_dependency: it extends or implements the changed class or interface.
 * - uncertain_dependency: some edge on the path is inferred or unresolved, so the relationship is not confirmed.
 */
export type ImpactClassification = "direct_reference" | "transitive_reference" | "import_dependency" | "structural_dependency" | "uncertain_dependency";

/**
 * - confirmed: counted as affected.
 * - uncertain: counted as affected, but the relationship is not established. Kept for recall, never presented as confirmed.
 * - import-only: imports a changed symbol and no use was found. Not counted as affected.
 * - type-only: only refers to the changed component as a type, and the change cannot alter its declared type. Not counted as affected.
 */
export type ImpactStatus = "confirmed" | "uncertain" | "import-only" | "type-only";

export interface ImpactEvidence {
  path: string;
  line: number;
  /** What happens at this location, for example "calls PaymentService.charge". */
  note: string;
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
  classification: ImpactClassification;
  status: ImpactStatus;
  /** One sentence on why the status and classification were assigned. */
  statusReason: string;
  /** Plain-language dependency chain, nearest the changed component last. */
  explanation: string;
  /** Source locations along the chain, one per edge. */
  evidence: ImpactEvidence[];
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
  /** Components counted as affected: confirmed and uncertain. */
  impacts: Impact[];
  /** Components found but not counted as affected (import-only, type-only), kept so the reasoning can be audited. */
  excluded: Impact[];
  /** Files with an affected component (confirmed or uncertain). */
  affectedFiles: string[];
  /** Subset of affectedFiles where every impact is uncertain. */
  uncertainFiles: string[];
  /** Files that import a changed symbol without using it, or only refer to it as a type. */
  nonImpactedFiles: { path: string; status: ImpactStatus; reason: string }[];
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
    uncertain: number;
    excluded: number;
    byClassification: Record<ImpactClassification, number>;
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
  throwIfAborted(options.signal);
  const snapOpts = { ...(options.cache ? { cache: options.cache } : {}), ...(options.maxFileBytes ? { maxFileBytes: options.maxFileBytes } : {}), ...(options.maxFiles ? { maxFiles: options.maxFiles } : {}), ...(options.signal ? { signal: options.signal } : {}) };
  const diff = await analyseDiff(repo, baseRev, headRev, options.maxFileBytes ? { maxFileBytes: options.maxFileBytes } : {});
  throwIfAborted(options.signal);
  const [baseSnap, headSnap] = await Promise.all([analyseSnapshot(repo, diff.base.commit, snapOpts), analyseSnapshot(repo, diff.head.commit, snapOpts)]);
  throwIfAborted(options.signal);
  const buildOpts = { ...(options.types ? { types: options.types } : {}), ...(options.signal ? { signal: options.signal } : {}) };
  const [baseBuilt, headBuilt] = await Promise.all([buildGraph(repo, baseSnap, buildOpts), buildGraph(repo, headSnap, buildOpts)]);
  throwIfAborted(options.signal);
  const texts = new Map<string, string>();
  const wanted = diff.files.filter((f) => f.language !== "other" && isSourceLike(f) && f.hunks.length > 0);
  const blobs = await repo.readBlobs(wanted.flatMap((f) => [f.baseBlob, f.headBlob].filter((x): x is string => Boolean(x))));
  for (const [sha, buf] of blobs) texts.set(sha, buf.toString("utf8"));
  const report = computeImpact(diff, baseSnap, headSnap, baseBuilt.graph, headBuilt.graph, maxDepth, texts);
  throwIfAborted(options.signal);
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
  const STATUS_RANK: Record<ImpactStatus, number> = { confirmed: 3, uncertain: 2, "import-only": 1, "type-only": 0 };
  const isTypeUse = (e: GraphEdge) => Boolean(e.meta?.typeOnly) || (e.meta?.uses !== undefined && e.meta.uses.length > 0 && e.meta.uses.every((u) => u === "type"));
  const record = (graph: DependencyGraph, hits: Map<string, import("./graph.js").TraversalHit>, seedNodes: Map<string, ImpactSeed>, skip?: (id: string) => boolean) => {
    for (const id of hits.keys()) {
      // `skip` hides ids without removing them from `hits`: explaining a path needs every intermediate hit.
      if (skip?.(id)) continue;
      let edges = graph.explain(hits, id);
      // A file reached through an import may also use something that is affected. Prefer that real use as the explanation.
      const own = edges[edges.length - 1]!;
      if (id.startsWith("file:") && own.kind === "IMPORTS_SYMBOL") {
        let best: { e: GraphEdge; d: number } | undefined;
        for (const e of graph.outgoing(id)) {
          if (e.kind !== "REFERENCES" && e.kind !== "EXTENDS" && e.kind !== "IMPLEMENTS") continue;
          const d = seedNodes.has(e.to) ? 0 : hits.get(e.to)?.depth;
          if (d !== undefined && (!best || d < best.d)) best = { e, d };
        }
        if (best) edges = [...(seedNodes.has(best.e.to) ? [] : graph.explain(hits, best.e.to)), best.e];
      }
      const seed = seedNodes.get(edges[0]!.to) as ImpactSeed; // edges point from dependant to dependency
      const depth = edges.length;
      const conf = edges.reduce<Confidence>((acc, e) => (RANK[e.confidence] < RANK[acc] ? e.confidence : acc), "CONFIRMED");
      const steps: ImpactStep[] = [...edges].reverse().map((e) => ({ from: e.from, to: e.to, kind: e.kind, rule: e.rule, confidence: e.confidence, evidence: e.evidence.map((x) => ({ path: x.path, line: x.line })), ...(e.meta?.uses ? { uses: e.meta.uses } : {}) }));
      const verdict = classifyImpact(edges, seed, isTypeUse);
      const direct = depth === 1;
      const impact: Impact = {
        node: id,
        path: pathOfNode(id),
        ...(symbolOfNode(id) ? { symbol: symbolOfNode(id)! } : {}),
        level: direct ? "direct" : "indirect",
        depth,
        confidence: conf,
        potentiallyBreaking: direct && seed.potentiallyBreaking,
        because: `${seed.change} ${seed.symbol ?? seed.path}`,
        classification: verdict.classification,
        status: verdict.status,
        statusReason: verdict.reason,
        explanation: explainChain(steps),
        evidence: evidenceOf(edges),
        chain: steps,
      };
      const prev = impacts.get(id);
      const better =
        !prev ||
        STATUS_RANK[impact.status] > STATUS_RANK[prev.status] ||
        (impact.status === prev.status && (impact.depth < prev.depth || (impact.depth === prev.depth && RANK[impact.confidence] > RANK[prev.confidence])));
      if (better) impacts.set(id, { ...impact, potentiallyBreaking: impact.potentiallyBreaking || (prev?.depth === impact.depth && prev.potentiallyBreaking) });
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
    const typedSeeds = new Map<string, ImpactSeed>();
    const symbolSeeds = new Map<string, ImpactSeed>();
    const fileSeeds = new Map<string, ImpactSeed>();
    for (const s of seeds) {
      if (s.graph !== side || s.change === "added" || !graph.nodes.has(s.node)) continue;
      if (!s.node.startsWith("sym:")) fileSeeds.set(s.node, s);
      else if (s.typed && s.change === "modified") typedSeeds.set(s.node, s);
      else symbolSeeds.set(s.node, s);
    }
    const symbolFilter = (e: GraphEdge) => SYMBOL_EDGES.has(e.kind) || (e.kind === "IMPORTS" && moduleLevel.has(e.to));
    if (symbolSeeds.size) record(graph, graph.traverse([...symbolSeeds.keys()], { direction: "in", maxDepth, edgeFilter: symbolFilter }), symbolSeeds);
    if (typedSeeds.size) {
      // The declared type cannot change with the body, so references that only use the component as a type are
      // not followed. A second pass without the exclusion lists them as type-only, so the decision stays visible.
      record(graph, graph.traverse([...typedSeeds.keys()], { direction: "in", maxDepth, edgeFilter: (e: GraphEdge) => symbolFilter(e) && !isTypeUse(e) }), typedSeeds);
      const probe = graph.traverse([...typedSeeds.keys()], { direction: "in", maxDepth, edgeFilter: symbolFilter });
      record(graph, probe, typedSeeds, (id) => impacts.has(id));
    }
    if (fileSeeds.size) record(graph, graph.traverse([...fileSeeds.keys()], { direction: "in", maxDepth, edgeFilter: (e: GraphEdge) => e.kind === "IMPORTS" || e.kind === "REFERENCES" || e.kind === "IMPORTS_SYMBOL" }), fileSeeds);
  }

  // Names that cannot be resolved in a file that imports a changed module: the file may use the changed code.
  const seedsByPath = new Map<string, ImpactSeed[]>();
  for (const s of seeds) if (s.change !== "added") seedsByPath.set(s.path, [...(seedsByPath.get(s.path) ?? []), s]);
  for (const e of headGraph.edges) {
    if (e.kind !== "UNRESOLVED") continue;
    const reason = String(e.meta?.reason ?? "");
    if (!reason.startsWith("star import") && !reason.startsWith("name may come from a re-export")) continue;
    const line = e.evidence[0]?.line;
    const imp = headGraph.outgoing(e.from).find((x) => x.kind === "IMPORTS" && x.evidence.some((ev) => ev.line === line) && seedsByPath.has(pathOfNode(x.to)));
    if (!imp) continue;
    const seed = seedsByPath.get(pathOfNode(imp.to))![0]!;
    if (impacts.has(e.from) && impacts.get(e.from)!.status === "confirmed") continue;
    const step: ImpactStep = { from: e.from, to: imp.to, kind: "IMPORTS", rule: "unresolved-name", confidence: "UNRESOLVED", evidence: [{ path: pathOfNode(e.from), line: line ?? 0 }] };
    const unresolved: Impact = {
      node: e.from,
      path: pathOfNode(e.from),
      level: "direct",
      depth: 1,
      confidence: "UNRESOLVED",
      potentiallyBreaking: false,
      because: `${seed.change} ${seed.symbol ?? seed.path}`,
      classification: "uncertain_dependency",
      status: "uncertain",
      statusReason: `${reason}, so it cannot be established whether ${pathOfNode(e.from)} uses the changed code in ${pathOfNode(imp.to)}`,
      explanation: `${pathOfNode(e.from)} imports ${pathOfNode(imp.to)} with names the analysis cannot resolve`,
      evidence: [{ path: pathOfNode(e.from), line: line ?? 0, note: `imports from ${pathOfNode(imp.to)}: ${reason}` }],
      chain: [step],
    };
    if (!impacts.has(e.from)) impacts.set(e.from, unresolved);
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
      const lang = headSnap.files.find((f) => f.path === s.path)?.language;
      if (lang === "typescript" || lang === "javascript") {
        // The type checker resolves instance calls. What remains unknown: resolution skipped, or a dynamic call by name.
        const tr = headGraph.typeResolution;
        const methodName = s.symbol?.split(".").pop();
        if (!tr?.enabled) {
          insufficient.push({ path: s.path, reason: `instance method ${s.symbol} changed: type resolution did not run${tr?.note ? ` (${tr.note})` : ""}, so calls on instances (obj.method()) are not tracked and callers may be missing from the impact list` });
        } else if (methodName && tr.dynamicCalls.some((c) => c.name === methodName)) {
          insufficient.push({ path: s.path, reason: `instance method ${s.symbol} changed: a call to ${methodName} on a dynamically typed value could not be resolved, so callers may be missing from the impact list` });
        } else if (methodName && tr.wideDispatches.some((c) => c.name === methodName)) {
          const wide = tr.wideDispatches.find((c) => c.name === methodName)!;
          insufficient.push({ path: s.path, reason: `instance method ${s.symbol} changed: a call to ${methodName} in ${wide.path}:${wide.line} can dispatch to more overriding methods than are tracked, so callers may be missing from the impact list` });
        }
      } else {
        insufficient.push({ path: s.path, reason: `instance method ${s.symbol} changed: calls on instances (obj.method()) are not tracked, so callers may be missing from the impact list` });
      }
    }
  }

  const all = [...impacts.values()].sort((a, b) => a.depth - b.depth || a.node.localeCompare(b.node));
  const counted = (i: Impact) => i.status === "confirmed" || i.status === "uncertain";
  // A file that imports a changed symbol and also contains affected components is affected as a file. Its import entry stays on the list.
  const affectedPaths = new Set(all.filter(counted).map((i) => i.path));
  for (const [idx, i] of all.entries()) {
    if (counted(i) || !i.node.startsWith("file:") || !affectedPaths.has(i.path)) continue;
    const through = all.filter((x) => counted(x) && x.path === i.path && x.node !== i.node).map((x) => x.symbol ?? x.path).slice(0, 3).join(", ");
    all[idx] = { ...i, status: "confirmed", statusReason: `imports the changed component and the file also contains affected components (${through})` };
  }
  const impactList = all.filter(counted);
  const excluded = all.filter((i) => !counted(i));
  const notDeleted = (p: string) => !seeds.some((s) => s.path === p && s.change === "deleted");
  const affectedFiles = [...new Set(impactList.map((i) => i.path).filter(notDeleted))].sort();
  const uncertainFiles = affectedFiles.filter((p) => {
    const here = impactList.filter((i) => i.path === p);
    const components = here.filter((i) => i.node.startsWith("sym:"));
    return (components.length > 0 ? components : here).every((i) => i.status === "uncertain");
  });
  const nonImpacted = new Map<string, { path: string; status: ImpactStatus; reason: string }>();
  for (const i of excluded) if (!affectedFiles.includes(i.path) && !nonImpacted.has(i.path)) nonImpacted.set(i.path, { path: i.path, status: i.status, reason: i.statusReason });
  const byClassification: Record<ImpactClassification, number> = { direct_reference: 0, transitive_reference: 0, import_dependency: 0, structural_dependency: 0, uncertain_dependency: 0 };
  for (const i of impactList) byClassification[i.classification]++;
  const seen = new Set<string>();
  const uniqueInsufficient = insufficient.filter((i) => (seen.has(`${i.path}|${i.reason}`) ? false : (seen.add(`${i.path}|${i.reason}`), true)));
  return {
    analyzerVersion: diff.analyzerVersion,
    base: diff.base.commit,
    head: diff.head.commit,
    maxDepth,
    seeds: seeds.sort((a, b) => a.node.localeCompare(b.node)),
    impacts: impactList,
    excluded,
    affectedFiles,
    uncertainFiles,
    nonImpactedFiles: [...nonImpacted.values()].sort((a, b) => a.path.localeCompare(b.path)),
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
      uncertain: impactList.filter((i) => i.status === "uncertain").length,
      excluded: excluded.length,
      byClassification,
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
    ...((sym.kind === "function" || sym.kind === "method") && sym.returnType !== undefined || (sym.kind === "variable" && sym.signature !== undefined) ? { typed: true } : {}),
  });
}

const VERB: Record<string, string> = { call: "calls", new: "instantiates", read: "reads", type: "uses as a type", extends: "extends", implements: "implements" };

function shortName(id: string): string {
  return symbolOfNode(id) ?? pathOfNode(id);
}

function describeEdge(e: { from: string; to: string; kind: string; uses?: string[] | undefined }): string {
  const verb = e.kind === "IMPORTS_SYMBOL" ? "imports" : e.kind === "IMPORTS" ? "imports module" : e.kind === "EXTENDS" ? "extends" : e.kind === "IMPLEMENTS" ? "implements" : (e.uses ?? []).map((u) => VERB[u] ?? u).join("/") || "references";
  return `${shortName(e.from)} (${pathOfNode(e.from)}) ${verb} ${shortName(e.to)}`;
}

function explainChain(steps: ImpactStep[]): string {
  return steps.map((s) => describeEdge(s)).join(", and ");
}

function evidenceOf(edges: GraphEdge[]): ImpactEvidence[] {
  return [...edges].reverse().map((e) => {
    const ev = e.evidence[0];
    return { path: ev?.path ?? pathOfNode(e.from), line: ev?.line ?? 0, note: describeEdge({ from: e.from, to: e.to, kind: e.kind, ...(e.meta?.uses ? { uses: e.meta.uses } : {}) }) };
  });
}

/**
 * Classifies one dependency chain. Edges run from the changed component outwards, so edges[0] ends at the seed.
 * Rules, in order: any inferred or unresolved edge makes the result uncertain. A module-level seed (top-level code or a
 * deleted file) reaches its importers by load order. For a changed symbol, an import without a use only counts if the import breaks.
 */
function classifyImpact(edges: GraphEdge[], seed: ImpactSeed, isTypeUse: (e: GraphEdge) => boolean): { classification: ImpactClassification; status: ImpactStatus; reason: string } {
  const own = edges[edges.length - 1]!;
  const weak = edges.find((e) => e.confidence !== "CONFIRMED");
  const structural = edges.some((e) => e.kind === "EXTENDS" || e.kind === "IMPLEMENTS");
  const fileSeed = !seed.node.startsWith("sym:");
  const typeEdge = edges.find(isTypeUse);

  if (weak) {
    return { classification: "uncertain_dependency", status: "uncertain", reason: `the edge ${shortName(weak.from)} -> ${shortName(weak.to)} is ${weak.confidence} (rule ${weak.rule}), so the relationship is inferred, not confirmed` };
  }
  if (fileSeed) {
    if (typeEdge && edges.every((e) => Boolean(e.meta?.typeOnly))) return { classification: "import_dependency", status: "type-only", reason: "imported only for type checking, so the changed top-level code is not loaded at run time" };
    return { classification: own.kind === "REFERENCES" && edges.length === 1 ? "direct_reference" : "import_dependency", status: "confirmed", reason: seed.change === "deleted" ? "imports a module that was deleted" : "importing the module runs the top-level code that changed" };
  }
  if (typeEdge) {
    if (seed.typed && seed.change === "modified") return { classification: "direct_reference", status: "type-only", reason: `only uses ${seed.symbol} as a type, and its declared type did not change with the body` };
    if (seed.change === "modified" && (seed.kind === "function" || seed.kind === "method" || seed.kind === "variable")) return { classification: "uncertain_dependency", status: "uncertain", reason: `uses ${seed.symbol} as a type and it has no declared type, so the body change may alter the inferred type` };
  }
  if (structural) return { classification: "structural_dependency", status: "confirmed", reason: "extends or implements the changed component, so it inherits or must satisfy the change" };
  if (own.kind === "IMPORTS_SYMBOL") {
    if (own.meta?.lazy && !(seed.change === "deleted" || seed.change === "unexported")) return { classification: "uncertain_dependency", status: "uncertain", reason: `imported inside a function or with import(), where uses of the name are not tracked, so it is assumed to use ${seed.symbol}` };
    const breaks = seed.change === "deleted" || seed.change === "unexported";
    return breaks
      ? { classification: "import_dependency", status: "confirmed", reason: `imports ${seed.symbol}, which was ${seed.change === "deleted" ? "deleted" : "un-exported"}, so the import itself fails` }
      : { classification: "import_dependency", status: "import-only", reason: `imports ${seed.symbol} but no use of it was found in this file, so the change cannot reach it` };
  }
  if (own.kind === "IMPORTS") return { classification: "transitive_reference", status: "confirmed", reason: "loads a module whose top-level code uses the changed component" };
  return edges.length === 1
    ? { classification: "direct_reference", status: "confirmed", reason: `${own.meta?.uses?.join("/") ?? "uses"} ${seed.symbol ?? seed.path} directly (confirmed edge)` }
    : { classification: "transitive_reference", status: "confirmed", reason: `reaches ${seed.symbol ?? seed.path} through ${edges.length} confirmed references` };
}
