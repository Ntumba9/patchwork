import { afterAll, describe, expect, it } from "vitest";
import { analyseSnapshot } from "../src/analyze.js";
import { helperCommand } from "../src/adapters/python.js";
import { GitRepo } from "../src/git.js";
import { limitSignal } from "../src/limits.js";
import { CancelledError, throwIfAborted } from "../src/types.js";
import { parseFiles } from "../src/parse.js";
import { FixtureRepo } from "./fixture.js";
import { execFileSync } from "node:child_process";

const fxs: FixtureRepo[] = [];
afterAll(() => fxs.forEach((f) => f.cleanup()));

describe("resource limits", () => {
  it("refuses a snapshot above maxTotalBytes before reading it", async () => {
    const fx = new FixtureRepo();
    fxs.push(fx);
    fx.commit("base", { "a.ts": "export const a = 1;\n".repeat(50), "b.ts": "export const b = 1;\n".repeat(50) });
    await expect(analyseSnapshot(new GitRepo(fx.dir), "HEAD", { maxTotalBytes: 500 })).rejects.toThrow(/above the 500 byte limit/);
    await expect(analyseSnapshot(new GitRepo(fx.dir), "HEAD", { maxTotalBytes: 100000 })).resolves.toBeDefined();
  });

  it("aborts with a clear reason when the deadline passes", async () => {
    const l = limitSignal({ timeoutMs: 20 });
    await new Promise((r) => setTimeout(r, 60));
    l.dispose();
    expect(() => throwIfAborted(l.signal)).toThrow(CancelledError);
    expect(() => throwIfAborted(l.signal)).toThrow(/20 ms deadline/);
  });

  it("aborts when the memory budget is exceeded, using an injected reading", async () => {
    let used = 10 * 1048576;
    const l = limitSignal({ maxRssBytes: 100 * 1048576, intervalMs: 5, rss: () => used });
    await new Promise((r) => setTimeout(r, 30));
    expect(l.signal.aborted).toBe(false);
    used = 500 * 1048576;
    await new Promise((r) => setTimeout(r, 40));
    l.dispose();
    expect(() => throwIfAborted(l.signal)).toThrow(/500 MB exceeded the 100 MB budget/);
  });

  it("does not abort when within limits and disposes its timers", async () => {
    const l = limitSignal({ timeoutMs: 1000, maxRssBytes: 1e12, intervalMs: 5 });
    l.dispose();
    await new Promise((r) => setTimeout(r, 20));
    expect(l.signal.aborted).toBe(false);
  });

  it("follows a parent signal", () => {
    const p = new AbortController();
    const l = limitSignal({ parent: p.signal });
    p.abort();
    l.dispose();
    expect(l.signal.aborted).toBe(true);
  });
});

describe("python helper sandbox", () => {
  it("is off by default and wraps in bubblewrap when requested", () => {
    expect(helperCommand({}).cmd).toBe("python3");
    const c = helperCommand({ PATCHWORK_PY_SANDBOX: "bwrap" });
    expect(c.cmd).toBe("bwrap");
    expect(c.args).toContain("--unshare-all");
    expect(c.args).toContain("python3");
  });

  const hasBwrap = (() => {
    try {
      execFileSync("bwrap", ["--ro-bind", "/", "/", "--unshare-all", "true"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();

  it.skipIf(!hasBwrap)("still parses Python when sandboxed", async () => {
    process.env["PATCHWORK_PY_SANDBOX"] = "bwrap";
    try {
      const r = await parseFiles([{ key: "m.py", path: "m.py", language: "python", text: "def f():\n    return 1\n" }]);
      expect(r.get("m.py")?.status).not.toBe("failed");
      expect(r.get("m.py")?.symbols.map((s) => s.name)).toContain("f");
    } finally {
      delete process.env["PATCHWORK_PY_SANDBOX"];
    }
  });
});
