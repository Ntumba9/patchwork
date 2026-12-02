import { afterAll, describe, expect, it } from "vitest";
import { analyseSnapshot } from "../src/analyze.js";
import { GitRepo } from "../src/git.js";
import { FixtureRepo } from "./fixture.js";

const fx = new FixtureRepo();
afterAll(() => fx.cleanup());

describe("analyseSnapshot", () => {
  fx.write("src/ok.ts", "export function ok() { return 1; }\n");
  fx.write("src/broken.ts", "export function good() {}\nexport function bad( {\n");
  fx.write("src/ok.py", "def ok(): pass\n");
  fx.write("src/bad.py", "def (:\n");
  fx.write("src/big.ts", "export const x = 1;\n" + "// pad\n".repeat(200_000));
  fx.write("src/blob.js", Buffer.from([0x63, 0x00, 0x01, 0x02]));
  fx.write("src/ok.test.ts", "import { ok } from './ok';\n");
  fx.write("node_modules/dep/index.js", "module.exports = 1;\n");
  fx.write("README.md", "# hi\n");
  fx.write("data.rb", "puts 1\n");
  fx.symlink("ok.ts", "src/link.ts");
  const commit = fx.commit("snapshot");
  const repo = new GitRepo(fx.dir);

  it("isolates failures and records every file", async () => {
    const snap = await analyseSnapshot(repo, "HEAD");
    expect(snap.commit).toBe(commit);
    const st = Object.fromEntries(snap.files.map((f) => [f.path, f.status + (f.skipReason ? `:${f.skipReason}` : "")]));
    expect(st["src/ok.ts"]).toBe("parsed");
    expect(st["src/broken.ts"]).toBe("partial");
    expect(st["src/ok.py"]).toBe("parsed");
    expect(st["src/bad.py"]).toBe("failed");
    expect(st["src/big.ts"]).toBe("skipped:too-large");
    expect(st["src/blob.js"]).toBe("skipped:binary");
    expect(st["src/link.ts"]).toBe("skipped:symlink");
    expect(st["node_modules/dep/index.js"]).toBe("skipped:excluded-kind");
    expect(st["data.rb"]).toBe("skipped:not-analysable");
    expect(st["src/ok.test.ts"]).toBe("parsed");
    expect(snap.files.find((f) => f.path === "src/broken.ts")!.facts!.symbols.map((s) => s.name)).toContain("good");
  });

  it("tracks completeness without hiding skipped or failed files", async () => {
    const { completeness: c } = await analyseSnapshot(repo, "HEAD", { maxFileBytes: 1_000_000 });
    // eligible: ok.ts broken.ts ok.py bad.py big.ts blob.js ok.test.ts
    expect(c.eligible).toBe(7);
    expect(c.parsed).toBe(3);
    expect(c.partial).toBe(1);
    expect(c.failed).toBe(1);
    expect(c.skipped["too-large"]).toBe(1);
    expect(c.skipped["binary"]).toBe(1);
    expect(c.skipped["symlink"]).toBe(1);
    expect(c.ratio).toBeCloseTo(4 / 7);
    expect(c.cleanRatio).toBeCloseTo(3 / 7);
  });

  it("is deterministic for the same commit", async () => {
    const a = await analyseSnapshot(repo, "HEAD");
    const b = await analyseSnapshot(repo, "HEAD");
    expect(JSON.stringify({ ...a, durationMs: 0 })).toBe(JSON.stringify({ ...b, durationMs: 0 }));
  });

  it("reports completeness 1 for a repository with nothing to analyse", async () => {
    const empty = new FixtureRepo();
    empty.commit("docs only", { "a.md": "x" });
    const snap = await analyseSnapshot(new GitRepo(empty.dir), "HEAD");
    expect(snap.completeness.ratio).toBe(1);
    empty.cleanup();
  });

  it("refuses a repository above the maxFiles limit", async () => {
    fx.commit("c1", {});
    const repo = new GitRepo(fx.dir);
    await expect(analyseSnapshot(repo, "HEAD", { maxFiles: 2 })).rejects.toThrow(/above the 2 limit/);
    await expect(analyseSnapshot(repo, "HEAD")).resolves.toBeTruthy(); // default limit is far above this fixture
  });
});
