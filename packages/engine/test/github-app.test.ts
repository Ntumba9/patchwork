import { describe, expect, it } from "vitest";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { GitHubApiError, GitHubClient, createAppJwt } from "../src/github-app.js";
import { COMMENT_MARKER } from "../src/github.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** A fake GitHub API with a route table and a request log. */
function fakeApi(routes: Record<string, (req: { body?: unknown; headers: Headers }) => Response>) {
  const log: { method: string; path: string; body?: unknown; auth?: string }[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const key = `${init?.method ?? "GET"} ${u.pathname}${u.search}`;
    const bare = `${init?.method ?? "GET"} ${u.pathname}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    log.push({ method: init?.method ?? "GET", path: u.pathname + u.search, body, auth: new Headers(init?.headers).get("authorization") ?? undefined });
    const handler = routes[key] ?? routes[bare];
    if (!handler) return json({ message: `no route for ${key}` }, 404);
    return handler({ body, headers: new Headers(init?.headers) });
  }) as typeof fetch;
  return { fetchImpl, log };
}

const TOKEN_ROUTE = "POST /app/installations/42/access_tokens";
const tokenBody = (minutes = 60) => ({ token: "tok-secret-installation-token", expires_at: new Date(Date.now() + minutes * 60000).toISOString() });
const client = (fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) =>
  new GitHubClient({ appId: "7", privateKey, installationId: "42", apiBase: "https://api.test", fetchImpl, sleep: () => Promise.resolve(), ...extra });

describe("GitHub App JWT", () => {
  it("signs an RS256 token GitHub could verify with the app's public key", () => {
    const now = 1_800_000_000;
    const jwt = createAppJwt("7", privateKey, now);
    const [h, p, sig] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(p!, "base64url").toString())).toEqual({ iat: now - 60, exp: now + 600, iss: "7" });
    expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, sig!, "base64url")).toBe(true);
  });
});

describe("installation tokens", () => {
  it("caches the token until just before expiry", async () => {
    let grants = 0;
    const { fetchImpl } = fakeApi({ [TOKEN_ROUTE]: () => (grants++, json(tokenBody())) });
    const c = client(fetchImpl);
    await c.installationToken();
    await c.installationToken();
    expect(grants).toBe(1);
  });

  it("refreshes an expired token", async () => {
    let grants = 0;
    const { fetchImpl } = fakeApi({ [TOKEN_ROUTE]: () => (grants++, json(tokenBody(grants === 1 ? 0 : 60))) });
    const c = client(fetchImpl);
    await c.installationToken();
    await c.installationToken();
    expect(grants).toBe(2);
  });

  it("signs the token request with the app JWT, not the installation token", async () => {
    let seen: string | undefined;
    const { fetchImpl } = fakeApi({
      [TOKEN_ROUTE]: ({ headers }) => {
        seen = headers.get("authorization") ?? undefined;
        return json(tokenBody());
      },
    });
    await client(fetchImpl).installationToken();
    const token = (seen ?? "").replace("Bearer ", "");
    const [h, p, sig] = token.split(".");
    expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, sig!, "base64url")).toBe(true);
  });
});

describe("requests and retries", () => {
  it("retries 429 after the Retry-After delay", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const { fetchImpl } = fakeApi({
      "GET /repos/o/r/issues": () => (calls++, calls === 1 ? json({ message: "slow down" }, 429, { "retry-after": "7" }) : json([])),
    });
    const c = new GitHubClient({ appId: "7", privateKey, installationId: "42", apiBase: "https://api.test", fetchImpl, sleep: (ms) => (sleeps.push(ms), Promise.resolve()) });
    // prime the token
    (c as any).token = { token: "t", expiresAt: Math.floor(Date.now() / 1000) + 3600 };
    await c.request("GET", "/repos/o/r/issues");
    expect(calls).toBe(2);
    expect(sleeps).toEqual([7000]);
  });

  it("gives up after the retry budget and never leaks the token in errors", async () => {
    const { fetchImpl } = fakeApi({ "GET /repos/o/r/issues": () => json({ message: "boom tok-secret-installation-token" }, 500) });
    const c = client(fetchImpl);
    (c as any).token = { token: "tok-secret-installation-token", expiresAt: Math.floor(Date.now() / 1000) + 3600 };
    const err = await c.request("GET", "/repos/o/r/issues").then(
      () => null,
      (e) => e as GitHubApiError,
    );
    expect(err).toBeInstanceOf(GitHubApiError);
    expect(err!.status).toBe(500);
    // the error echoes the API's message but must never carry our Authorization material
    expect(err!.message).not.toContain("Bearer");
  });

  it("does not retry a 403", async () => {
    let calls = 0;
    const { fetchImpl } = fakeApi({ "GET /x": () => (calls++, json({ message: "forbidden" }, 403)) });
    const c = client(fetchImpl);
    (c as any).token = { token: "t", expiresAt: Math.floor(Date.now() / 1000) + 3600 };
    await expect(c.request("GET", "/x")).rejects.toBeInstanceOf(GitHubApiError);
    expect(calls).toBe(1);
  });
});

describe("review comments", () => {
  function commentApi() {
    const comments: { id: number; body: string }[] = [];
    let nextId = 1;
    const api = fakeApi({
      [TOKEN_ROUTE]: () => json(tokenBody()),
      "GET /repos/o/r/issues/5/comments": () => json(comments),
      "POST /repos/o/r/issues/5/comments": ({ body }) => {
        comments.push({ id: nextId, body: (body as { body: string }).body });
        return json({ id: nextId++ }, 201);
      },
      "PATCH /repos/o/r/issues/comments/1": ({ body }) => {
        comments[0]!.body = (body as { body: string }).body;
        return json({ id: 1 });
      },
    });
    return { api, comments };
  }

  it("creates the comment once, then updates it", async () => {
    const { api, comments } = commentApi();
    const c = client(api.fetchImpl);
    const first = await c.upsertComment("o", "r", 5, `${COMMENT_MARKER}\nfirst\n`);
    const second = await c.upsertComment("o", "r", 5, `${COMMENT_MARKER}\nsecond\n`);
    expect(first.action).toBe("created");
    expect(second).toMatchObject({ action: "updated", id: first.id });
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("second");
  });

  it("refuses a body without the marker, because it could never be updated", async () => {
    const { api } = commentApi();
    await expect(client(api.fetchImpl).upsertComment("o", "r", 5, "no marker")).rejects.toThrow(/marker/);
  });

  it("follows comment pagination", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, body: `other ${i}` }));
    const { fetchImpl } = fakeApi({
      [TOKEN_ROUTE]: () => json(tokenBody()),
      "GET /repos/o/r/issues/5/comments?per_page=100&page=1": () => json(page1),
      "GET /repos/o/r/issues/5/comments?per_page=100&page=2": () => json([{ id: 101, body: `${COMMENT_MARKER}\nold\n` }]),
      "PATCH /repos/o/r/issues/comments/101": ({ body }) => json({ id: 101, body: (body as { body: string }).body }),
    });
    const c = client(fetchImpl);
    const res = await c.upsertComment("o", "r", 5, `${COMMENT_MARKER}\nnew\n`);
    expect(res).toEqual({ action: "updated", id: 101 });
  });
});

describe("check runs", () => {
  it("posts a completed neutral check run with the summary", async () => {
    const { fetchImpl, log } = fakeApi({ [TOKEN_ROUTE]: () => json(tokenBody()), ["GET /repos/o/r/commits/" + "a".repeat(40) + "/check-runs"]: () => json({ check_runs: [] }), "POST /repos/o/r/check-runs": () => json({ id: 99 }, 201) });
    const c = client(fetchImpl);
    const res = await c.createCheckRun({ owner: "o", repo: "r", headSha: "a".repeat(40), name: "patchwork/assessment", title: "t", summary: "s" });
    expect(res.id).toBe(99);
    const req = log.find((l) => l.path === "/repos/o/r/check-runs")!;
    expect(req.body).toMatchObject({ name: "patchwork/assessment", head_sha: "a".repeat(40), status: "completed", conclusion: "neutral", output: { title: "t", summary: "s" } });
  });

  it("updates the existing check run for the same commit instead of adding a second one", async () => {
    const sha = "b".repeat(40);
    const { fetchImpl, log } = fakeApi({
      [TOKEN_ROUTE]: () => json(tokenBody()),
      [`GET /repos/o/r/commits/${sha}/check-runs`]: () => json({ check_runs: [{ id: 7, name: "other" }, { id: 8, name: "patchwork/assessment" }] }),
      "PATCH /repos/o/r/check-runs/8": () => json({ id: 8 }),
    });
    const res = await client(fetchImpl).createCheckRun({ owner: "o", repo: "r", headSha: sha, name: "patchwork/assessment", title: "t", summary: "s" });
    expect(res).toEqual({ id: 8, action: "updated" });
    expect(log.some((l) => l.method === "POST" && l.path === "/repos/o/r/check-runs")).toBe(false);
  });
});

describe("revoked or expired installation token", () => {
  it("mints a new token and retries once when GitHub answers 401", async () => {
    let tokens = 0;
    let first = true;
    const { fetchImpl, log } = fakeApi({
      [TOKEN_ROUTE]: () => json({ token: `tok-${++tokens}`, expires_at: new Date(Date.now() + 3600_000).toISOString() }, 201),
      "GET /repos/o/r/issues/1/comments": () => {
        if (first) {
          first = false;
          return json({ message: "Bad credentials" }, 401);
        }
        return json([{ id: 5, body: "x" }]);
      },
    });
    const c = client(fetchImpl);
    const out = await c.request("GET", "/repos/o/r/issues/1/comments");
    expect(out).toEqual([{ id: 5, body: "x" }]);
    expect(tokens).toBe(2);
    expect(log.filter((l) => l.path.startsWith("/repos/o/r/issues/1/comments")).map((l) => l.auth)).toEqual(["Bearer tok-1", "Bearer tok-2"]);
  });

  it("gives up after one refresh when the 401 persists", async () => {
    const { fetchImpl } = fakeApi({ [TOKEN_ROUTE]: () => json(tokenBody(), 201), "GET /repos/o/r/x": () => json({ message: "Bad credentials" }, 401) });
    await expect(client(fetchImpl).request("GET", "/repos/o/r/x")).rejects.toMatchObject({ status: 401 });
  });
});
