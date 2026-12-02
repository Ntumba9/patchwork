import { afterAll, describe, expect, it } from "vitest";
import { GitError, GitRepo, parseHunks } from "../src/git.js";
import { FixtureRepo } from "./fixture.js";

const fx = new FixtureRepo();
afterAll(() => fx.cleanup());

describe("GitRepo", () => {
  fx.write("a.txt", "one\n");
  fx.write("dir/with space/é ü.ts", "export const x = 1;\n");
  fx.symlink("a.txt", "link");
  const first = fx.commit("first");
  fx.git("update-index", "--add", "--cacheinfo", `160000,${first},sub`);
  fx.git("commit", "-q", "-m", "submodule entry");
  const repo = new GitRepo(fx.dir);

  it("resolves revisions and rejects option-like or unsafe ones", async () => {
    expect(await repo.resolveCommit("HEAD")).toMatch(/^[0-9a-f]{40}$/);
    expect(await repo.resolveCommit("HEAD~1")).toBe(first);
    for (const bad of ["--output=/tmp/x", "-h", "HEAD:a.txt", "a..b", "", "main@{1}", "x y", "HEAD\n"]) {
      await expect(repo.resolveCommit(bad)).rejects.toBeInstanceOf(GitError);
    }
    await expect(repo.resolveCommit("does-not-exist")).rejects.toThrow(/not found/);
  });

  it("lists the tree without checkout, including odd paths, symlinks and submodules", async () => {
    const tree = await repo.listTree(await repo.resolveCommit("HEAD"));
    const byPath = Object.fromEntries(tree.map((e) => [e.path, e]));
    expect(byPath["dir/with space/é ü.ts"]).toBeDefined();
    expect(byPath["link"]!.mode).toBe("120000");
    expect(byPath["sub"]!.type).toBe("commit");
    expect(byPath["sub"]!.size).toBeNull();
    expect(byPath["a.txt"]!.size).toBe(4);
  });

  it("reads blobs by id", async () => {
    const tree = await repo.listTree(await repo.resolveCommit("HEAD"));
    const a = tree.find((e) => e.path === "a.txt")!;
    const blobs = await repo.readBlobs([a.sha, a.sha, "0".repeat(40)]);
    expect(blobs.get(a.sha)!.toString()).toBe("one\n");
    expect(blobs.has("0".repeat(40))).toBe(false);
  });

  it("refuses non-object-id arguments where a sha is required", async () => {
    await expect(repo.listTree("HEAD")).rejects.toThrow(/object id/);
    await expect(repo.readBlobs(["--help"])).rejects.toThrow(/object id/);
  });

  it("fails clearly on a non-repository", async () => {
    await expect(new GitRepo("/tmp").resolveCommit("HEAD")).rejects.toBeInstanceOf(GitError);
  });
});

describe("parseHunks", () => {
  it("parses counts with and without explicit numbers", () => {
    const patch = "diff --git a/f b/f\n@@ -3 +3 @@ x\n-a\n+b\n@@ -10,0 +11,2 @@\n+c\n+d\n@@ -20,2 +22,0 @@\n";
    expect(parseHunks(patch)).toEqual([
      { oldStart: 3, oldCount: 1, newStart: 3, newCount: 1 },
      { oldStart: 10, oldCount: 0, newStart: 11, newCount: 2 },
      { oldStart: 20, oldCount: 2, newStart: 22, newCount: 0 },
    ]);
  });
});
