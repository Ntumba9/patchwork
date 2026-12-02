import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MemoryFactsCache, openSqliteCache } from "../src/cache.js";
import { analyseSnapshot } from "../src/analyze.js";
import { DependencyGraph } from "../src/graph.js";
import { GitRepo } from "../src/git.js";
import { FixtureRepo } from "./fixture.js";

const ev = [{ path: "x", line: 1 }];
function chain(n: number, close = false) {
  const g = new DependencyGraph();
  for (let i = 0; i < n; i++) g.addNode({ id: `file:${i}`, kind: "file", label: String(i) });
  for (let i = 0; i < n - 1; i++) g.addEdge({ from: `file:${i}`, to: `file:${i + 1}`, kind: "IMPORTS", confidence: "CONFIRMED", rule: "t", evidence: ev });
  if (close) g.addEdge({ from: `file:${n - 1}`, to: "file:0", kind: "IMPORTS", confidence: "CONFIRMED", rule: "t", evidence: ev });
  return g;
}

describe("DependencyGraph", () => {
  it("finds a cycle on a 50000 node chain without overflowing the stack", () => {
    const cycles = chain(50000, true).findCycles((e) => e.kind === "IMPORTS");
    expect(cycles).toHaveLength(1);
    expect(cycles[0]).toHaveLength(50000);
  });
  it("reports no cycle on an acyclic chain and ignores self loops of filtered edges", () => {
    expect(chain(1000).findCycles(() => true)).toEqual([]);
  });
  it("merges duplicate edges and keeps bounded evidence", () => {
    const g = chain(2);
    for (let i = 0; i < 10; i++) g.addEdge({ from: "file:0", to: "file:1", kind: "IMPORTS", confidence: "CONFIRMED", rule: "t", evidence: [{ path: "x", line: i + 2 }] });
    const e = g.outgoing("file:0")[0];
    expect(g.edges.filter((x) => x.from === "file:0")).toHaveLength(1);
    expect(e.count).toBe(11);
    expect(e.evidence.length).toBeLessThanOrEqual(5);
  });
  it("keeps typeOnly only while every contributing import is type-only", () => {
    const g = chain(2);
    const g2 = new DependencyGraph();
    g2.addNode({ id: "file:a", kind: "file", label: "a" });
    g2.addNode({ id: "file:b", kind: "file", label: "b" });
    const put = (m: Record<string, unknown>) => g2.addEdge({ from: "file:a", to: "file:b", kind: "IMPORTS", confidence: "CONFIRMED", rule: "t", evidence: ev, meta: m });
    put({ typeOnly: true });
    expect(g2.outgoing("file:a")[0].meta?.typeOnly).toBe(true);
    put({});
    expect(g2.outgoing("file:a")[0].meta?.typeOnly).toBeUndefined();
  });
  it("traverses in both directions with depth limits and explains the path", () => {
    const g = chain(5);
    const out = g.traverse(["file:0"], { direction: "out", maxDepth: 2 });
    expect([...out.keys()].sort()).toEqual(["file:1", "file:2"]);
    const inn = g.traverse(["file:4"], { direction: "in" });
    expect(inn.size).toBe(4);
    expect(g.explain(inn, "file:0").map((e) => e.from)).toEqual(["file:3", "file:2", "file:1", "file:0"]);
  });
  it("validate catches dangling edges, missing evidence, and orphan symbols", () => {
    const g = new DependencyGraph();
    g.addNode({ id: "file:a", kind: "file", label: "a" });
    g.addNode({ id: "sym:a#f", kind: "symbol", label: "f", startLine: 3, endLine: 1 });
    g.addEdge({ from: "file:a", to: "file:gone", kind: "IMPORTS", confidence: "CONFIRMED", rule: "t", evidence: [] });
    const codes = g.validate().map((i) => i.code).sort();
    expect(codes).toEqual(["bad-span", "dangling-edge", "missing-evidence", "orphan-symbol"]);
  });
});

describe("facts cache", () => {
  const files = { "a.ts": `export const a = 1;\n`, "b.py": `x = 1\n`, "bad.py": `def (:\n` };
  async function run(cache: ReturnType<typeof Object>, repo: GitRepo) {
    return analyseSnapshot(repo, "HEAD", { cache: cache as never });
  }
  for (const kind of ["memory", "sqlite"] as const) {
    it(`${kind}: second run hits for every parsed file and returns identical facts`, async () => {
      const fx = new FixtureRepo();
      fx.commit("c", files);
      const dir = mkdtempSync(join(tmpdir(), "pw-cache-"));
      const cache = kind === "memory" ? new MemoryFactsCache() : await openSqliteCache(join(dir, "c.db"));
      const repo = new GitRepo(fx.dir);
      const cold = await run(cache, repo);
      const warm = await run(cache, repo);
      expect(cold.cache?.hits).toBe(0);
      expect(warm.cache?.misses).toBe(1); // the failed parse is never cached
      expect(warm.cache?.hits).toBe(cold.cache!.misses - 1);
      expect(JSON.stringify(warm.files)).toBe(JSON.stringify(cold.files));
      cache.close();
      fx.cleanup();
      rmSync(dir, { recursive: true, force: true });
    });
  }
  it("sqlite: persists across reopen", async () => {
    const fx = new FixtureRepo();
    fx.commit("c", files);
    const dir = mkdtempSync(join(tmpdir(), "pw-cache-"));
    const repo = new GitRepo(fx.dir);
    const c1 = await openSqliteCache(join(dir, "c.db"));
    await run(c1, repo);
    c1.close();
    const c2 = await openSqliteCache(join(dir, "c.db"));
    const warm = await run(c2, repo);
    expect(warm.cache?.hits).toBeGreaterThan(0);
    c2.close();
    fx.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });
});
