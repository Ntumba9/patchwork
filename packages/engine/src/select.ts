/**
 * Regression test selection from an impact result.
 *
 * NOTE: reconstruction. The original file was lost in a repository upload and was rebuilt from its callers, its
 * tests and docs/adr/0008-test-selection-and-fallback.md. See docs/RECONSTRUCTION.md.
 */
import type { FactsCache } from "./cache.js";
import type { GitRepo } from "./git.js";
import { dependantEdgeFilter, runImpact, type Impact, type ImpactRun, type ImpactStep } from "./impact.js";
import { fileId, type Confidence, type DependencyGraph, type GraphEdge } from "./graph.js";
import { discoverTests, mapTests, type TestFile } from "./tests.js";

export interface SelectOptions {
  maxDepth?: number;
  cache?: FactsCache;
  maxFileBytes?: number;
  /** Repositories with more tree entries than this are refused outright. Default 20000. */
  maxFiles?: number;
  /** "auto" resolves TypeScript instance calls with the type checker, "off" never does. Default "auto". */
  types?: "auto" | "off";
  /** Cooperative cancellation: checked between stages. Aborted runs throw CancelledError. */
  signal?: AbortSignal;
  /**
   * Off by default. When a conftest.py change only edits fixture functions, select the tests that use those fixtures
   * (directly, through other fixtures, usefixtures, autouse) instead of every test beneath the conftest. Not yet
   * validated on real projects; plugins and fixture overrides that name matching cannot see are why it is opt-in.
   */
  fineFixtures?: boolean;
  /**
   * Off by default. For JavaScript and TypeScript test files, select only the test callbacks that contain every
   * confirmed use of the changed code, instead of the whole file. Falls back to the whole file whenever a use sits
   * outside a test callback (imports, hooks, shared setup), the evidence list was truncated, or the link is not a
   * direct reference.
   */
  fineTests?: boolean;
}

export type SelectionReason = "changed" | "support-file" | "depends" | "fixture" | "by-file";

export interface SelectedTest {
  path: string;
  reason: SelectionReason;
  /** 0 for a changed test or support file, otherwise graph hops from the changed component. */
  depth: number;
  /** True when every test in the file is selected, false when only the listed tests are. */
  allTests: boolean;
  tests: string[];
  because: string;
  confidence: Confidence;
  /** Dependency chain from the test to the changed component. Empty for changed and support files. */
  chain: ImpactStep[];
}

export interface UncoveredComponent {
  role: "changed" | "direct-dependant";
  path: string;
  symbol?: string;
  detail: string;
}

export interface SelectionReport {
  base: string;
  head: string;
  summary: { seeds: number; testFiles: number; selectedFiles: number; totalTests: number; selectedTests: number; fileReduction: number };
  recommendation: { mode: "targeted" | "full"; reasons: string[] };
  selected: SelectedTest[];
  /** Changed code, and direct dependants of changed code, that no test reaches. */
  uncovered: UncoveredComponent[];
  additionalTesting: string[];
  /** Test files with no edge into repository code. They are never selected by analysis. */
  unmappedTestFiles: string[];
  notes: string[];
}

const RANK: Record<Confidence, number> = { CONFIRMED: 2, INFERRED: 1, UNRESOLVED: 0 };
const REASON_PRIORITY: Record<SelectionReason, number> = { changed: 5, "support-file": 4, depends: 3, fixture: 2, "by-file": 1 };
const CI_DIR = /(^|\/)(\.github|\.circleci|\.gitlab|\.buildkite)\//;
const FILE_EDGES = (e: GraphEdge) => e.kind === "IMPORTS" || e.kind === "REFERENCES" || e.kind === "IMPORTS_SYMBOL";

function pathOfNode(id: string): string {
  const rest = id.replace(/^(file|sym):/, "");
  const i = rest.indexOf("#");
  return i === -1 ? rest : rest.slice(0, i);
}
function symbolOfNode(id: string): string | undefined {
  if (!id.startsWith("sym:")) return undefined;
  const i = id.indexOf("#");
  return i === -1 ? undefined : id.slice(i + 1);
}

