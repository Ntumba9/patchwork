import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GitRepo } from "@patchwork/engine";
import { startServer } from "../src/server.js";
import { FixtureRepo } from "../../engine/test/fixture.js";

const fx = new FixtureRepo();
let server: Server;
let base = "";
let c1 = "";
let c2 = "";

beforeAll(async () => {
  c1 = fx.commit("base", { "src/a.ts": `export function f(x: number) { return x; }\n`, "src/u.ts": `import { f } from "./a";\nexport const g = () => f(1);\n`, "tests/u.test.ts": `import { it } from "vitest";\nimport { g } from "../src/u";\nit("g", () => { g(); });\n`, "bin.dat": Buffer.from([0, 1, 2]) });
  c2 = fx.commit("head", { "src/a.ts": `export function f(x: number, y: number) { return x + y; }\n` });
  const s = await startServer(new GitRepo(fx.dir), { port: 0 });
  server = s.server;
  base = `http://127.0.0.1:${s.port}`;
});
afterAll(() => {
  server.close();
  fx.cleanup();
});
const get = async (p: string) => {
  const r = await fetch(base + p);
  return { status: r.status, body: await r.json().catch(() => null) };
};

describe("developer interface API", () => {
  it("serves the page", async () => {
    const r = await fetch(base + "/");
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("PATCHWORK");
  });
  it("selects a deep-linked tab from the assessment result, not a timer, and signals readiness", async () => {
    const html = await (await fetch(base + "/")).text();
    expect(html).not.toMatch(/setTimeout\([^)]*3000/);
    expect(html).toContain("run(hp.get('tab'))");
    expect(html).toContain("dataset.state='ready'");
    expect(html).toContain("dataset.state='error'");
  });
  it("assesses a range and records it in history once", async () => {
    const a = await get(`/api/assess?base=${c1}&head=${c2}`);
    expect(a.status).toBe(200);
    expect(a.body.breaking.length).toBeGreaterThan(0);
    await get(`/api/assess?base=${c1}&head=${c2}`);
    const h = await get("/api/history");
    expect(h.body).toHaveLength(1);
    expect(h.body[0]).toMatchObject({ base: c1, head: c2 });
  });
  it("reports overview completeness and graph edges with evidence", async () => {
    const o = await get("/api/overview?rev=HEAD");
    expect(o.body.completeness.ratio).toBe(1);
    const g = await get("/api/graph?file=src/u.ts");
    expect(g.body.imports[0].to).toContain("src/a.ts");
    expect(g.body.imports[0].evidence[0]).toMatchObject({ path: "src/u.ts", line: 1 });
  });
  it("returns source for a tracked file and refuses everything else", async () => {
    const s = await get(`/api/source?rev=${c2}&path=src/a.ts`);
    expect(s.body.text).toContain("y: number");
    expect((await get(`/api/source?rev=${c2}&path=../../etc/passwd`)).status).toBe(404);
    expect((await get(`/api/source?rev=${c2}&path=bin.dat`)).status).toBe(415);
    expect((await get("/api/source?rev=--output=/tmp/x&path=src/a.ts")).status).toBe(400);
    expect((await get("/api/assess?base=nope")).status).toBe(400);
    expect((await get("/api/assess")).status).toBe(400);
  });
  it("accepts GET only", async () => {
    expect((await fetch(base + "/api/history", { method: "POST" })).status).toBe(405);
  });
});

describe("developer interface request deadline", () => {
  it("answers 503 with the reason when a request exceeds its deadline, and is not cached", async () => {
    const s = await startServer(new GitRepo(fx.dir), { port: 0, requestTimeoutMs: 1 });
    try {
      const r = await fetch(`http://127.0.0.1:${s.port}/api/assess?base=${c1}&head=${c2}`);
      expect(r.status).toBe(503);
      expect(((await r.json()) as { error: string }).error).toMatch(/deadline/);
      const h = await fetch(`http://127.0.0.1:${s.port}/api/history`);
      expect(await h.json()).toHaveLength(0);
    } finally {
      s.server.close();
    }
  });
});
