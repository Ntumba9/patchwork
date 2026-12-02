// Performance benchmark v2: repeated CLI runs (median, p95, peak RSS) plus API-level stage timings,
// cache hit rate and concurrent-analysis behaviour.
// Usage: node bench/perf.mjs <repo-dir>... [--generated 200,1000] [--reps 5] [--out bench/results/perf.json]
// Every number in the output is measured in this run; nothing is carried over or estimated.
import { execFileSync, spawnSync } from "node:child_process";
import { cpus } from "node:os";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const repos = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")));
const GEN = opt("generated", "").split(",").filter(Boolean).map(Number);
const REPS = Number(opt("reps", 5));
const OUT = opt("out", "bench/results/perf.json");
const CLI = join(process.cwd(), "packages/cli/dist/main.js");
const ENGINE = join(process.cwd(), "packages/engine/dist/index.js");
const ENV = { ...process.env, GIT_AUTHOR_NAME: "b", GIT_AUTHOR_EMAIL: "b@x.invalid", GIT_COMMITTER_NAME: "b", GIT_COMMITTER_EMAIL: "b@x.invalid", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (dir, ...a) => execFileSync("git", ["-C", dir, ...a], { env: ENV, encoding: "utf8" }).trim();

const PY = "import resource,subprocess,sys,time,json\nt=time.time()\np=subprocess.run(sys.argv[1:],stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)\nprint(json.dumps({'ms':round((time.time()-t)*1000),'kb':resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss,'exit':p.returncode}))";
/** Wall time and the peak resident set of the largest child process (the node process; git children are smaller). */
function measure(cmdArgs) {
  const p = spawnSync("python3", ["-c", PY, "node", CLI, ...cmdArgs], { encoding: "utf8" });
  const r = JSON.parse(p.stdout);
  return { ms: r.ms, peakRssMb: Math.round(r.kb / 1024), exit: r.exit };
}

const median = (xs) => xs.slice().sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)];
/** Nearest-rank p95; with few repetitions this is close to the max, and is labelled with the rep count. */
const p95 = (xs) => xs.slice().sort((a, b) => a - b)[Math.max(0, Math.ceil(0.95 * xs.length) - 1)];
const summarise = (runs) => ({ runs, medianMs: median(runs.map((r) => r.ms)), p95Ms: p95(runs.map((r) => r.ms)), peakRssMb: Math.max(...runs.map((r) => r.peakRssMb)) });

