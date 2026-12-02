import { afterAll, describe, expect, it } from "vitest";
import { analyseDiff, compareSymbols } from "../src/diff.js";
import { GitRepo } from "../src/git.js";
import { extractTypeScript } from "../src/adapters/typescript.js";
import { FixtureRepo } from "./fixture.js";

const fx = new FixtureRepo();
afterAll(() => fx.cleanup());

const base = fx.commit("base", {
  "src/a.ts": "export function keep() { return 1; }\nexport function change(a: number) { return a; }\nexport function gone() {}\nexport function sig(a: number) { return a; }\n",
  "src/renamed.ts": "export const value = 1;\nexport function stays() { return 1; }\n",
  "src/fmt.ts": "export function f(){return 1}\n",
  "src/broken.ts": "export function a() {}\n",
  "py/m.py": "def a(x):\n    return x\n\ndef removed():\n    pass\n",
  "notes.md": "hello\n",
  "legacy.rb": "puts 1\n",
});
const head = fx.commit("head", {
  "src/a.ts": "export function keep() { return 1; }\nexport function change(a: number) { return a + 1; }\nexport function added() {}\nexport function sig(a: number, b: number) { return a; }\n",
  "src/renamed.ts": null,
  "src/moved/renamed.ts": "export const value = 1;\nexport function stays() { return 1; }\nexport function more() {}\n",
  "src/fmt.ts": "export function f() {\n  // comment only\n  return 1;\n}\n",
  "src/broken.ts": "export function a( {\n",
  "py/m.py": "def a(x, y):\n    return x\n\ndef new():\n    pass\n",
  "notes.md": "hello world\n",
  "legacy.rb": "puts 2\n",
});

describe("analyseDiff", () => {
  const repo = new GitRepo(fx.dir);

  it("reports changed files with statuses, hunks and language", async () => {
    const d = await analyseDiff(repo, base, head);
    const f = Object.fromEntries(d.files.map((x) => [x.path, x]));
    expect(d.base.commit).toBe(base);
    expect(d.head.commit).toBe(head);
    expect(f["src/moved/renamed.ts"]!.status).toBe("renamed");
    expect(f["src/moved/renamed.ts"]!.oldPath).toBe("src/renamed.ts");
    expect(f["src/moved/renamed.ts"]!.hunks).toEqual([{ oldStart: 2, oldCount: 0, newStart: 3, newCount: 1 }]);
    expect(f["notes.md"]!.symbolAnalysis).toBe("unavailable");
    expect(f["legacy.rb"]!.symbolAnalysisNote).toBe("language not supported");
  });

  it("finds symbol-level changes and ignores formatting-only edits", async () => {
    const d = await analyseDiff(repo, base, head);
    const f = Object.fromEntries(d.files.map((x) => [x.path, x]));
    expect(f["src/a.ts"]!.symbolChanges.map((c) => [c.qualifiedName, c.change])).toEqual([
      ["added", "added"],
      ["change", "modified"],
      ["gone", "deleted"],
      ["sig", "signature_changed"],
    ]);
    expect(f["src/fmt.ts"]!.symbolChanges).toEqual([]);
    expect(f["src/fmt.ts"]!.symbolAnalysis).toBe("done");
    expect(f["src/moved/renamed.ts"]!.symbolChanges.map((c) => [c.qualifiedName, c.change])).toEqual([["more", "added"]]);
    expect(f["py/m.py"]!.symbolChanges.map((c) => [c.qualifiedName, c.change])).toEqual([
      ["a", "signature_changed"],
      ["new", "added"],
      ["removed", "deleted"],
    ]);
  });

  it("marks partial analysis when head has syntax errors, instead of claiming certainty", async () => {
    const d = await analyseDiff(repo, base, head);
    const broken = d.files.find((x) => x.path === "src/broken.ts")!;
    expect(broken.symbolAnalysis).toBe("partial");
    expect(broken.symbolAnalysisNote).toMatch(/syntax errors/);
  });

  it("handles an added and a deleted file", async () => {
    const c1 = fx.commit("add file", { "src/new.ts": "export class K { m() {} }\n" });
    const c2 = fx.commit("delete file", { "src/new.ts": null });
    const add = await analyseDiff(repo, head, c1);
    expect(add.files[0]!.status).toBe("added");
    expect(add.files[0]!.symbolChanges.map((c) => [c.qualifiedName, c.change])).toEqual([["K", "added"], ["K.m", "added"]]);
    const del = await analyseDiff(repo, c1, c2);
    expect(del.files[0]!.status).toBe("deleted");
    expect(del.files[0]!.symbolChanges.every((c) => c.change === "deleted")).toBe(true);
  });

  it("returns an empty diff for identical revisions", async () => {
    const d = await analyseDiff(repo, head, head);
    expect(d.files).toEqual([]);
  });

  it("rejects unsafe revisions", async () => {
    await expect(analyseDiff(repo, "--output=/tmp/pwned", head)).rejects.toThrow(/invalid revision/);
  });
});

describe("compareSymbols", () => {
  const s = (src: string) => extractTypeScript("a.ts", src).symbols;
  it("flags a change of export status", () => {
    const ch = compareSymbols(s("function f() {}"), s("export function f() {}"));
    expect(ch[0]).toMatchObject({ qualifiedName: "f", change: "modified", exportedBefore: false, exportedAfter: true });
  });
  it("distinguishes repeated names by occurrence", () => {
    const ch = compareSymbols(s("function f(){}\nfunction g(){}"), s("function f(){}\nfunction g(){ return 1 }"));
    expect(ch.map((c) => c.qualifiedName)).toEqual(["g"]);
  });
});
