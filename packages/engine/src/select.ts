import type { FactsCache } from "./cache.js";
import { fileId, type Confidence, type DependencyGraph } from "./graph.js";
import { dependantEdgeFilter, runImpact, type ImpactRun, type Impact, type ImpactReport, type ImpactSeed, type ImpactStep } from "./impact.js";
import type { GitRepo } from "./git.js";
import { discoverTests, mapTests, type DiscoveryResult, type TestFile } from "./tests.js";

export interface SelectOptions {
  /** Maximum graph hops from a changed component to a test. Default 10. */
  maxDepth?: number;
  cache?: FactsCache;
  maxFileBytes?: number;
}

export type SelectionReason = "changed" | "depends" | "fixture" | "support-file" | "fallback-file";

export interface SelectedTest {
  path: string;
  reason: SelectionReason;
  /** Selected tests inside the file. For JavaScript and TypeScript this is always every test in the file. */
  tests: string[];
  allTests: boolean;
  depth: number;
  confidence: Confidence;
  because: string;
  chain: ImpactStep[];
}

export interface UncoveredComponent {
  node: string;
  path: string;
  symbol?: string;
  role: "changed" | "direct-dependant";
  detail: string;
}

export interface Recommendation {
  mode: "targeted" | "full";
  reasons: string[];
}

export interface SelectionReport {
  base: string;
  head: string;
  maxDepth: number;
  selected: SelectedTest[];
  recommendation: Recommendation;
  /** Changed or directly affected components that no test reaches. */
  uncovered: UncoveredComponent[];
  uncoveredChecked: { dependantsChecked: number; dependantsSkipped: number };
  /** Test files with no edge into repository code: analysis cannot select them. They are listed, never silently skipped. */
  unmappedTestFiles: string[];
  additionalTesting: string[];
  notes: string[];
  discovery: DiscoveryResult["stats"] & { supportFiles: number };
  summary: {
    testFiles: number;
    selectedFiles: number;
    selectedTests: number;
    totalTests: number;
    /** 1 - selectedFiles / testFiles. */
    fileReduction: number;
    seeds: number;
    uncovered: number;
  };
  impact: ImpactReport["summary"];
  durationMs: number;
}

const RANK: Record<Confidence, number> = { CONFIRMED: 2, INFERRED: 1, UNRESOLVED: 0 };
const BUILD_CONFIG = /(^|\/)(tsconfig[^/]*\.json|jsconfig\.json|(jest|vitest|vite|webpack|rollup|babel|next)\.config\.[a-z]+|\.babelrc[^/]*|pytest\.ini|tox\.ini|setup\.cfg|pyproject\.toml|setup\.py|pipfile|\.mocharc[^/]*)$/i;
const IRRELEVANT_CONFIG = /(^|\/)(\.github|\.gitlab|\.circleci|\.vscode|\.idea)\//;

interface Entry {
  path: string;
  reason: SelectionReason;
  tests: Set<string>;
  all: boolean;
  depth: number;
  confidence: Confidence;
  because: string;
  chain: ImpactStep[];
}

export async function selectTests(repo: GitRepo, baseRev: string, headRev: string, options: SelectOptions = {}): Promise<SelectionReport> {
  const started = performance.now();
  const maxDepth = options.maxDepth ?? 10;
  const run = await runImpact(repo, baseRev, headRev, { maxDepth, ...(options.cache ? { cache: options.cache } : {}), ...(options.maxFileBytes ? { maxFileBytes: options.maxFileBytes } : {}) });
  return selectFromRun(run, maxDepth, started);
}

