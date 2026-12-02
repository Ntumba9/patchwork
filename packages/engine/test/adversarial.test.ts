import { afterAll, describe, expect, it } from "vitest";
import { assess } from "../src/assess.js";
import { analyseSnapshot } from "../src/analyze.js";
import { GitRepo } from "../src/git.js";
import { FixtureRepo } from "./fixture.js";

const fxs: FixtureRepo[] = [];
afterAll(() => fxs.forEach((f) => f.cleanup()));
function repo(files: Record<string, string | Buffer>, next: Record<string, string | Buffer | null>) {
  const fx = new FixtureRepo();
  fxs.push(fx);
  const base = fx.commit("base", files);
  const head = fx.commit("head", next);
  return { fx, git: new GitRepo(fx.dir), base, head };
}

describe("malformed source", () => {
  it("analyses a repository containing syntax errors in both languages without throwing", async () => {
    const r = repo({ "a.ts": `export function ok() { return 1; }\n`, "b.ts": `export function broken( {{{ \n`, "c.py": `def ok():\n    return 1\n`, "d.py": `def broken(:\n  ???\n` }, { "a.ts": `export function ok() { return 2; }\n` });
    const a = await assess(r.git, r.base, r.head);
    expect(a.impact.seeds.length).toBeGreaterThan(0);
    const snap = await analyseSnapshot(r.git, r.head);
    expect(snap.completeness.failed + snap.completeness.partial).toBeGreaterThan(0);
    expect(snap.completeness.ratio).toBeLessThan(1);
  });
  it("treats a binary file with a source extension as unparseable, not as source", async () => {
    const r = repo({ "x.ts": Buffer.from([0, 255, 254, 0, 1, 2, 3]), "ok.ts": `export const a = 1;\n` }, { "ok.ts": `export const a = 2;\n` });
    await expect(assess(r.git, r.base, r.head)).resolves.toBeDefined();
  });
  it("survives pathologically deep nesting in TypeScript and Python", async () => {
    const deepTs = `export const x = ${"(".repeat(3000)}1${")".repeat(3000)};\n`;
    const deepPy = `x = ${"[".repeat(500)}1${"]".repeat(500)}\n`;
    const r = repo({ "deep.ts": deepTs, "deep.py": deepPy, "ok.ts": `export const a = 1;\n` }, { "ok.ts": `export const a = 2;\n` });
    await expect(assess(r.git, r.base, r.head)).resolves.toBeDefined();
  });
  it("skips files over the size limit and says so", async () => {
    const big = `export const big = [${Array.from({ length: 60000 }, (_, i) => i).join(",")}];\n`;
    const r = repo({ "big.ts": big, "ok.ts": `export const a = 1;\n` }, { "ok.ts": `export const a = 2;\n` });
    const snap = await analyseSnapshot(r.git, r.head, { maxFileBytes: 100_000 });
    expect(Object.values(snap.completeness.skipped).reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
  });
});

describe("unusual repository structure", () => {
  it("terminates on circular imports and still reports dependants", async () => {
    const r = repo({ "a.ts": `import { b } from "./b";\nexport function a() { return b(); }\n`, "b.ts": `import { a } from "./a";\nexport function b() { return a; }\n` }, { "a.ts": `import { b } from "./b";\nexport function a() { return b() + 1; }\n` });
    const a = await assess(r.git, r.base, r.head, { maxDepth: 50 });
    expect(a.impact.impacts.some((i) => i.path === "b.ts")).toBe(true);
  });
  it("reports unresolved imports instead of dropping them", async () => {
    const r = repo({ "a.ts": `import { x } from "./missing";\nimport(\`./dyn/\${name}\`);\nexport const a = x;\n` }, { "a.ts": `import { x } from "./missing";\nexport const a = x + 1;\n` });
    const a = await assess(r.git, r.base, r.head);
    expect(a.impact.seeds.length).toBeGreaterThan(0);
  });
  it("handles odd file names", async () => {
    const r = repo({ "sp ace/ü ñ.ts": `export const a = 1;\n`, "-dash.ts": `export const b = 1;\n` }, { "sp ace/ü ñ.ts": `export const a = 2;\n`, "-dash.ts": `export const b = 2;\n` });
    const a = await assess(r.git, r.base, r.head);
    expect(a.impact.seeds.map((s) => s.path).sort()).toEqual(["-dash.ts", "sp ace/ü ñ.ts"]);
  });
  it("handles base equal to head and an empty change", async () => {
    const r = repo({ "a.ts": `export const a = 1;\n` }, {});
    const a = await assess(r.git, r.base, r.head);
    expect(a.impact.seeds).toEqual([]);
    expect(a.breaking).toEqual([]);
    const same = await assess(r.git, r.head, r.head);
    expect(same.impact.seeds).toEqual([]);
  });
  it("handles a directory replaced by a file of the same name", async () => {
    const fx = new FixtureRepo();
    fxs.push(fx);
    const base = fx.commit("base", { "a/b.ts": `export const b = 1;\n`, "c.ts": `export const c = 1;\n` });
    fx.git("rm", "-rq", "a");
    const head = fx.commit("head", { a: `export const a = 1;\n` });
    await expect(assess(new GitRepo(fx.dir), base, head)).resolves.toBeDefined();
  });
});

describe("hostile input to git", () => {
  const r = repo({ "a.ts": `export const a = 1;\n` }, { "a.ts": `export const a = 2;\n` });
  for (const rev of ["--upload-pack=touch /tmp/pw-pwned", "-h", "HEAD..HEAD~1", "HEAD@{1}", "", "a b", "$(touch /tmp/pw-pwned)", "HEAD;touch /tmp/pw-pwned"]) {
    it(`rejects revision ${JSON.stringify(rev)}`, async () => {
      await expect(r.git.resolveCommit(rev)).rejects.toThrow();
    });
  }
  it("did not execute anything", async () => {
    const { existsSync } = await import("node:fs");
    expect(existsSync("/tmp/pw-pwned")).toBe(false);
  });
  it("does not run hooks, fsmonitor or external diff configured inside the repository", async () => {
    const fx = new FixtureRepo();
    fxs.push(fx);
    const { writeFileSync, mkdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    const marker = join(fx.dir, "..", `pw-hook-${Date.now()}`);
    fx.commit("base", { "a.ts": `export const a = 1;\n` });
    fx.git("config", "core.fsmonitor", `touch ${marker}`);
    fx.git("config", "diff.external", `touch ${marker}`);
    fx.git("config", "core.pager", `touch ${marker}`);
    mkdirSync(join(fx.dir, ".git/hooks"), { recursive: true });
    writeFileSync(join(fx.dir, ".git/hooks/post-checkout"), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    const head = fx.commit("head", { "a.ts": `export const a = 2;\n` });
    const base = fx.git("rev-parse", "HEAD~1");
    // the commits above run git with the fixture's own environment; only the engine's calls matter
    const { rmSync, existsSync } = await import("node:fs");
    rmSync(marker, { force: true });
    await assess(new GitRepo(fx.dir), base, head);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("analysed code is never executed", () => {
  it("does not run Python or TypeScript side effects while parsing", async () => {
    const { existsSync, rmSync } = await import("node:fs");
    const marker = `/tmp/pw-exec-${process.pid}-${Date.now()}`;
    rmSync(marker, { force: true });
    const py = `import os\nos.system("touch ${marker}")\nopen("${marker}", "w").write("x")\n\ndef f():\n    return 1\n`;
    const ts = `import { writeFileSync } from "node:fs";\nwriteFileSync("${marker}", "x");\nexport const f = () => 1;\n`;
    const r = repo({ "p.py": py, "t.ts": ts }, { "p.py": py + "\n# edit\n", "t.ts": ts.replace("1;", "2;") });
    await assess(r.git, r.base, r.head);
    expect(existsSync(marker)).toBe(false);
  });
});
