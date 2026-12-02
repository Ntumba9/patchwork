import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { COMMENT_MARKER } from "@patchwork/engine";
import { FixtureRepo } from "../../engine/test/fixture.js";
import { analyzeChange, type WebhookServerConfig } from "../src/github-server.js";

const fxs: FixtureRepo[] = [];
afterAll(() => fxs.forEach((f) => f.cleanup()));

describe("pull request analysis pipeline, locally simulated", () => {
  it("fetches both ends, assesses, updates one comment and posts one check run", async () => {
    // an "origin" repository with a base and a head commit
    const origin = new FixtureRepo();
    fxs.push(origin);
    const base = origin.commit("base", { "src/a.ts": `export function a(x: number) { return x + 1; }\n` });
    const head = origin.commit("head", { "src/a.ts": `export function a(x: number) { return x + 2; }\n` });
    // the server's local clone, which knows neither commit yet
    const clone = new FixtureRepo();
    fxs.push(clone);

    const calls: { method: string; arg: unknown }[] = [];
    const client = {
      installationToken: async () => "tok-not-used-locally",
      upsertComment: async (_o: string, _r: string, _n: number, body: string) => (calls.push({ method: "upsert", arg: body }), { action: "created" as const, id: 1 }),
      createCheckRun: async (input: unknown) => (calls.push({ method: "check", arg: input }), { id: 2 }),
    };
    const config: WebhookServerConfig = {
      webhookSecret: "unused-here",
      repoDir: clone.dir,
      client: client as never,
      remoteForChange: () => ({ baseRemote: origin.dir, headRemote: origin.dir }),
    };
    const change = {
      repo: "octo/demo",
      number: 5,
      title: "t",
      action: "opened",
      baseSha: base,
      headSha: head,
      baseRef: "main",
      headRef: "feature",
      fromFork: false,
      headCloneUrl: null,
      draft: false,
    };
    await analyzeChange(config, change);

    // both commits are now present in the local clone
    expect(execFileSync("git", ["-C", clone.dir, "cat-file", "-t", base], { encoding: "utf8" }).trim()).toBe("commit");
    expect(execFileSync("git", ["-C", clone.dir, "cat-file", "-t", head], { encoding: "utf8" }).trim()).toBe("commit");

    const upsert = calls.find((c) => c.method === "upsert")!;
    expect(String(upsert.arg)).toContain(COMMENT_MARKER);
    expect(String(upsert.arg)).toContain("PATCHWORK change assessment");
    const check = calls.find((c) => c.method === "check")!;
    expect(check.arg).toMatchObject({ headSha: head, name: "patchwork/assessment" });
  });
});