/** Test selection over an impact run that already exists, so one analysis can feed several stages. */
export function selectFromRun(run: ImpactRun, maxDepth: number, started: number = performance.now()): SelectionReport {
  const { report, diff, headSnap, headGraph, baseGraph } = run;
  const discovery = discoverTests(headSnap);
  const { unmapped } = mapTests(headGraph, discovery);
  const testByPath = new Map(discovery.files.map((f) => [f.path, f]));
  const entries = new Map<string, Entry>();

  const offer = (tf: TestFile, e: Omit<Entry, "path" | "tests" | "all"> & { tests?: string[]; all?: boolean }) => {
    const cur = entries.get(tf.path);
    const better = !cur || e.depth < cur.depth || (e.depth === cur.depth && RANK[e.confidence] > RANK[cur.confidence]);
    const tests = new Set(cur?.tests ?? []);
    for (const t of e.tests ?? []) tests.add(t);
    const all = Boolean(cur?.all) || Boolean(e.all);
    if (better) entries.set(tf.path, { path: tf.path, reason: e.reason, depth: e.depth, confidence: e.confidence, because: e.because, chain: e.chain, tests, all });
    else if (cur) {
      cur.tests = tests;
      cur.all = all;
    }
  };

  // 1. Tests that changed.
  const seedsByPath = new Map<string, ImpactSeed[]>();
  for (const s of report.seeds) (seedsByPath.get(s.path) ?? seedsByPath.set(s.path, []).get(s.path)!).push(s);
  for (const f of diff.files) {
    const tf = testByPath.get(f.path);
    if (!tf || f.status === "deleted") continue;
    const seeds = seedsByPath.get(f.path) ?? [];
    if (seeds.length === 0) continue;
    if (tf.granularity === "file" || seeds.some((s) => s.change === "module_level")) {
      offer(tf, { reason: "changed", all: true, depth: 0, confidence: "CONFIRMED", because: `${f.path} changed`, chain: [] });
    } else {
      const names = tf.tests.filter((t) => t.node && seeds.some((s) => s.node === t.node)).map((t) => t.name);
      if (names.length) offer(tf, { reason: "changed", tests: names, depth: 0, confidence: "CONFIRMED", because: `${names.join(", ")} changed`, chain: [] });
    }
  }

  // 2. Tests that depend on something that changed.
  const byFile = new Map<string, Impact[]>();
  for (const i of report.impacts) (byFile.get(i.path) ?? byFile.set(i.path, []).get(i.path)!).push(i);
  for (const [path, impacts] of byFile) {
    const tf = testByPath.get(path);
    if (!tf) continue;
    const best = impacts.slice().sort((a, b) => a.depth - b.depth)[0]!;
    const asSelected = (i: Impact) => ({ depth: i.depth, confidence: i.confidence, because: i.because, chain: i.chain });
    if (tf.granularity === "file") {
      offer(tf, { reason: "depends", all: true, ...asSelected(best) });
      continue;
    }
    const testNodes = new Map(tf.tests.map((t) => [t.node, t.name]));
    const hitTests = impacts.filter((i) => testNodes.has(i.node));
    const symbolsByNode = new Map(headSnap.files.find((f) => f.path === path)?.facts?.symbols.map((s) => [`sym:${path}#${s.id}`, s]) ?? []);
    const fixtureHit = impacts.find((i) => (symbolsByNode.get(i.node)?.decorators ?? []).some((d) => /fixture/.test(d)));
    for (const h of hitTests) offer(tf, { reason: "depends", tests: [testNodes.get(h.node)!], ...asSelected(h) });
    if (fixtureHit) offer(tf, { reason: "fixture", all: true, ...asSelected(fixtureHit) });
    else if (hitTests.length === 0) offer(tf, { reason: "depends", all: true, ...asSelected(best) });
  }

  // 3. pytest loads conftest.py without any import, so a change under it reaches every test below it.
  const touched = new Set([...report.seeds.map((s) => s.path), ...report.impacts.map((i) => i.path)]);
  for (const path of touched) {
    if (!/(^|\/)conftest\.py$/.test(path)) continue;
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
    for (const tf of discovery.files) {
      if (tf.language === "python" && tf.path.startsWith(dir)) offer(tf, { reason: "support-file", all: true, depth: 1, confidence: "INFERRED", because: `${path} is loaded implicitly by pytest`, chain: [] });
    }
  }

  // 4. Where the graph cannot follow the use, select by file: every test that depends on the file at all.
  const fileLevel: { path: string; why: string }[] = [];
  for (const s of report.seeds) {
    if (s.kind === "method" && s.change !== "added" && !s.note?.includes("static")) fileLevel.push({ path: s.path, why: `instance method ${s.symbol} changed, and instance calls are not tracked` });
  }
  for (const i of report.insufficient) {
    if (i.path && i.reason.startsWith("star import of changed module")) fileLevel.push({ path: i.path, why: i.reason });
  }
  const fallbackNote = new Set<string>();
  for (const fl of fileLevel) {
    const graph = headGraph.nodes.has(fileId(fl.path)) ? headGraph : baseGraph;
    const start = fileId(fl.path);
    const own = testByPath.get(fl.path);
    if (own) offer(own, { reason: "fallback-file", all: true, depth: 0, confidence: "INFERRED", because: fl.why, chain: [] });
    const hits = graph.traverse([start], { direction: "in", maxDepth, edgeFilter: (e) => e.kind === "IMPORTS" });
    for (const [id, hit] of hits) {
      const tf = testByPath.get(id.replace(/^file:/, ""));
      if (!tf) continue;
      const chain = graph.explain(hits, id).reverse().map((e) => ({ from: e.from, to: e.to, kind: e.kind, rule: e.rule, confidence: e.confidence, evidence: e.evidence.map((x) => ({ path: x.path, line: x.line })) }));
      offer(tf, { reason: "fallback-file", all: true, depth: hit.depth, confidence: "INFERRED", because: fl.why, chain });
      fallbackNote.add(fl.why);
    }
  }

  // Coverage.
  const testPaths = new Set(discovery.files.map((f) => f.path));
  const reachesTest = (graph: DependencyGraph, node: string, symbolSeed: boolean): boolean => {
    const hits = graph.traverse([node], { direction: "in", maxDepth, edgeFilter: dependantEdgeFilter(graph, symbolSeed) });
    for (const id of hits.keys()) if (testPaths.has(id.replace(/^(file|sym):/, "").split("#")[0]!)) return true;
    return false;
  };
  const uncovered: UncoveredComponent[] = [];
  for (const s of report.seeds) {
    if (testPaths.has(s.path) || s.change === "deleted") continue;
    if (!/^(typescript|javascript|python)$/.test(diff.files.find((f) => f.path === s.path)?.language ?? "")) continue;
    const graph = headGraph;
    if (!graph.nodes.has(s.node)) continue;
    if (!reachesTest(graph, s.node, s.node.startsWith("sym:"))) {
      uncovered.push({ node: s.node, path: s.path, ...(s.symbol ? { symbol: s.symbol } : {}), role: "changed", detail: `${s.change} ${s.symbol ?? s.path}: no test depends on it` });
    }
  }
  const CAP = 300;
  const directs = report.impacts.filter((i) => i.level === "direct" && i.node.startsWith("sym:") && !testPaths.has(i.path));
  const checked = directs.slice(0, CAP);
  for (const i of checked) {
    if (!reachesTest(headGraph, i.node, true)) uncovered.push({ node: i.node, path: i.path, ...(i.symbol ? { symbol: i.symbol } : {}), role: "direct-dependant", detail: `${i.symbol} uses ${i.because.replace(/^\S+ /, "")}, and no test depends on it` });
  }

  // Fallback to a broader run.
  const reasons: string[] = [];
  const depChangePaths = new Set(report.dependencyChanges.map((d) => d.path));
  for (const f of diff.files) {
    if (f.kind === "lockfile") reasons.push(`${f.path}: lockfile changed, installed dependency versions may differ`);
    else if (f.kind === "manifest" && (depChangePaths.has(f.path) || !/(^|\/)package\.json$/.test(f.path))) reasons.push(`${f.path}: manifest changed${depChangePaths.has(f.path) ? " (dependency changes detected)" : ""}, build or dependency effects cannot be traced`);
    else if (f.kind === "config" && !IRRELEVANT_CONFIG.test(f.path)) reasons.push(`${f.path}: ${BUILD_CONFIG.test(f.path) ? "build or test configuration" : "configuration"} changed, effects cannot be traced`);
    else if (f.kind === "schema") reasons.push(`${f.path}: schema file changed, effects cannot be traced`);
    else if ((f.kind === "source" || f.kind === "test-candidate") && f.symbolAnalysis === "unavailable") reasons.push(`${f.path}: changed and not analysed (${f.symbolAnalysisNote ?? "no analysis"})`);
    else if ((f.kind === "source" || f.kind === "test-candidate") && f.symbolAnalysis === "partial") reasons.push(`${f.path}: syntax errors, analysis of this file is partial`);
  }
  if (headSnap.completeness.ratio < 0.9) reasons.push(`only ${(headSnap.completeness.ratio * 100).toFixed(1)}% of eligible source files were analysed`);
  const recommendation: Recommendation = reasons.length ? { mode: "full", reasons } : { mode: "targeted", reasons: [] };

  const notes: string[] = [];
  if (discovery.files.length === 0) notes.push("no tests were discovered in this repository, so nothing can be selected");
  if (fallbackNote.size) notes.push(`selected by file because the graph cannot follow the use: ${[...fallbackNote].join("; ")}`);
  if (unmapped.length) notes.push(`${unmapped.length} test file(s) have no edge into repository code (for example subprocess or HTTP tests) and cannot be selected by analysis`);
  if (directs.length > CAP) notes.push(`coverage of direct dependants was checked for the first ${CAP} of ${directs.length}`);
  if (report.insufficient.some((i) => !i.path && i.reason.includes("dynamic import"))) notes.push("dynamic imports with non-literal specifiers exist in the repository and may load changed code");
  if (report.summary.seeds === 0) notes.push("no component changed, so no tests are needed on the evidence of this diff");
  const skippedSelected = [...entries.values()].filter((e) => testByPath.get(e.path)!.tests.some((t) => t.skipped)).length;
  if (skippedSelected) notes.push(`${skippedSelected} selected file(s) contain skipped tests`);

  const additional: string[] = [];
  for (const u of uncovered.filter((x) => x.role === "changed")) additional.push(`Add a test that exercises ${u.symbol ?? u.path} (${u.path}); ${u.detail}.`);
  const breaking = report.seeds.filter((s) => s.potentiallyBreaking);
  for (const b of breaking) additional.push(`Run or review the callers of ${b.symbol ?? b.path}: its ${b.change.replace("_", " ")} can break code that did not change.`);
  if (uncovered.filter((x) => x.role === "direct-dependant").length) additional.push(`${uncovered.filter((x) => x.role === "direct-dependant").length} direct dependant(s) of changed code have no test; see the uncovered list.`);

  const selected: SelectedTest[] = [...entries.values()]
    .map((e) => {
      const tf = testByPath.get(e.path)!;
      const names = e.all ? tf.tests.filter((t) => t.kind === "test").map((t) => t.name) : [...e.tests].sort();
      return { path: e.path, reason: e.reason, tests: names, allTests: e.all, depth: e.depth, confidence: e.confidence, because: e.because, chain: e.chain };
    })
    .sort((a, b) => a.depth - b.depth || a.path.localeCompare(b.path));
  const selectedTests = selected.reduce((n, s) => n + (s.allTests ? testByPath.get(s.path)!.tests.filter((t) => t.kind === "test").length : s.tests.length), 0);
  const totalTests = discovery.stats.tests;
  return {
    base: report.base,
    head: report.head,
    maxDepth,
    selected,
    recommendation,
    uncovered,
    uncoveredChecked: { dependantsChecked: checked.length, dependantsSkipped: Math.max(0, directs.length - CAP) },
    unmappedTestFiles: unmapped,
    additionalTesting: additional,
    notes,
    discovery: { ...discovery.stats, supportFiles: discovery.supportFiles.length },
    summary: {
      testFiles: discovery.files.length,
      selectedFiles: selected.length,
      selectedTests,
      totalTests,
      fileReduction: discovery.files.length ? Math.round((1 - selected.length / discovery.files.length) * 1000) / 1000 : 0,
      seeds: report.summary.seeds,
      uncovered: uncovered.length,
    },
    impact: report.summary,
    durationMs: Math.round(performance.now() - started),
  };
}
