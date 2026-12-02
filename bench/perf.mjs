// Performance benchmark: wall time and peak RSS of CLI runs, cold and with a warm facts cache.
// Usage: node bench/perf.mjs <repo-dir>... [--generated 2000] [--out bench/results/perf.json]
import { execFileSync, spawnSync } from "node:child_process";
import { cpus } from "node:os";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const repos = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")));
const GEN = Number(opt("generated", 0));
const OUT = opt("out", "bench/results/perf.json");
const CLI = join(process.cwd(), "packages/cli/dist/main.js");
const ENV = { ...process.env, GIT_AUTHOR_NAME: "b", GIT_AUTHOR_EMAIL: "b@x.invalid", GIT_COMMITTER_NAME: "b", GIT_COMMITTER_EMAIL: "b@x.invalid", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (dir, ...a) => execFileSync("git", ["-C", dir, ...a], { env: ENV, encoding: "utf8" }).trim();

const PY = "import resource,subprocess,sys,time,json\nt=time.time()\np=subprocess.run(sys.argv[1:],stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)\nprint(json.dumps({'ms':round((time.time()-t)*1000),'kb':resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss,'exit':p.returncode}))";
/** Wall time and the peak resident set of the largest child process (the node process; git children are smaller). */
function measure(cmdArgs) {
  const p = spawnSync("python3", ["-c", PY, "node", CLI, ...cmdArgs], { encoding: "utf8" });
  const r = JSON.parse(p.stdout);
  return { ms: r.ms, peakRssMb: Math.round(r.kb / 1024), exit: r.exit };
}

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

const targets = repos.map((r) => ({ name: r, dir: r, range: ["HEAD~10", "HEAD"], temp: false }));
if (GEN) targets.push({ name: `generated-${GEN}-modules`, dir: generate(GEN), range: ["HEAD~1", "HEAD"], temp: true });
const results = [];
for (const t of targets) {
  const files = git(t.dir, "ls-tree", "-r", "--name-only", "HEAD").split("\n").length;
  const cache = join(tmpdir(), `pw-cache-${process.pid}-${results.length}.sqlite`);
  const base = [t.dir, "--base", t.range[0], "--head", t.range[1]];
  const cold = measure(["assess", ...base]);
  const coldCache = measure(["assess", ...base, "--cache", cache]);
  const warm = measure(["assess", ...base, "--cache", cache]);
  const scan = measure(["scan", t.dir]);
  results.push({ name: t.name, filesInTree: files, range: t.range.join(".."), assessNoCache: cold, assessCacheCold: coldCache, assessCacheWarm: warm, scan });
  if (existsSync(cache)) rmSync(cache);
  if (t.temp) rmSync(t.dir, { recursive: true, force: true });
  process.stderr.write(`${t.name} done\n`);
}
const out = { node: process.version, cpus: cpus().length, results };
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify(out.results.map((r) => ({ n: r.name, files: r.filesInTree, nocache: r.assessNoCache, warm: r.assessCacheWarm, scan: r.scan }))));