export async function selectTests(repo: GitRepo, baseRev: string, headRev: string, options: SelectOptions = {}): Promise<SelectionReport> {
  const maxDepth = options.maxDepth ?? 10;
  const run = await runImpact(repo, baseRev, headRev, { maxDepth, ...(options.cache ? { cache: options.cache } : {}), ...(options.maxFileBytes ? { maxFileBytes: options.maxFileBytes } : {}), ...(options.maxFiles ? { maxFiles: options.maxFiles } : {}), ...(options.types ? { types: options.types } : {}), ...(options.signal ? { signal: options.signal } : {}) });
  return selectFromRun(run, maxDepth, { fineFixtures: options.fineFixtures === true, fineTests: options.fineTests === true });
}

/** Rules that make a targeted run unsafe to recommend. Each reason names what changed. */
function fullSuiteReasons(run: ImpactRun): string[] {
  const reasons: string[] = [];
  const { diff, report, headSnap } = run;
  for (const f of diff.files) {
    if (f.kind === "lockfile") reasons.push(`${f.path} changed: the lockfile can change any dependency`);
    else if (f.kind === "manifest") {
      if (/(^|\/)package\.json$/.test(f.path)) {
        const deps = report.dependencyChanges.filter((d) => d.path === f.path);
        if (deps.length) reasons.push(`${f.path} dependencies changed (${deps.slice(0, 3).map((d) => `${d.kind} ${d.name}`).join(", ")}${deps.length > 3 ? ", ..." : ""})`);
      } else reasons.push(`${f.path} changed: manifest changes cannot be traced through the dependency graph`);
    } else if (f.kind === "config") {
      if (!CI_DIR.test(f.path)) reasons.push(`${f.path} changed: build, test or runtime configuration affects every test`);
    } else if (f.kind === "schema") reasons.push(`${f.path} changed: schema changes cannot be traced to tests`);
    else if ((f.kind === "source" || f.kind === "test-candidate") && f.language !== "other") {
      if (f.symbolAnalysis === "unavailable") reasons.push(`${f.path} changed but was not analysed${f.symbolAnalysisNote ? ` (${f.symbolAnalysisNote})` : ""}`);
      else if (f.symbolAnalysis === "partial") reasons.push(`${f.path} has syntax errors, so its symbols may be incomplete`);
    }
  }
  const c = headSnap.completeness;
  if (c.ratio < 0.9) reasons.push(`only ${(c.ratio * 100).toFixed(0)}% of eligible source files were analysed (threshold 90%)`);
  return [...new Set(reasons)];
}

