// Risk score spread over real history. Single-commit and five-commit windows on each repository.
// This shows how scores are distributed and which factors saturate. It cannot calibrate weights:
// there is no outcome data (which changes actually broke something) in these repositories.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { GitRepo, assess } from "../packages/engine/dist/index.js";

const repos = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !(i > 0 && all[i - 1] === "--out"));
const OUT = process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1] : "bench/results/risk-distribution.json";
const rows = [];
for (const dir of repos) {
  const repo = new GitRepo(dir);
  const revs = execFileSync("git", ["-C", dir, "rev-list", "--first-parent", "--max-count=40", "HEAD"], { encoding: "utf8" }).trim().split("\n");
  for (const span of [1, 5]) {
    for (let i = 0; i + span < revs.length && i < 20 * span; i += span) {
      const a = await assess(repo, revs[i + span], revs[i], { maxDepth: 10 });
      rows.push({ repo: dir.split("/").pop(), span, head: revs[i].slice(0, 8), score: a.risk.score, level: a.risk.level, changedFiles: a.impact.summary.changedFiles, impacted: a.impact.impacts.length, breaking: a.breaking.length, factors: Object.fromEntries(a.risk.factors.map((f) => [f.name, f.points / f.max])) });
    }
  }
  process.stderr.write(`${dir} done\n`);
}
const summarize = (rs) => {
  const levels = {};
  for (const r of rs) levels[r.level] = (levels[r.level] ?? 0) + 1;
  const scores = rs.map((r) => r.score).sort((a, b) => a - b);
  const q = (p) => scores[Math.min(scores.length - 1, Math.floor(p * scores.length))];
  const names = Object.keys(rs[0]?.factors ?? {});
  const saturated = Object.fromEntries(names.map((n) => [n, Math.round((rs.filter((r) => r.factors[n] >= 1).length / rs.length) * 100)]));
  const zero = Object.fromEntries(names.map((n) => [n, Math.round((rs.filter((r) => r.factors[n] === 0).length / rs.length) * 100)]));
  return { windows: rs.length, levels, scoreMin: scores[0], scoreMedian: q(0.5), scoreP90: q(0.9), scoreMax: scores[scores.length - 1], percentAtFullFactor: saturated, percentAtZeroFactor: zero };
};
const out = { overall: summarize(rows), byRepo: Object.fromEntries([...new Set(rows.map((r) => r.repo))].map((n) => [n, summarize(rows.filter((r) => r.repo === n))])), bySpan: { 1: summarize(rows.filter((r) => r.span === 1)), 5: summarize(rows.filter((r) => r.span === 5)) }, rows };
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(out, null, 1) + "\n");
console.log(JSON.stringify({ overall: out.overall, bySpan: out.bySpan }, null, 1));
