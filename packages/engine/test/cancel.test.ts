import { afterAll, describe, expect, it } from "vitest";
import { analyseSnapshot } from "../src/analyze.js";
import { buildGraph } from "../src/build-graph.js";
import { GitRepo } from "../src/git.js";
import { analyseImpact } from "../src/impact.js";
import { selectTests } from "../src/select.js";
import { CancelledError, throwIfAborted, withAbort } from "../src/types.js";
import { FixtureRepo } from "./fixture.js";

const fxs: FixtureRepo[] = [];
afterAll(() => fxs.forEach((f) => f.cleanup()));

const FILES = {
  "src/a.ts": `export function a(x: number) { return x + 1; }\n`,
  "src/b.ts": `import { a } from "./a";\nexport function b(x: number) { return a(x) * 2; }\n`,
};

async function repo() {
  const fx = new FixtureRepo();
  fxs.push(fx);
  const base = fx.commit("base", FILES);
  const head = fx.commit("head", { "src/a.ts": `export function a(x: number) { return x + 2; }\n` });
  return { r: new GitRepo(fx.dir), base, head };
}

describe("cooperative cancellation", () => {
  it("throwIfAborted throws only when aborted", () => {
    expect(() => throwIfAborted(undefined)).not.toThrow();
    expect(() => throwIfAborted(new AbortController().signal)).not.toThrow();
    const c = new AbortController();
    c.abort();
    expect(() => throwIfAborted(c.signal)).toThrow(CancelledError);
  });

  it("withAbort resolves normally and rejects on abort", async () => {
    await expect(withAbort(Promise.resolve(1))).resolves.toBe(1);
    const c = new AbortController();
    const p = withAbort(new Promise(() => undefined), c.signal);
    c.abort();
    await expect(p).rejects.toBeInstanceOf(CancelledError);
  });

  it("analyseSnapshot rejects a pre-aborted run", async () => {
    const { r } = await repo();
    const c = new AbortController();
    c.abort();
    await expect(analyseSnapshot(r, "HEAD", { signal: c.signal })).rejects.toBeInstanceOf(CancelledError);
  });

  it("buildGraph rejects a pre-aborted build", async () => {
    const { r } = await repo();
    const snap = await analyseSnapshot(r, "HEAD");
    const c = new AbortController();
    c.abort();
    await expect(buildGraph(r, snap, { signal: c.signal })).rejects.toBeInstanceOf(CancelledError);
  });

  it("analyseImpact and selectTests reject a pre-aborted run", async () => {
    const { r, base, head } = await repo();
    const c = new AbortController();
    c.abort();
    await expect(analyseImpact(r, base, head, { signal: c.signal })).rejects.toBeInstanceOf(CancelledError);
    await expect(selectTests(r, base, head, { signal: c.signal })).rejects.toBeInstanceOf(CancelledError);
  });

  it("a run aborted in flight stops at the next stage instead of completing", async () => {
    const { r, base, head } = await repo();
    const c = new AbortController();
    const p = analyseImpact(r, base, head, { signal: c.signal });
    c.abort(); // the next stage boundary sees this
    await expect(p).rejects.toBeInstanceOf(CancelledError);
  });
});
