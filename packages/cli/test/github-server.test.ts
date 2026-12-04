import { afterAll, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { startWebhookServer, type WebhookServer } from "../src/github-server.js";

const SECRET = "webhook-secret-for-tests";
const servers: WebhookServer[] = [];
afterAll(async () => {
  for (const s of servers) await new Promise((r) => s.server.close(r));
});

const SHA = (c: string) => c.repeat(40);
function payload(over: Record<string, unknown> = {}) {
  return {
    action: "opened",
    number: 5,
    repository: { full_name: "octo/demo" },
    pull_request: {
      title: "change",
      base: { sha: SHA("a"), ref: "main", repo: { full_name: "octo/demo" } },
      head: { sha: SHA("b"), ref: "feature", repo: { full_name: "octo/demo", clone_url: "https://github.com/octo/demo.git" } },
      draft: false,
    },
    ...over,
  };
}

function signedPost(port: number, body: string, headers: Record<string, string> = {}) {
  return fetch(`http://127.0.0.1:${port}/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "pull_request",
      "x-github-delivery": "d1",
      "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`,
      ...headers,
    },
    body,
  });
}

async function up(analyze: (change: unknown) => Promise<void>) {
  // the client is never used when analyze is injected; a placeholder keeps the types honest
  const w = await startWebhookServer({ webhookSecret: SECRET, repoDir: "/nonexistent", client: {} as never, port: 0, analyze: analyze as never });
  servers.push(w);
  return w;
}

describe("GitHub webhook endpoint", () => {
  it("accepts a signed pull_request event and analyses it", async () => {
    const seen: unknown[] = [];
    const w = await up(async (c) => void seen.push(c));
    const res = await signedPost(w.port, JSON.stringify(payload()));
    expect(res.status).toBe(202);
    await w.drain();
    expect(seen).toHaveLength(1);
    expect((seen[0] as { baseSha: string }).baseSha).toBe(SHA("a"));
  });

  it("dedupes the same delivery and the same range", async () => {
    const seen: unknown[] = [];
    const w = await up(async (c) => void seen.push(c));
    const body = JSON.stringify(payload());
    await signedPost(w.port, body);
    await w.drain();
    await signedPost(w.port, body); // exact retry: same delivery id
    await signedPost(w.port, body, { "x-github-delivery": "d2" }); // new delivery, same range
    await w.drain();
    expect(seen).toHaveLength(1);
  });

  it("rejects a bad signature with 401 and analyses nothing", async () => {
    const seen: unknown[] = [];
    const w = await up(async (c) => void seen.push(c));
    const res = await signedPost(w.port, JSON.stringify(payload()), { "x-hub-signature-256": "sha256=deadbeef" });
    expect(res.status).toBe(401);
    expect(seen).toHaveLength(0);
  });

  it("rejects malformed JSON and invalid payloads with 400", async () => {
    const w = await up(async () => {});
    expect((await signedPost(w.port, "not json")).status).toBe(400);
    expect((await signedPost(w.port, JSON.stringify({ action: "opened" }))).status).toBe(400);
  });

  it("ignores events and actions that change nothing", async () => {
    const seen: unknown[] = [];
    const w = await up(async (c) => void seen.push(c));
    expect((await signedPost(w.port, JSON.stringify(payload()), { "x-github-event": "push" })).status).toBe(202);
    expect((await signedPost(w.port, JSON.stringify(payload({ action: "closed" })), { "x-github-delivery": "d3" })).status).toBe(202);
    await w.drain();
    expect(seen).toHaveLength(0);
    // a real analysis, then the same range again under a new delivery id: deduped
    expect((await signedPost(w.port, JSON.stringify(payload()), { "x-github-delivery": "d4" })).status).toBe(202);
    await w.drain();
    expect(seen).toHaveLength(1);
    expect((await signedPost(w.port, JSON.stringify(payload()), { "x-github-delivery": "d5" })).status).toBe(202);
    await w.drain();
    expect(seen).toHaveLength(1);
  });

  it("analyses a redelivered event again after the first analysis failed", async () => {
    let calls = 0;
    const w = await startWebhookServer({
      webhookSecret: SECRET,
      repoDir: "/nonexistent",
      client: {} as never,
      port: 0,
      analyze: async () => {
        calls++;
        if (calls === 1) throw new Error("github 502");
      },
    });
    servers.push(w);
    const body = JSON.stringify(payload());
    expect((await signedPost(w.port, body, { "x-github-delivery": "d-1" })).status).toBe(202);
    await w.drain();
    expect((await signedPost(w.port, body, { "x-github-delivery": "d-1" })).status).toBe(202);
    await w.drain();
    expect(calls).toBe(2);
    // after a success the same delivery is a duplicate again
    await signedPost(w.port, body, { "x-github-delivery": "d-1" });
    await w.drain();
    expect(calls).toBe(2);
  });

  it("answers a failing analysis with a logged error, not a crashed server", async () => {
    let calls = 0;
    const logs: string[] = [];
    const w = await startWebhookServer({
      webhookSecret: SECRET,
      repoDir: "/nonexistent",
      client: {} as never,
      port: 0,
      log: (l) => logs.push(l),
      analyze: async () => {
        calls++;
        throw new Error("git fetch failed");
      },
    });
    servers.push(w);
    expect((await signedPost(w.port, JSON.stringify(payload()))).status).toBe(202);
    await w.drain();
    expect(calls).toBe(1);
    expect(logs.join("\n")).toMatch(/analysis failed: git fetch failed/);
    // the server still answers after the failure
    expect((await fetch(`http://127.0.0.1:${w.port}/healthz`)).status).toBe(200);
  });

  it("requires a webhook secret", async () => {
    await expect(startWebhookServer({ webhookSecret: "", repoDir: "/x", client: {} as never })).rejects.toThrow(/webhookSecret/);
  });
});
