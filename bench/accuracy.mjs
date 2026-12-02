// Accuracy benchmark on generated repositories with known structure.
// Usage: node bench/accuracy.mjs [--seeds 6] [--mutations 5] [--out bench/results/accuracy.json]
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GitRepo, analyseSnapshot, assess, buildGraph, fileId } from "../packages/engine/dist/index.js";

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const SEEDS = Number(opt("seeds", 6));
const MUTATIONS = Number(opt("mutations", 5));
const OUT = opt("out", "bench/results/accuracy.json");

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const ENV = { ...process.env, GIT_AUTHOR_NAME: "b", GIT_AUTHOR_EMAIL: "b@x.invalid", GIT_COMMITTER_NAME: "b", GIT_COMMITTER_EMAIL: "b@x.invalid", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (dir, ...a) => execFileSync("git", ["-C", dir, ...a], { env: ENV, encoding: "utf8" }).trim();
function makeRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), "pw-acc-"));
  git(dir, "init", "-q", "-b", "main");
  write(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  return dir;
}
function write(dir, files) {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
}
const prf = (found, truth) => {
  const f = new Set(found), t = new Set(truth);
  let tp = 0;
  for (const x of f) if (t.has(x)) tp++;
  return { tp, fp: f.size - tp, fn: t.size - tp };
};
const add = (acc, r) => { acc.tp += r.tp; acc.fp += r.fp; acc.fn += r.fn; };
const ratio = (a, b) => (b === 0 ? null : Math.round((a / b) * 10000) / 10000);
const summary = (acc) => ({ ...acc, precision: ratio(acc.tp, acc.tp + acc.fp), recall: ratio(acc.tp, acc.tp + acc.fn) });
const newAcc = () => ({ tp: 0, fp: 0, fn: 0 });

/** Closure of callers: modules whose value depends on `s` through call edges. */
function dependants(calls, s) {
  const rev = new Map();
  for (const [i, ds] of calls) for (const d of ds) (rev.get(d) ?? rev.set(d, []).get(d)).push(i);
  const seen = new Set(), todo = [s];
  while (todo.length) for (const c of rev.get(todo.pop()) ?? []) if (!seen.has(c)) { seen.add(c); todo.push(c); }
  return seen;
}

// ---------- Python scenario (tests are executed for ground truth) ----------
function genPython(seed, N = 40, T = 25) {
  const r = rng(seed);
  const imports = new Map(), calls = new Map(), consts = [], files = { "pkg/__init__.py": "", "tests/__init__.py": "" };
  const importEdges = [];
  for (let i = 0; i < N; i++) {
    consts.push(1 + Math.floor(r() * 9));
    const deps = [];
    const want = i === 0 ? 0 : 1 + Math.floor(r() * 4);
    while (deps.length < Math.min(want, i)) { const j = Math.floor(r() * i); if (!deps.includes(j)) deps.push(j); }
    imports.set(i, deps);
    calls.set(i, deps.filter(() => r() < 0.6));
  }
  const render = (i, c) => {
    const lines = [];
    const terms = [];
    for (const j of imports.get(i)) {
      const style = Math.floor(r() * 4), called = calls.get(i).includes(j);
      if (style === 0) { lines.push(`from pkg.m${j} import f${j}`); if (called) terms.push(`f${j}(x)`); }
      else if (style === 1) { lines.push(`import pkg.m${j} as mod${j}`); if (called) terms.push(`mod${j}.f${j}(x)`); }
      else if (style === 2) { lines.push(`from .m${j} import f${j}`); if (called) terms.push(`f${j}(x)`); }
      else { lines.push(`from pkg import m${j}`); if (called) terms.push(`m${j}.f${j}(x)`); }
      importEdges.push([`pkg/m${i}.py`, `pkg/m${j}.py`]);
    }
    return `${lines.join("\n")}\n\n\ndef f${i}(x):\n    return x + ${c}${terms.map((t) => " + " + t).join("")}\n`;
  };
  const styleSeed = r();
  void styleSeed;
  const evalF = (i, consts_) => 1 + consts_[i] + calls.get(i).reduce((s, j) => s + evalF(j, consts_), 0);
  for (let i = 0; i < N; i++) files[`pkg/m${i}.py`] = render(i, consts[i]);
  const testTargets = new Map();
  for (let t = 0; t < T; t++) {
    const ks = [];
    const n = 1 + Math.floor(r() * 2);
    while (ks.length < n) { const k = Math.floor(r() * N); if (!ks.includes(k)) ks.push(k); }
    testTargets.set(t, ks);
    for (const k of ks) importEdges.push([`tests/test_t${t}.py`, `pkg/m${k}.py`]);
    files[`tests/test_t${t}.py`] = `import unittest\n${ks.map((k) => `from pkg.m${k} import f${k}`).join("\n")}\n\n\nclass T(unittest.TestCase):\n${ks.map((k) => `    def test_${k}(self):\n        self.assertEqual(f${k}(1), ${evalF(k, consts)})\n`).join("\n")}`;
  }
  // Mutation sites: bump a constant. The source is regenerated with the same style choices by re-rendering from saved text.
  return { files, calls, imports, importEdges, N, T, testTargets, consts };
}

