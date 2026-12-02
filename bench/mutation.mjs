// Mutation-testing validation of test selection.
//
// For each generated repository and each mutation: apply one semantic change, ask PATCHWORK which tests to run,
// run the recommended tests, run the full suite, and compare. A mutation the full suite does not catch is not
// counted against selection (it is an equivalent mutant or a genuine test gap; the framework cannot tell which,
// and reports them as their own bucket with examples).
//
// Usage: node bench/mutation.mjs [--seeds 3] [--mutations 6] [--lang python,typescript] [--out bench/results/mutation.json]
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GitRepo, selectTests } from "../packages/engine/dist/index.js";

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const SEEDS = Number(opt("seeds", 3));
const MUTATIONS = Number(opt("mutations", 6));
const LANGS = String(opt("lang", "python,typescript")).split(",");
const OUT = opt("out", "bench/results/mutation.json");
const REPO_ROOT = process.cwd();
const MODULES = 20;

const ENV = { ...process.env, GIT_AUTHOR_NAME: "b", GIT_AUTHOR_EMAIL: "b@x.invalid", GIT_COMMITTER_NAME: "b", GIT_COMMITTER_EMAIL: "b@x.invalid", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (dir, ...a) => execFileSync("git", ["-C", dir, ...a], { env: ENV, encoding: "utf8" }).trim();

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

function write(dir, files) {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
}

// Every module i computes f_i(x) = sum(f_j(x) for j in deps_i) + K_i, so the generator can compute exact values.
function moduleModel(rand) {
  const deps = [];
  const K = [];
  for (let i = 0; i < MODULES; i++) {
    const n = rand() < 0.5 ? 0 : 1 + Math.floor(rand() * 2);
    deps.push([...new Set(Array.from({ length: n }, () => Math.floor(rand() * i)))].filter((j) => j < i));
    K.push(1 + Math.floor(rand() * 9));
  }
  return { deps, K };
}
function valueAt(model, i, x, memo = new Map()) {
  const key = `${i}:${x}`;
  if (!memo.has(key)) memo.set(key, (model.deps[i].length ? model.deps[i].reduce((s, j) => s + valueAt(model, j, x, memo), 0) : x) + model.K[i]);
  return memo.get(key);
}

function pythonRepo(model) {
  const files = { "pkg/__init__.py": "", "tests/__init__.py": "" };
  for (let i = 0; i < MODULES; i++) {
    const imps = model.deps[i].map((j) => `from pkg.m${j} import f${j}`).join("\n");
    const sum = model.deps[i].map((j) => `f${j}(x)`).join(" + ");
    files[`pkg/m${i}.py`] = `${imps}${imps ? "\n" : ""}\ndef f${i}(x):\n    return ${sum ? `${sum} + ` : "x + "}${model.K[i]}\n`;
  }
  // 75% of modules get a test; the rest are uncovered on purpose, to exercise honest reporting.
  for (let i = 0; i < MODULES; i++) {
    if (i % 4 === 3) continue;
    files[`tests/test_m${i}.py`] = `import unittest\nfrom pkg.m${i} import f${i}\n\n\nclass TestM${i}(unittest.TestCase):\n    def test_f${i}(self):\n        self.assertEqual(f${i}(1), ${valueAt(model, i, 1)})\n`;
  }
  return files;
}

function typescriptRepo(model) {
  const files = { "package.json": JSON.stringify({ name: "mutation-fixture", private: true, type: "module" }) };
  for (let i = 0; i < MODULES; i++) {
    const imps = model.deps[i].map((j) => `import { f${j} } from "./m${j}";`).join("\n");
    const sum = model.deps[i].map((j) => `f${j}(x)`).join(" + ");
    files[`src/m${i}.ts`] = `${imps}${imps ? "\n" : ""}export function f${i}(x: number): number {\n  return ${sum ? `${sum} + ` : "x + "}${model.K[i]};\n}\n`;
  }
  for (let i = 0; i < MODULES; i++) {
    if (i % 4 === 3) continue;
    files[`tests/m${i}.test.ts`] = `import { it, expect } from "vitest";\nimport { f${i} } from "../src/m${i}";\nit("f${i}", () => { expect(f${i}(1)).toBe(${valueAt(model, i, 1)}); });\n`;
  }
  return files;
}

// Mutation operators, applied to the one arithmetic line the generator put in the file. Each returns null when the
// operator does not apply, so the caller can skip it.
const OPERATORS = [
  { name: "negate-constant", apply: (text, K) => text.replace(`+ ${K}`, `- ${K}`) },
  { name: "bump-constant", apply: (text, K) => text.replace(`+ ${K}`, `+ ${K + 1}`) },
];

function runPython(dir, selected) {
  // selected: null means the full suite. Otherwise a list of { path, allTests, tests }.
  if (selected === null) return spawnSync("python3", ["-m", "unittest", "discover", "-s", "tests", "-t", "."], { cwd: dir, encoding: "utf8", timeout: 120000 });
  const targets = [];
  for (const s of selected) {
    const mod = s.path.slice(0, -3).replaceAll("/", ".");
    if (s.allTests) targets.push(mod);
    else for (const t of s.tests) targets.push(`${mod}.${t}`);
  }
  if (!targets.length) return { status: 0, stdout: "no tests selected\n" };
  return spawnSync("python3", ["-m", "unittest", ...targets], { cwd: dir, encoding: "utf8", timeout: 120000 });
}

const VITEST = join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs");
function runTypescript(dir, selected) {
  const args = [VITEST, "run", "--root", dir, "--reporter=basic", "--no-color"];
  if (selected !== null) {
    if (!selected.length) return { status: 0, stdout: "no tests selected\n" };
    args.push(...selected.map((s) => s.path));
  }
  return spawnSync("node", args, { cwd: dir, encoding: "utf8", timeout: 120000, env: { ...process.env, CI: "1" } });
}

async function trial(lang, seed) {
  const rand = rng(seed * 7919 + (lang === "python" ? 13 : 97));
  const model = moduleModel(rand);
  const dir = mkdtempSync(join(tmpdir(), `pw-mut-${lang}-`));
  try {
    git(dir, "init", "-q", "-b", "main");
    write(dir, lang === "python" ? pythonRepo(model) : typescriptRepo(model));
    if (lang === "typescript") symlinkSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"), "junction");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "base");
    const base = git(dir, "rev-parse", "HEAD");
    // sanity: the unmutated full suite must pass, otherwise the fixture itself is broken
    const sane = lang === "python" ? runPython(dir, null) : runTypescript(dir, null);
    if (sane.status !== 0) throw new Error(`unmutated ${lang} suite fails: ${(sane.stderr || sane.stdout || "").slice(-400)}`);

    const results = [];
    for (let m = 0; m < MUTATIONS; m++) {
      let target = -1, op = null, mutated = null, original = null, path = "";
      for (let attempt = 0; attempt < 10 && !mutated; attempt++) {
        target = Math.floor(rand() * MODULES);
        op = OPERATORS[Math.floor(rand() * OPERATORS.length)];
        path = lang === "python" ? `pkg/m${target}.py` : `src/m${target}.ts`;
        original = git(dir, "show", `HEAD:${path}`);
        const out = op.apply(original, model.K[target]);
        if (out && out !== original) mutated = out;
      }
      if (!mutated) continue;
      const full = join(dir, path);
      writeFileSync(full, mutated);
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", `mutation ${op.name} on ${path}`);
      const head = git(dir, "rev-parse", "HEAD");
      try {
        const selection = await selectTests(new GitRepo(dir), base, head);
        const fullRun = lang === "python" ? runPython(dir, null) : runTypescript(dir, null);
        const killedByFull = fullRun.status !== 0;
        const recommended = selection.recommendation.mode === "full" ? null : selection.selected;
        const selRun = lang === "python" ? runPython(dir, recommended) : runTypescript(dir, recommended);
        const caughtBySelected = selRun.status !== 0;
        results.push({
          mutation: `${op.name} ${path}`,
          coveredByFullSuite: killedByFull,
          caughtBySelected,
          recommendation: selection.recommendation.mode,
          selectedFiles: selection.summary.selectedFiles,
          testFiles: selection.summary.testFiles,
          ...(killedByFull && !caughtBySelected ? { miss: (selRun.stdout || "").slice(-200), fullTail: (fullRun.stdout || fullRun.stderr || "").slice(-200) } : {}),
        });
      } finally {
        git(dir, "reset", "-q", "--hard", base);
      }
    }
    return results;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function tally(results) {
  const covered = results.filter((r) => r.coveredByFullSuite);
  const missed = covered.filter((r) => !r.caughtBySelected);
  return {
    mutations: results.length,
    killedByFullSuite: covered.length,
    notKilledByFullSuite: results.length - covered.length,
    caughtBySelected: covered.length - missed.length,
    missedBySelected: missed.length,
    // Detection rate is measured only over mutations the full suite demonstrably catches.
    detectionRate: covered.length ? Math.round(((covered.length - missed.length) / covered.length) * 10000) / 10000 : null,
    fullSuiteRecommended: results.filter((r) => r.recommendation === "full").length,
    misses: missed.map((r) => ({ mutation: r.mutation, selectedFiles: r.selectedFiles, recommendation: r.recommendation })),
    uncoveredExamples: results.filter((r) => !r.coveredByFullSuite).slice(0, 5).map((r) => r.mutation),
  };
}

const started = Date.now();
const out = {
  meta: {
    date: new Date().toISOString(),
    node: process.version,
    python: spawnSync("python3", ["--version"], { encoding: "utf8" }).stdout.trim(),
    seeds: SEEDS,
    mutationsPerSeed: MUTATIONS,
    modulesPerRepo: MODULES,
    operators: OPERATORS.map((o) => o.name),
    note: "Detection rate counts only mutations the full suite catches. Mutations on uncovered code are reported separately, never counted as selection successes or failures.",
  },
};
for (const lang of LANGS) {
  const all = [];
  for (let s = 0; s < SEEDS; s++) all.push(...(await trial(lang, s + 1)));
  out[lang] = tally(all);
  console.log(`${lang}: ${JSON.stringify(out[lang], null, 1)}`);
}
out.meta.wallSeconds = Math.round((Date.now() - started) / 1000);
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(out, null, 2) + "\n");
console.log(`wrote ${OUT}`);
