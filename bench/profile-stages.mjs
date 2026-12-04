// Times snapshot and graph construction with and without the type checker. Usage: HOME-relative path edited below; run after npm run build.
import { GitRepo, analyseSnapshot, buildGraph } from "../packages/engine/dist/index.js";
const r = new GitRepo(process.argv[2]);
for (const types of [true, false]) {
  const t=performance.now();
  const s = await analyseSnapshot(r, "HEAD");
  const t1=performance.now();
  const g = await buildGraph(r, s, { types: types ? "auto" : "off" });
  console.log({types, snapshotMs: Math.round(t1-t), graphMs: Math.round(performance.now()-t1), typeMs: g.stats.typeResolution.durationMs, typeNote: g.stats.typeResolution.note});
}
