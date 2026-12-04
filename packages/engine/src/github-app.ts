import { createSign } from "node:crypto";
import { COMMENT_MARKER } from "./github.js";

/**
 * GitHub App transport: JWT authentication, installation tokens, rate-limit aware requests, review comments and
 * check runs. No credentials are stored anywhere but the constructor arguments, and secrets never appear in
 * errors or logs. Every request goes through an injectable fetch, so the whole layer is testable locally against
 * a fake API; nothing here claims to be verified against github.com itself.
 */

export interface GitHubAppConfig {
  appId: string;
  /** PEM-encoded RSA private key. Held in memory only, never printed. */
  privateKey: string;
  installationId: string;
  /** Defaults to https://api.github.com. Overridable for tests and GitHub Enterprise. */
  apiBase?: string;
  fetchImpl?: typeof fetch;
  /** Injectable sleeper so tests do not wait. Defaults to setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** Retry budget for 429 and 5xx responses. Default 3. */
  maxRetries?: number;
}

export class GitHubApiError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    message: string,
  ) {
    super(`GitHub ${method} ${path} failed with ${status}: ${message}`);
    this.name = "GitHubApiError";
  }
}

const b64url = (buf: Buffer | string) => Buffer.from(buf).toString("base64url");

/** A short-lived JWT proving the app's identity. RS256 over { iat: now-60s, exp: now+10min, iss: appId }. */
export function createAppJwt(appId: string, privateKeyPem: string, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 600, iss: appId }));
  const body = `${header}.${payload}`;
  const sig = createSign("RSA-SHA256").update(body).sign(privateKeyPem, "base64url");
  return `${body}.${sig}`;
}

interface InstallationToken {
  token: string;
  expiresAt: number; // epoch seconds
}

export interface CheckRunInput {
  owner: string;
  repo: string;
  headSha: string;
  name: string;
  /** GitHub marks advisory output as "neutral"; PATCHWORK never fails a check on its own. */
  title: string;
  summary: string;
}

export class GitHubClient {
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxRetries: number;
  private token: InstallationToken | undefined;

  constructor(private readonly config: GitHubAppConfig) {
    this.apiBase = (config.apiBase ?? "https://api.github.com").replace(/\/$/, "");
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.sleep = config.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.maxRetries = config.maxRetries ?? 3;
  }

  /** Installation token, cached until one minute before expiry. */
  async installationToken(nowSeconds = Math.floor(Date.now() / 1000)): Promise<string> {
    if (this.token && this.token.expiresAt - 60 > nowSeconds) return this.token.token;
    const res = await this.raw("POST", `/app/installations/${this.config.installationId}/access_tokens`, undefined, createAppJwt(this.config.appId, this.config.privateKey, nowSeconds), 0);
    const body = (await res.json()) as { token?: string; expires_at?: string };
    if (!body.token || !body.expires_at) throw new GitHubApiError(res.status, "POST", "/app/installations/.../access_tokens", "response had no token");
    this.token = { token: body.token, expiresAt: Math.floor(new Date(body.expires_at).getTime() / 1000) };
    return this.token.token;
  }

  /**
   * One API call with the installation token. Retries 429 and 5xx, honouring Retry-After and the rate-limit
   * reset header. Token and key never appear in thrown errors.
   */
  async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const auth = await this.installationToken();
    try {
      return await this.requestWithAuth(method, path, body, auth);
    } catch (e) {
      // A cached token can be revoked or expire early (clock skew, installation change). Mint a fresh one and retry once.
      if (e instanceof GitHubApiError && e.status === 401) {
        this.token = undefined;
        return this.requestWithAuth(method, path, body, await this.installationToken());
      }
      throw e;
    }
  }

  private async requestWithAuth(method: string, path: string, body: unknown, auth: string): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const res = await this.raw(method, path, body, auth, attempt);
      if (res.status < 400) return res.status === 204 ? null : res.json();
      const retryAfter = Number(res.headers.get("retry-after") ?? 0);
      const remaining = res.headers.get("x-ratelimit-remaining");
      const reset = Number(res.headers.get("x-ratelimit-reset") ?? 0);
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= this.maxRetries) {
        const text = await res.text().catch(() => "");
        // The response body may echo request data; never include the Authorization material.
        throw new GitHubApiError(res.status, method, path, text.slice(0, 300));
      }
      let waitMs = retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt;
      if (res.status === 429 && remaining === "0" && reset > 0) waitMs = Math.max(waitMs, reset * 1000 - Date.now());
      await this.sleep(Math.min(waitMs, 60_000));
    }
  }

  private raw(method: string, path: string, body: unknown, auth: string, _attempt: number): Promise<Response> {
    return this.fetchImpl(`${this.apiBase}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${auth}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "patchwork-analyzer",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  /** All comments on a pull request, following pagination. */
  private async listComments(owner: string, repo: string, number: number): Promise<{ id: number; body?: string }[]> {
    const out: { id: number; body?: string }[] = [];
    for (let page = 1; page <= 10; page++) {
      const batch = (await this.request("GET", `/repos/${owner}/${repo}/issues/${number}/comments?per_page=100&page=${page}`)) as { id: number; body?: string }[];
      out.push(...batch);
      if (batch.length < 100) return out;
    }
    return out;
  }

  /**
   * Create the PATCHWORK comment, or update the existing one. The marker identifies our own comment, so a second
   * analysis of the same pull request updates instead of stacking.
   */
  async upsertComment(owner: string, repo: string, number: number, body: string): Promise<{ action: "created" | "updated"; id: number }> {
    if (!body.startsWith(COMMENT_MARKER)) throw new Error("comment body must start with the PATCHWORK marker, so it can be found and updated later");
    const existing = (await this.listComments(owner, repo, number)).find((c) => typeof c.body === "string" && c.body.startsWith(COMMENT_MARKER));
    if (existing) {
      await this.request("PATCH", `/repos/${owner}/${repo}/issues/comments/${existing.id}`, { body });
      return { action: "updated", id: existing.id };
    }
    const created = (await this.request("POST", `/repos/${owner}/${repo}/issues/${number}/comments`, { body })) as { id: number };
    return { action: "created", id: created.id };
  }

  /**
   * A completed, advisory (neutral) check run with the assessment summary. If this app already posted a check run
   * with the same name for the head commit, it is updated instead of adding a second one.
   */
  async createCheckRun(input: CheckRunInput): Promise<{ id: number; action: "created" | "updated" }> {
    const payload = {
      name: input.name,
      head_sha: input.headSha,
      status: "completed",
      conclusion: "neutral",
      completed_at: new Date().toISOString(),
      output: { title: input.title, summary: input.summary },
    };
    const found = (await this.request("GET", `/repos/${input.owner}/${input.repo}/commits/${input.headSha}/check-runs?check_name=${encodeURIComponent(input.name)}&per_page=100`)) as { check_runs?: { id: number; name?: string }[] } | null;
    const existing = found?.check_runs?.find((c) => c.name === input.name);
    if (existing) {
      await this.request("PATCH", `/repos/${input.owner}/${input.repo}/check-runs/${existing.id}`, payload);
      return { id: existing.id, action: "updated" };
    }
    const res = (await this.request("POST", `/repos/${input.owner}/${input.repo}/check-runs`, payload)) as { id: number };
    return { id: res.id, action: "created" };
  }
}