function runTests(dir, T) {
  const failing = new Set();
  for (let t = 0; t < T; t++) {
    const p = spawnSync("python3", ["-m", "unittest", `tests.test_t${t}`], { cwd: dir, encoding: "utf8", timeout: 30000 });
    if (p.status !== 0) failing.add(`tests/test_t${t}.py`);
  }
  return failing;
}

async function pythonScenario(seed, depAcc, impAcc, selAcc, extra) {
  const g = genPython(seed);
  const dir = makeRepo(g.files);
  try {
    const repo = new GitRepo(dir);
    const base = git(dir, "rev-parse", "HEAD");
    const baseFail = runTests(dir, g.T);
    if (baseFail.size) throw new Error(`generator bug: ${baseFail.size} tests fail at base (seed ${seed})`);
    // dependency detection
    const snap = await analyseSnapshot(repo, base);
    const built = await buildGraph(repo, snap);
    const found = built.graph.edges.filter((e) => e.kind === "IMPORTS" && e.from.startsWith("file:") && e.to.startsWith("file:")).map((e) => `${e.from.slice(5)}->${e.to.slice(5)}`);
    const truth = g.importEdges.map(([a, b]) => `${a}->${b}`);
    const dep = prf(found, truth);
    add(depAcc, dep);
    if (dep.fn || dep.fp) extra.depMisses.push({ seed, missing: truth.filter((x) => !found.includes(x)).slice(0, 5), spurious: found.filter((x) => !truth.includes(x)).slice(0, 5) });
    // mutations
    const r = rng(seed * 7919 + 1);
    const sites = new Set();
    while (sites.size < MUTATIONS) sites.add(Math.floor(r() * g.N));
    for (const s of sites) {
      const path = `pkg/m${s}.py`;
      const src = g.files[path].replace(/return x \+ (\d+)/, (_, c) => `return x + ${Number(c) + 1000}`);
      git(dir, "checkout", "-q", "-B", `mut${s}`, base);
      write(dir, { [path]: src });
      git(dir, "commit", "-qam", `mutate ${s}`);
      const head = git(dir, "rev-parse", "HEAD");
      const failing = runTests(dir, g.T);
      const truthMods = [...dependants(g.calls, s)].map((i) => `pkg/m${i}.py`);
      const a = await assess(repo, base, head, { maxDepth: 50 });
      const affected = a.impact.affectedFiles;
      // impact: modules and tests together; truth = value-dependent modules + failing tests
      const impTruth = [...truthMods, ...failing];
      const impFound = affected.filter((p) => p !== path);
      add(impAcc, prf(impFound, impTruth));
      { const ex = impFound.filter((x) => !impTruth.includes(x)); if (ex.length && extra.impFp.length < 8) extra.impFp.push({ lang: "python", seed, site: s, spurious: ex.slice(0, 3) }); }
      const selected = a.selection.selected.map((x) => x.path);
      const sel = prf(selected, [...failing]);
      add(selAcc, sel);
      extra.selection.push({ seed, site: s, totalTests: g.T, failing: failing.size, selected: selected.length, missedFailing: sel.fn, full: a.selection.recommendation.mode === "full" });
      git(dir, "checkout", "-q", "main");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- TypeScript scenario (call-graph oracle, tests not executed) ----------
function genTs(seed, N = 40, T = 25) {
  const r = rng(seed + 100000);
  const imports = new Map(), calls = new Map(), files = {}, importEdges = [];
  for (let i = 0; i < N; i++) {
    const deps = [];
    const want = i === 0 ? 0 : 1 + Math.floor(r() * 4);
    while (deps.length < Math.min(want, i)) { const j = Math.floor(r() * i); if (!deps.includes(j)) deps.push(j); }
    imports.set(i, deps);
    calls.set(i, deps.filter(() => r() < 0.6));
  }
  for (let i = 0; i < N; i++) {
    const lines = [], terms = [];
    for (const j of imports.get(i)) {
      const style = Math.floor(r() * 5), called = calls.get(i).includes(j);
      const target = j % 7 === 0 ? `./barrel${j % 3}` : `./m${j}`;
      void target;
      if (style === 0) { lines.push(`import { f${j} } from "./m${j}";`); if (called) terms.push(`f${j}(x)`); }
      else if (style === 1) { lines.push(`import * as ns${j} from "./m${j}";`); if (called) terms.push(`ns${j}.f${j}(x)`); }
      else if (style === 2) { lines.push(`import { f${j} as g${j} } from "./m${j}.js";`); if (called) terms.push(`g${j}(x)`); }
      else if (style === 3) { lines.push(`import { f${j} } from "./index";`); if (called) terms.push(`f${j}(x)`); }
      else { lines.push(`const { f${j} } = require("./m${j}");`); if (called) terms.push(`f${j}(x)`); }
      importEdges.push([`src/m${i}.ts`, style === 3 ? "src/index.ts" : `src/m${j}.ts`]);
      if (style === 3) importEdges.push(["src/index.ts", `src/m${j}.ts`]);
    }
    files[`src/m${i}.ts`] = `${lines.join("\n")}\n\nexport function f${i}(x: number): number {\n  return x + ${1 + Math.floor(r() * 9)}${terms.map((t) => " + " + t).join("")};\n}\n`;
  }
  files["src/index.ts"] = Array.from({ length: N }, (_, i) => `export { f${i} } from "./m${i}";`).join("\n") + "\n";
  // index.ts edges: always present once, whether or not anything imports through it
  for (let i = 0; i < N; i++) importEdges.push(["src/index.ts", `src/m${i}.ts`]);
  const testTargets = new Map();
  for (let t = 0; t < T; t++) {
    const k = Math.floor(r() * N);
    testTargets.set(t, k);
    importEdges.push([`tests/t${t}.test.ts`, `src/m${k}.ts`]);
    files[`tests/t${t}.test.ts`] = `import { it, expect } from "vitest";\nimport { f${k} } from "../src/m${k}";\n\nit("f${k}", () => {\n  expect(f${k}(1)).toBeGreaterThan(0);\n});\n`;
  }
  return { files, calls, importEdges, N, T, testTargets };
}

async function tsScenario(seed, depAcc, impAcc, selAcc, extra) {
  const g = genTs(seed);
  const dir = makeRepo(g.files);
  try {
    const repo = new GitRepo(dir);
    const base = git(dir, "rev-parse", "HEAD");
    const snap = await analyseSnapshot(repo, base);
    const built = await buildGraph(repo, snap);
    const found = built.graph.edges.filter((e) => e.kind === "IMPORTS" && e.from.startsWith("file:") && e.to.startsWith("file:")).map((e) => `${e.from.slice(5)}->${e.to.slice(5)}`);
    const truth = [...new Set(g.importEdges.map(([a, b]) => `${a}->${b}`))];
    const dep = prf(found, truth);
    add(depAcc, dep);
    if (dep.fn || dep.fp) extra.tsDepMisses.push({ seed, missing: truth.filter((x) => !found.includes(x)).slice(0, 5), spurious: found.filter((x) => !truth.includes(x)).slice(0, 5) });
    const r = rng(seed * 104729 + 3);
    const sites = new Set();
    while (sites.size < MUTATIONS) sites.add(Math.floor(r() * g.N));
    for (const s of sites) {
      const path = `src/m${s}.ts`;
      const src = g.files[path].replace(/return x \+ (\d+)/, (_, c) => `return x + ${Number(c) + 1000}`);
      git(dir, "checkout", "-q", "-B", `mut${s}`, base);
      write(dir, { [path]: src });
      git(dir, "commit", "-qam", `mutate ${s}`);
      const head = git(dir, "rev-parse", "HEAD");
      const dep_ = dependants(g.calls, s);
      const truthMods = [...dep_].map((i) => `src/m${i}.ts`);
      const failing = [...g.testTargets].filter(([, k]) => k === s || dep_.has(k)).map(([t]) => `tests/t${t}.test.ts`);
      const a = await assess(repo, base, head, { maxDepth: 50 });
      // index.ts only re-exports; it is not a value dependant, so it is excluded from both sides
      const impFound = a.impact.affectedFiles.filter((p) => p !== path && p !== "src/index.ts");
      add(impAcc, prf(impFound, [...truthMods, ...failing]));
      { const tr = [...truthMods, ...failing]; const miss = tr.filter((x) => !impFound.includes(x)); if (miss.length && extra.impFn.length < 6) extra.impFn.push({ seed, site: s, missed: miss.slice(0, 2).map((m) => ({ file: m, text: (g.files[m] ?? "").split("\n").slice(0, 8).join(" | ") })) }); const ex = impFound.filter((x) => !tr.includes(x)); if (ex.length && extra.impFp.length < 8) extra.impFp.push({ lang: "typescript", seed, site: s, spurious: ex.slice(0, 3) }); }
      const selected = a.selection.selected.map((x) => x.path);
      const sel = prf(selected, failing);
      add(selAcc, sel);
      extra.tsSelection.push({ seed, site: s, totalTests: g.T, affectedTests: failing.length, selected: selected.length, missed: sel.fn, full: a.selection.recommendation.mode === "full" });
      git(dir, "checkout", "-q", "main");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const extra = { depMisses: [], selection: [], tsDepMisses: [], tsSelection: [], impFp: [], impFn: [] };
const py = { dep: newAcc(), imp: newAcc(), sel: newAcc() };
const ts = { dep: newAcc(), imp: newAcc(), sel: newAcc() };
const t0 = Date.now();
for (let s = 1; s <= SEEDS; s++) {
  await pythonScenario(s, py.dep, py.imp, py.sel, extra);
  await tsScenario(s, ts.dep, ts.imp, ts.sel, extra);
  process.stderr.write(`seed ${s}/${SEEDS} done\n`);
}
const skipped = (list, key) => list.reduce((a, x) => a + (x.totalTests - x[key]), 0);
const totalT = (list) => list.reduce((a, x) => a + x.totalTests, 0);
const result = {
  engineVersion: (await import("../packages/engine/dist/types.js")).ANALYZER_VERSION,
  generated: { seeds: SEEDS, mutationsPerSeed: MUTATIONS, modules: 40, testFiles: 25 },
  python: {
    groundTruth: "import statements as generated; value dependants from the call graph; failing tests from actually running them after the mutation",
    dependencyDetection: summary(py.dep),
    impactAnalysis: summary(py.imp),
    testSelection: { ...summary(py.sel), testsSkippedPct: ratio(skipped(extra.selection, "selected"), totalT(extra.selection)), mutationsWithMissedFailingTest: extra.selection.filter((x) => x.missedFailing).length, mutations: extra.selection.length, fullSuiteRecommended: extra.selection.filter((x) => x.full).length },
  },
  typescript: {
    groundTruth: "import statements as generated; value dependants and affected tests from the call graph (tests are not executed)",
    dependencyDetection: summary(ts.dep),
    impactAnalysis: summary(ts.imp),
    testSelection: { ...summary(ts.sel), testsSkippedPct: ratio(skipped(extra.tsSelection, "selected"), totalT(extra.tsSelection)), mutationsWithMissedTest: extra.tsSelection.filter((x) => x.missed).length, mutations: extra.tsSelection.length, fullSuiteRecommended: extra.tsSelection.filter((x) => x.full).length },
  },
  impactFalsePositiveExamples: extra.impFp,
  impactMissExamples: extra.impFn,
  misses: { python: extra.depMisses.slice(0, 5), typescript: extra.tsDepMisses.slice(0, 5) },
  wallSeconds: Math.round((Date.now() - t0) / 1000),
};
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify(result, null, 2));
