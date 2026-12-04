// Real-repository mutation evaluation for JS/TS projects that use vitest.
// For seeded mutations of real source lines, compare PATCHWORK's selection with the project's own failing tests.
// Ground truth is a failure truth: a test is affected when it fails on the mutated code. Mutants that the full
// suite does not detect are reported separately and never counted as selection successes or failures.
// Usage: node mutate_ts.mjs <repoDir> <outJson> [--seed 1] [--count 25] [--src src[,other/src]] [--vitest-args "--coverage.enabled=false"]
// Failures that already exist on the unmutated commit are recorded and excluded, so a project whose suite is not fully green still works.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const args = process.argv.slice(2);
const repo = args[0], out = args[1];
const opt = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const SEED = Number(opt("seed", 1)), COUNT = Number(opt("count", 25)), SRC = opt("src", "src").split(","), VARGS = opt("vitest-args", "").split(" ").filter(Boolean);
const CLI = new URL("../../packages/cli/dist/main.js", import.meta.url).pathname;
const ENV = { ...process.env, GIT_AUTHOR_NAME: "m", GIT_AUTHOR_EMAIL: "m@x.invalid", GIT_COMMITTER_NAME: "m", GIT_COMMITTER_EMAIL: "m@x.invalid", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (...a) => execFileSync("git", ["-C", repo, ...a], { env: ENV, encoding: "utf8" }).trim();
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const rand = rng(SEED);

const walk = (d) => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
const files = SRC.flatMap((d) => walk(join(repo, d))).filter((p) => /\.ts$/.test(p) && !/\.d\.ts$/.test(p)).map((p) => relative(repo, p));

// candidate mutations: line-level, inside function bodies (indented lines), skipping comments and imports
const OPS = [
  [/ === /, " !== ", "flip ==="], [/ !== /, " === ", "flip !=="], [/ && /, " || ", "and->or"], [/ \|\| /, " && ", "or->and"],
  [/ < /, " >= ", "< to >="], [/ > /, " <= ", "> to <="], [/\b(\d+)\b(?!\.)/, null, "bump number"],
];
const cands = [];
for (const f of files) {
  const lines = readFileSync(join(repo, f), "utf8").split("\n");
  lines.forEach((l, i) => {
    if (!/^\s{2,}/.test(l) || /^\s*(\/\/|\*|\/\*|import |export type|type |interface )/.test(l) || /['"`].*(===|&&|\|\||<|>).*['"`]/.test(l)) return;
    for (const [re, rep, name] of OPS) if (re.test(l)) cands.push({ f, i, name, re, rep });
  });
}
const picks = [];
const pool = [...cands];
while (picks.length < COUNT && pool.length) picks.push(pool.splice(Math.floor(rand() * pool.length), 1)[0]);

const runJson = (cmd, a, cwd) => { try { return execFileSync(cmd, a, { cwd, env: ENV, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] }); } catch (e) { return e.stdout ?? ""; } };
const results = [];
const baseRev = git("rev-parse", "HEAD");
function vitestFailures() {
  const outFile = "/tmp/pw-vitest.json";
  writeFileSync(outFile, "");
  runJson("npx", ["vitest", "run", "--reporter=json", `--outputFile=${outFile}`, ...VARGS], repo);
  const j = JSON.parse(readFileSync(outFile, "utf8"));
  const failedFiles = new Set(), failedTests = new Set();
  for (const tf of j.testResults) {
    const rel = relative(repo, tf.name);
    for (const t of tf.assertionResults) if (t.status === "failed") { failedFiles.add(rel); failedTests.add(`${rel}::${t.title}`); }
    if (tf.status === "failed" && tf.assertionResults.every((t) => t.status !== "failed")) failedFiles.add(rel);
  }
  return { failedFiles, failedTests };
}
const baseline = vitestFailures();
console.log(JSON.stringify({ baselineFailingFiles: [...baseline.failedFiles] }));
for (const m of picks) {
  const path = join(repo, m.f);
  const orig = readFileSync(path, "utf8").split("\n");
  const line = orig[m.i];
  orig[m.i] = m.rep === null ? line.replace(m.re, (x) => String(Number(x) + 1)) : line.replace(m.re, m.rep);
  writeFileSync(path, orig.join("\n"));
  git("commit", "-qam", "mutant");
  const rec = { source: m.f, file: m.f, line: m.i + 1, mutation: m.name, before: line.trim(), after: orig[m.i].trim() };
  try {
    const now = vitestFailures();
    const failedFiles = new Set([...now.failedFiles].filter((f) => !baseline.failedFiles.has(f)));
    const failedTests = new Set([...now.failedTests].filter((t) => !baseline.failedTests.has(t) && !baseline.failedFiles.has(t.split("::")[0])));
    rec.killedByFullSuite = failedFiles.size > 0;
    rec.failedFiles = [...failedFiles];
    for (const [label, extra] of [["file", []], ["fineTests", ["--fine-tests"]]]) {
      const sel = JSON.parse(execFileSync("node", [CLI, "select", repo, "--base", baseRev, "--head", "HEAD", "--json", ...extra], { encoding: "utf8", maxBuffer: 1 << 28 }));
      const selFiles = new Set(sel.selected.map((s) => s.path));
      const selTests = new Set(sel.selected.flatMap((s) => s.tests.map((t) => `${s.path}::${t}`)));
      rec[label] = {
        mode: sel.recommendation.mode, selectedFiles: selFiles.size, selectedTests: selTests.size,
        missedFiles: rec.failedFiles.filter((f) => !selFiles.has(f)),
        missedFailingTests: [...failedTests].filter((t) => !selTests.has(t)).length,
      };
    }
    rec.failingTests = failedTests.size;
  } catch (e) { rec.error = String(e.message).slice(0, 300); }
  git("reset", "-q", "--hard", baseRev);
  results.push(rec);
  console.log(JSON.stringify({ f: rec.source, l: rec.line, killed: rec.killedByFullSuite, err: rec.error, miss: rec.file?.missedFiles }));
}
const killed = results.filter((r) => r.killedByFullSuite && r.file);
const summary = {
  repo: repo.split("/").pop(), commit: baseRev, seed: SEED, mutants: results.length, killedByFullSuite: killed.length, survived: results.filter((r) => r.killedByFullSuite === false).length, errors: results.filter((r) => r.error).length,
  fileLevel: { mutantsWithMissedFile: killed.filter((r) => r.file.missedFiles.length).length, totalTestsRunMedian: med(killed.map((r) => r.file.selectedTests)) },
  fineTests: { mutantsWithMissedFailingTest: killed.filter((r) => r.fineTests.missedFailingTests).length, selectedTestsMedian: med(killed.map((r) => r.fineTests.selectedTests)) },
};
function med(a) { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; }
writeFileSync(out, JSON.stringify({ summary, results }, null, 1));
console.log(JSON.stringify(summary, null, 1));