/** Selection from an impact run that already exists, so the analysis is not repeated. */
export function selectFromRun(run: ImpactRun, maxDepth = 10, opts: { fineFixtures?: boolean; fineTests?: boolean } = {}): SelectionReport {
  const { report, diff, headSnap, headGraph, baseGraph } = run;
  const discovery = discoverTests(headSnap);
  const mapping = mapTests(headGraph, discovery);
  const testsByPath = new Map<string, TestFile>(discovery.files.map((f) => [f.path, f]));
  const supportSet = new Set(discovery.supportFiles);
  const notes: string[] = [];
  const picked = new Map<string, SelectedTest>();

  const add = (sel: SelectedTest) => {
    const prev = picked.get(sel.path);
    if (!prev) {
      picked.set(sel.path, sel);
      return;
    }
    const keep = REASON_PRIORITY[sel.reason] > REASON_PRIORITY[prev.reason] || (REASON_PRIORITY[sel.reason] === REASON_PRIORITY[prev.reason] && sel.depth < prev.depth) ? sel : prev;
    const allTests = prev.allTests || sel.allTests;
    const tests = allTests ? (testsByPath.get(sel.path)?.tests.map((t) => t.name) ?? []) : [...new Set([...prev.tests, ...sel.tests])];
    picked.set(sel.path, { ...keep, allTests, tests, depth: Math.min(prev.depth, sel.depth) });
  };
  const allNames = (f: TestFile) => f.tests.map((t) => t.name);

  /**
   * Test callbacks of a JS/TS test file that contain every use of changed code, or undefined when that cannot be
   * established and the whole file must run. Every impact must reach the file through a confirmed direct reference
   * whose complete evidence list lies inside leaf test callbacks; any use in an import, hook, suite body or other
   * shared setup, any truncated evidence, or any other kind of link keeps the file whole.
   */
  function narrowJsTests(path: string, file: TestFile, impacts: Impact[]): string[] | undefined {
    const hit = new Set<string>();
    for (const imp of impacts) {
      const step = imp.chain.find((st) => pathOfNode(st.from) === path && pathOfNode(st.to) !== path);
      if (!step || step.kind !== "REFERENCES" || step.confidence !== "CONFIRMED") return undefined;
      const edge = headGraph.outgoing(step.from).find((e) => e.to === step.to && e.kind === step.kind && e.rule === step.rule);
      if (!edge || edge.count > edge.evidence.length) return undefined;
      const lines = edge.evidence.filter((e) => e.path === path).map((e) => e.line);
      if (lines.length === 0 || lines.length !== edge.evidence.length) return undefined;
      for (const line of lines) {
        const inside = file.tests.filter((t) => t.line <= line && line <= t.endLine);
        if (inside.length === 0) return undefined;
        const innermost = inside.reduce((a, b) => (b.endLine - b.line < a.endLine - a.line ? b : a));
        hit.add(innermost.name);
      }
    }
    return hit.size > 0 ? file.tests.filter((t) => hit.has(t.name)).map((t) => t.name) : undefined;
  }

  // 1. Tests that depend on a changed component, from the impact result.
  const byPath = new Map<string, Impact[]>();
  for (const i of report.impacts) if (testsByPath.has(i.path)) byPath.set(i.path, [...(byPath.get(i.path) ?? []), i]);
  for (const [path, impacts] of byPath) {
    const file = testsByPath.get(path)!;
    const best = [...impacts].sort((a, b) => a.depth - b.depth || RANK[b.confidence] - RANK[a.confidence] || a.node.localeCompare(b.node))[0]!;
    let allTests = true;
    let names = allNames(file);
    if (file.language === "python") {
      const hitSymbols = impacts.map((i) => symbolOfNode(i.node)).filter((s): s is string => s !== undefined);
      const hit = file.tests.filter((t) => t.symbol && hitSymbols.some((s) => t.symbol === s || t.symbol!.startsWith(`${s}.`)));
      if (hit.length > 0) {
        allTests = hit.length === file.tests.length;
        names = hit.map((t) => t.name);
      }
    }
    if (opts.fineTests === true && file.language !== "python") {
      const narrowed = narrowJsTests(path, file, impacts);
      if (narrowed) {
        allTests = narrowed.length === file.tests.length;
        names = narrowed;
      }
    }
    add({ path, reason: "depends", depth: best.depth, allTests, tests: names, because: best.because, confidence: best.confidence, chain: best.chain });
  }

  // 2. Changed test files and changed support files.
  for (const f of diff.files) {
    if (f.status === "deleted") continue;
    const file = testsByPath.get(f.path);
    if (file) {
      let names = allNames(file);
      let all = true;
      if (file.language === "python" && f.symbolAnalysis === "done") {
        const changed = new Set(f.symbolChanges.map((c) => c.qualifiedName));
        const hit = file.tests.filter((t) => changed.has(t.name));
        const moduleLevel = report.seeds.some((s) => s.path === f.path && s.change === "module_level");
        if (hit.length > 0 && !moduleLevel) {
          names = hit.map((t) => t.name);
          all = hit.length === file.tests.length;
        }
      }
      add({ path: f.path, reason: "changed", depth: 0, allTests: all, tests: names, because: "the test file itself changed", confidence: "CONFIRMED", chain: [] });
    } else if (supportSet.has(f.path) && f.language === "python") {
      const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/") + 1) : "";
      const isConftest = /(^|\/)conftest\.py$/.test(f.path);
      // A conftest whose only changes are edits to fixture functions is handled precisely in step 3. Anything else
      // (hooks, module-level code, deleted or unparsed content) can affect every test beneath it.
      const conftestSeeds = report.seeds.filter((x) => x.path === f.path);
      const rec = headSnap.files.find((x) => x.path === f.path);
      const fixtureOnly =
        opts.fineFixtures === true && isConftest && f.symbolAnalysis === "done" && conftestSeeds.length > 0 &&
        conftestSeeds.every((x) => x.change !== "deleted" && x.change !== "module_level" && x.kind === "function" && (rec?.facts?.symbols.find((y) => y.qualifiedName === x.symbol)?.decorators ?? []).some((d) => /(^|\.)fixture\b/.test(d)));
      if (fixtureOnly) continue;
      for (const t of discovery.files) {
        if (t.language !== "python" || !t.path.startsWith(dir)) continue;
        if (isConftest) add({ path: t.path, reason: "support-file", depth: 0, allTests: true, tests: allNames(t), because: `${f.path} changed and applies to every test beneath ${dir || "the repository root"}`, confidence: "CONFIRMED", chain: [] });
      }
    }
  }

  // 3. Tests that use a changed pytest fixture, directly, through another fixture that uses it, through
  // `usefixtures`, or because the fixture is autouse. Fixtures are matched by name within their visibility scope
  // (a conftest.py directory, or the defining file). Overrides are not resolved, so a same-named fixture elsewhere in
  // scope may select a test that does not use the changed one: that over-selects, it never under-selects.
  interface Fixture { name: string; path: string; scopeDir: string | null; params: string[]; autouse: boolean; symbol: string }
  const fixtures: Fixture[] = [];
  for (const rec of headSnap.files) {
    if (rec.language !== "python" || !rec.facts) continue;
    for (const sym of rec.facts.symbols) {
      const dec = (sym.decorators ?? []).find((d) => /(^|\.)fixture\b/.test(d));
      if (!dec || sym.kind !== "function") continue;
      const renamed = /\bname\s*=\s*['"]([A-Za-z_]\w*)['"]/.exec(dec)?.[1];
      fixtures.push({
        name: renamed ?? sym.name,
        path: rec.path,
        scopeDir: /(^|\/)conftest\.py$/.test(rec.path) ? rec.path.slice(0, rec.path.lastIndexOf("/") + 1) : null,
        params: (sym.params ?? []).map((p) => p.name),
        autouse: /\bautouse\s*=\s*True\b/.test(dec),
        symbol: sym.qualifiedName,
      });
    }
  }
  const visibleTo = (fx: Fixture, testPath: string) => (fx.scopeDir === null ? testPath === fx.path : testPath.startsWith(fx.scopeDir));
  const overlaps = (a: Fixture, b: Fixture) =>
    a.scopeDir === null ? visibleTo(b, a.path) : b.scopeDir === null ? visibleTo(a, b.path) : a.scopeDir.startsWith(b.scopeDir!) || b.scopeDir.startsWith(a.scopeDir);
  const changedFixtures = fixtures.filter((f) => report.seeds.some((s) => s.change !== "deleted" && s.kind === "function" && s.path === f.path && s.symbol === f.symbol));
  if (changedFixtures.length) {
    const affected = new Map<Fixture, { direct: boolean; via: string }>(changedFixtures.map((f) => [f, { direct: true, via: `changed fixture ${f.name} (${f.path})` }]));
    for (let grew = true; grew; ) {
      grew = false;
      for (const f of fixtures) {
        if (affected.has(f)) continue;
        const dep = [...affected.keys()].find((a) => f.params.includes(a.name) && overlaps(a, f));
        if (dep) {
          affected.set(f, { direct: false, via: `fixture ${f.name} (${f.path}) uses ${dep.name}, which ${affected.get(dep)!.via.startsWith("changed") ? "changed" : "depends on a changed fixture"}` });
          grew = true;
        }
      }
    }
    for (const t of discovery.files) {
      if (t.language !== "python") continue;
      const trec = headSnap.files.find((x) => x.path === t.path);
      for (const [fx, info] of affected) {
        if (!visibleTo(fx, t.path)) continue;
        if (fx.autouse) {
          add({ path: t.path, reason: "fixture", depth: 1, allTests: true, tests: allNames(t), because: `autouse fixture ${fx.name} (${fx.path}) applies to every test here; ${info.via}`, confidence: "INFERRED", chain: [] });
          continue;
        }
        const users = t.tests.filter((tt) => {
          const sym = trec?.facts?.symbols.find((x) => x.id === tt.symbol);
          const viaParam = (sym?.params ?? []).some((p) => p.name === fx.name);
          const viaMark = (sym?.decorators ?? []).some((d) => /usefixtures/.test(d) && new RegExp(`['"]${fx.name}['"]`).test(d));
          return viaParam || viaMark;
        });
        if (users.length) add({ path: t.path, reason: "fixture", depth: info.direct ? 1 : 2, allTests: users.length === t.tests.length, tests: users.map((u) => u.name), because: info.direct ? `uses changed fixture ${fx.name} (${fx.path})` : `uses fixture ${fx.name}: ${info.via}`, confidence: info.direct ? "CONFIRMED" : "INFERRED", chain: [] });
      }
    }
  }

  // 4. By-file fallback where the graph cannot follow a use. Driven by the impact report's insufficient list, so a
  // method whose instance calls the type checker resolved no longer widens selection to the whole file.
  const filesToWiden = new Map<string, { why: string; note: string }>();
  for (const i of report.insufficient) {
    const inst = /^instance method (\S+) changed/.exec(i.reason);
    if (inst && i.path) filesToWiden.set(i.path, { why: `instance method ${inst[1]} changed`, note: `${i.reason}, so tests that depend on ${i.path} are selected by file` });
    const m = /^star import of changed module (\S+)/.exec(i.reason);
    if (m && i.path) filesToWiden.set(i.path, { why: `star import of changed module ${m[1]}`, note: `${i.path} star-imports changed module ${m[1]}: tests that depend on ${i.path} are selected by file` });
  }
  for (const [path, info] of filesToWiden) {
    notes.push(info.note);
    const node = fileId(path);
    const graph = headGraph.nodes.has(node) ? headGraph : baseGraph;
    if (!graph.nodes.has(node)) continue;
    if (testsByPath.has(path)) add({ path, reason: "by-file", depth: 1, allTests: true, tests: allNames(testsByPath.get(path)!), because: info.why, confidence: "INFERRED", chain: [] });
    const hits = graph.traverse([node], { direction: "in", maxDepth, edgeFilter: FILE_EDGES });
    for (const [id, hit] of hits) {
      const p = pathOfNode(id);
      const t = testsByPath.get(p);
      if (!t) continue;
      const edges = graph.explain(hits, id);
      const chain: ImpactStep[] = [...edges].reverse().map((e) => ({ from: e.from, to: e.to, kind: e.kind, rule: e.rule, confidence: e.confidence, evidence: e.evidence.map((x) => ({ path: x.path, line: x.line })) }));
      add({ path: p, reason: "by-file", depth: hit.depth, allTests: true, tests: allNames(t), because: `${info.why}; the test depends on ${path}`, confidence: "INFERRED", chain });
    }
  }

  // 5. Coverage gaps: changed code that no test reaches, and untested direct dependants.
  const testPaths = new Set(discovery.files.map((f) => f.path));
  const reaches = (graph: DependencyGraph, node: string): boolean => {
    if (!graph.nodes.has(node)) return false;
    const hits = graph.traverse([node], { direction: "in", maxDepth, edgeFilter: dependantEdgeFilter(graph, node.startsWith("sym:")) });
    for (const id of hits.keys()) if (testPaths.has(pathOfNode(id))) return true;
    return false;
  };
  const uncovered: UncoveredComponent[] = [];
  const wideSet = new Set(filesToWiden.keys());
  for (const s of report.seeds) {
    if (s.change === "deleted" || testPaths.has(s.path) || supportSet.has(s.path)) continue;
    const graph = s.graph === "base" ? baseGraph : headGraph;
    if (reaches(graph, s.node)) continue;
    // a changed file that some selected test depends on is covered at file level
    if (wideSet.has(s.path) && [...picked.values()].some((p) => p.reason === "by-file")) continue;
    uncovered.push({ role: "changed", path: s.path, ...(s.symbol ? { symbol: s.symbol } : {}), detail: s.symbol ? `${s.symbol} (${s.change.replace("_", " ")})` : `module-level code (${s.change.replace("_", " ")})` });
  }
  // 5b. A changed component for which no test impact was counted. Either no test reaches it, or tests only import it
  // and the graph found no use (module attribute access, dispatch through another object). Dropping those tests would
  // silently exclude them while dependency information is uncertain, so tests that import the changed file are
  // selected by file as INFERRED. Found on a real repository (click, completion fix: 7 tests executed the changed
  // lines, 0 were selected).
  for (const s of report.seeds) {
    if (testPaths.has(s.path) || supportSet.has(s.path) || s.change === "deleted") continue;
    const reachedByTest = report.impacts.some((i) => testsByPath.has(i.path) && i.chain.some((st) => st.from === s.node || st.to === s.node));
    if (reachedByTest) continue;
    const fnode = fileId(s.path);
    const graph = headGraph.nodes.has(fnode) ? headGraph : baseGraph;
    if (!graph.nodes.has(fnode)) continue;
    // direct importers first: the closest evidence; widen to transitive importers only when no test imports the file
    let hits = graph.traverse([fnode], { direction: "in", maxDepth: 1, edgeFilter: FILE_EDGES });
    if (![...hits.keys()].some((id) => testsByPath.has(pathOfNode(id)))) hits = graph.traverse([fnode], { direction: "in", maxDepth, edgeFilter: FILE_EDGES });
    const what = s.symbol ?? "module-level code";
    let found = 0;
    for (const [id, hit] of hits) {
      const p = pathOfNode(id);
      const t = testsByPath.get(p);
      if (!t) continue;
      const edges = graph.explain(hits, id);
      const chain: ImpactStep[] = [...edges].reverse().map((e) => ({ from: e.from, to: e.to, kind: e.kind, rule: e.rule, confidence: e.confidence, evidence: e.evidence.map((x) => ({ path: x.path, line: x.line })) }));
      add({ path: p, reason: "by-file", depth: hit.depth, allTests: true, tests: allNames(t), because: `${what} changed in ${s.path} and no test use of it was found; this test depends on the file`, confidence: "INFERRED", chain });
      found++;
    }
    if (found > 0) {
      notes.push(`${what} in ${s.path}: no test use was found at symbol level; ${found} test file(s) that depend on the file are selected by file (inferred)`);
      const k = uncovered.findIndex((u) => u.role === "changed" && u.path === s.path && u.symbol === s.symbol);
      if (k >= 0) uncovered.splice(k, 1);
    }
  }
  for (const i of report.impacts) {
    if (i.level !== "direct" || !i.symbol || testPaths.has(i.path) || supportSet.has(i.path)) continue;
    if (reaches(headGraph, i.node)) continue;
    uncovered.push({ role: "direct-dependant", path: i.path, symbol: i.symbol, detail: `${i.symbol} depends on a changed component (${i.because})` });
  }

  // 5c. A changed member of a class (getter, method) that no test reaches directly. Instance use of members is
  // not followed edge by edge, but a test that references the class itself can reach them. Select those tests as
  // INFERRED. Found on unjs/ufo: a change in a stringify helper reached `$URL.get search`, tests used `new $URL(...)`
  // and none was selected.
  // Candidates: class members affected at any depth that no test reaches through the graph.
  const memberCandidates = new Map<string, { path: string; symbol: string }>();
  for (const i of report.impacts) {
    if (!i.symbol || !i.symbol.includes(".") || testPaths.has(i.path) || supportSet.has(i.path)) continue;
    if (reaches(headGraph, i.node)) continue;
    memberCandidates.set(i.node, { path: i.path, symbol: i.symbol });
  }
  for (const u of uncovered) if (u.role === "direct-dependant" && u.symbol?.includes(".")) memberCandidates.set(`${u.path}#${u.symbol}`, { path: u.path, symbol: u.symbol });
  for (const u of memberCandidates.values()) {
    const cls = u.symbol.split(".")[0]!;
    const node = `sym:${u.path}#${cls}`;
    const graph = headGraph.nodes.has(node) ? headGraph : baseGraph;
    if (!graph.nodes.has(node)) continue;
    const hits = graph.traverse([node], { direction: "in", maxDepth, edgeFilter: dependantEdgeFilter(graph, true) });
    let found = 0;
    for (const [id, hit] of hits) {
      const p = pathOfNode(id);
      const t = testsByPath.get(p);
      if (!t) continue;
      const edges = graph.explain(hits, id);
      const chain: ImpactStep[] = [...edges].reverse().map((e) => ({ from: e.from, to: e.to, kind: e.kind, rule: e.rule, confidence: e.confidence, evidence: e.evidence.map((x) => ({ path: x.path, line: x.line })) }));
      add({ path: p, reason: "by-file", depth: hit.depth, allTests: true, tests: allNames(t), because: `${u.symbol} depends on changed code and no test reaches the member directly; this test uses class ${cls}`, confidence: "INFERRED", chain });
      found++;
    }
    if (found > 0) {
      notes.push(`${u.symbol} (${u.path}) depends on changed code and is not reached directly; ${found} test file(s) that use class ${cls} are selected by file (inferred)`);
      const k = uncovered.findIndex((x) => x.role === "direct-dependant" && x.path === u.path && x.symbol === u.symbol);
      if (k >= 0) uncovered.splice(k, 1);
    }
  }

  const additionalTesting = uncovered.map((u) =>
    u.role === "changed" ? `Add or run a test that exercises ${u.symbol ?? u.path} (${u.path}); no existing test reaches it.` : `Add or run a test that exercises ${u.symbol} (${u.path}), which depends on changed code and is not reached by any test.`,
  );

  // 6. Recommendation.
  const reasons = fullSuiteReasons(run);
  const selected = [...picked.values()].sort((a, b) => a.depth - b.depth || a.path.localeCompare(b.path));
  if (report.seeds.length === 0 && selected.length === 0 && reasons.length === 0) notes.push("no component changed (formatting, comments or whitespace only), so no tests are needed");
  if (mapping.unmapped.length) notes.push(`${mapping.unmapped.length} test file(s) have no edge into repository code and are never selected by analysis`);
  const totalTests = discovery.stats.tests;
  const selectedTests = selected.reduce((n, s) => n + s.tests.length, 0);
  const testFiles = discovery.stats.testFiles;
  return {
    base: report.base,
    head: report.head,
    summary: {
      seeds: report.seeds.length,
      testFiles,
      selectedFiles: selected.length,
      totalTests,
      selectedTests,
      fileReduction: testFiles ? Math.round((1 - selected.length / testFiles) * 10000) / 10000 : 0,
    },
    recommendation: { mode: reasons.length ? "full" : "targeted", reasons: reasons.length ? reasons : ["every changed component was traced through the dependency graph"] },
    selected,
    uncovered,
    additionalTesting,
    unmappedTestFiles: mapping.unmapped,
    notes,
  };
}