function generate(n) {
  const dir = mkdtempSync(join(tmpdir(), "pw-perf-"));
  git(dir, "init", "-q", "-b", "main");
  const per = 20;
  for (let i = 0; i < n; i++) {
    const dirp = join(dir, "src", `d${Math.floor(i / per)}`);
    mkdirSync(dirp, { recursive: true });
    const deps = [i - 1, i - 7, i - 31].filter((j) => j >= 0);
    const imp = deps.map((j) => `import { f${j} } from "../d${Math.floor(j / per)}/m${j}";`).join("\n");
    const body = deps.map((j) => ` + f${j}(x)`).join("");
    writeFileSync(join(dirp, `m${i}.ts`), `${imp}\nexport function f${i}(x: number): number {\n  return x + ${i % 9}${body};\n}\n`);
    if (i % 4 === 0) writeFileSync(join(dirp, `m${i}.test.ts`), `import { it, expect } from "vitest";\nimport { f${i} } from "./m${i}";\nit("f${i}", () => { expect(f${i}(1)).toBeGreaterThan(0); });\n`);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  writeFileSync(join(dir, "src/d0/m0.ts"), `export function f0(x: number): number {\n  return x + 100;\n}\n`);
  git(dir, "commit", "-qam", "change root");
  return dir;
}

/** API-level stage timings and cache hit rate on one target. All times measured here, in-process. */
async function stages(t) {
  const { GitRepo, analyseSnapshot, buildGraph, analyseImpact, selectTests, openSqliteCache } = await import(ENGINE);
  const repo = new GitRepo(t.dir);
  const [base, head] = t.range;
  const t0 = performance.now();
  const snap = await analyseSnapshot(repo, head);
  const snapshotMs = Math.round(performance.now() - t0);
  const t1 = performance.now();
  await buildGraph(repo, snap);
  const graphMs = Math.round(performance.now() - t1);
  const t2 = performance.now();
  const impact = await analyseImpact(repo, base, head);
  const impactMs = Math.round(performance.now() - t2);
  const t3 = performance.now();
  await selectTests(repo, base, head);
  const selectionMs = Math.round(performance.now() - t3);
  // cache hit rate: cold run then warm run against one sqlite cache
  const cacheFile = join(tmpdir(), `pw-perf-cache-${process.pid}.sqlite`);
  if (existsSync(cacheFile)) rmSync(cacheFile);
  const c1 = await openSqliteCache(cacheFile);
  const cold = await analyseSnapshot(repo, head, { cache: c1 });
  c1.close();
  const c2 = await openSqliteCache(cacheFile);
  const warm = await analyseSnapshot(repo, head, { cache: c2 });
  c2.close();
  if (existsSync(cacheFile)) rmSync(cacheFile);
  const hitRate = warm.cache ? warm.cache.hits / Math.max(1, warm.cache.hits + warm.cache.misses) : null;
  return { snapshotMs, graphConstructionMs: graphMs, impactAnalysisMs: impactMs, testSelectionMs: selectionMs, cache: { coldMisses: cold.cache?.misses ?? 0, warmHits: warm.cache?.hits ?? 0, warmHitRate: hitRate }, impactItems: impact.impacts.length };
}

/** Wall time for N assess() calls run at once versus one, same repository. Measured, in-process. */
async function concurrency(t, n = 4) {
  const { GitRepo, assess } = await import(ENGINE);
  const [base, head] = t.range;
  const t1 = performance.now();
  await assess(new GitRepo(t.dir), base, head);
  const oneMs = Math.round(performance.now() - t1);
  const t2 = performance.now();
  await Promise.all(Array.from({ length: n }, () => assess(new GitRepo(t.dir), base, head)));
  const nMs = Math.round(performance.now() - t2);
  return { concurrent: n, singleMs: oneMs, allMs: nMs };
}

const targets = repos.map((r) => ({ name: r, dir: r, range: ["HEAD~10", "HEAD"], temp: false }));
for (const n of GEN) targets.push({ name: `generated-${n}-modules`, dir: generate(n), range: ["HEAD~1", "HEAD"], temp: true });

const results = [];
for (const t of targets) {
  const files = git(t.dir, "ls-tree", "-r", "--name-only", "HEAD").split("\n").length;
  const cache = join(tmpdir(), `pw-cache-${process.pid}-${results.length}.sqlite`);
  const base = [t.dir, "--base", t.range[0], "--head", t.range[1]];
  const rep = (args2, fresh) => Array.from({ length: REPS }, () => {
    if (fresh && existsSync(cache)) rmSync(cache);
    return measure(args2);
  });
  const assessNoCache = summarise(rep(["assess", ...base]));
  const assessCacheCold = summarise(rep(["assess", ...base, "--cache", cache], true));
  const warmUp = measure(["assess", ...base, "--cache", cache]); // fill the cache once
  void warmUp;
  const assessCacheWarm = summarise(rep(["assess", ...base, "--cache", cache]));
  if (existsSync(cache)) rmSync(cache);
  const stageTimings = await stages(t);
  const concurrent = await concurrency(t);
  results.push({ name: t.name, filesInTree: files, range: t.range.join(".."), repetitions: REPS, assessNoCache, assessCacheCold, assessCacheWarm, stageTimings, concurrent });
  if (t.temp) rmSync(t.dir, { recursive: true, force: true });
  process.stderr.write(`${t.name} done\n`);
}

const out = {
  methodology: {
    measured: "every number comes from this run; no carried-over or estimated figures",
    repetitions: REPS,
    warmup: "one unmeasured run fills the cache before warm-cache repetitions; cold-cache repetitions delete the cache file first",
    p95: "nearest-rank over the repetition set; with small rep counts it is close to the max",
    peakRss: "ru_maxrss of the node child, reported by python resource; the largest of the repetitions",
    stageTimings: "in-process API calls on the same machine, single run each (not repeated)",
    concurrency: "wall time of 4 concurrent in-process assess calls versus 1, same repository, no cache",
    generatedRepos: "synthetic TS modules with linear plus skip dependencies (i-1, i-7, i-31); structure, not real-world code",
  },
  node: process.version,
  cpus: cpus().length,
  date: new Date().toISOString(),
  results,
};
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify(out.results.map((r) => ({ n: r.name, files: r.filesInTree, cold: r.assessNoCache.medianMs, warm: r.assessCacheWarm.medianMs, hit: r.stageTimings.cache.warmHitRate }))));
