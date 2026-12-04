import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import {
  DeliveryLedger,
  GitRepo,
  GitHubClient,
  analysisKey,
  limitSignal,
  assess,
  parsePullRequestEvent,
  renderComment,
  shouldAnalyse,
  verifySignature,
  type PullRequestChange,
} from "@patchwork/engine";

const run = promisify(execFile);

export interface WebhookServerConfig {
  /** HMAC secret for X-Hub-Signature-256. Required; the server refuses to start without it. */
  webhookSecret: string;
  /** Local clone used for analysis. Base and head commits are fetched into it as needed. */
  repoDir: string;
  client: GitHubClient;
  host?: string;
  port?: number;
  ledger?: DeliveryLedger;
  /** Injectable for tests. Defaults to the real pipeline (fetch commits, assess, comment, check). */
  analyze?: (change: PullRequestChange) => Promise<void>;
  /** Where to fetch a change's commits from. Defaults to github.com (and headCloneUrl for forks). */
  remoteForChange?: (change: PullRequestChange) => { baseRemote: string; headRemote: string };
  /** Deadline for one analysis, in milliseconds. Default 300000 (5 minutes). */
  analysisTimeoutMs?: number;
  /** Process memory budget in MB, checked while an analysis runs. Default 1536. Cooperative: see docs/LIMITATIONS.md. */
  maxMemoryMb?: number;
  log?: (line: string) => void;
}

export interface WebhookServer {
  server: Server;
  port: number;
  /** Resolves when all accepted deliveries have been processed. For tests and shutdown. */
  drain: () => Promise<void>;
}

function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_TERMINAL_PROMPT: "0" };
}

/** Fetch a commit into the local clone, authenticating with the installation token via an HTTP header. */
async function fetchCommit(repoDir: string, remoteUrl: string, sha: string, token: string): Promise<void> {
  await run("git", ["-C", repoDir, "-c", `http.extraHeader=Authorization: Bearer ${token}`, "fetch", "--quiet", "--no-tags", remoteUrl, sha], { env: gitEnv() });
}

/** The real pipeline: fetch both ends, assess, update the comment, post the check run. Exported for tests. */
export async function analyzeChange(config: WebhookServerConfig, change: PullRequestChange): Promise<void> {
  const token = await config.client.installationToken();
  const [owner, name] = change.repo.split("/") as [string, string];
  const remotes = config.remoteForChange?.(change) ?? {
    baseRemote: `https://github.com/${change.repo}.git`,
    headRemote: change.fromFork && change.headCloneUrl ? change.headCloneUrl : `https://github.com/${change.repo}.git`,
  };
  await fetchCommit(config.repoDir, remotes.baseRemote, change.baseSha, token);
  await fetchCommit(config.repoDir, remotes.headRemote, change.headSha, token);
  const limits = limitSignal({ timeoutMs: config.analysisTimeoutMs ?? 300_000, maxRssBytes: (config.maxMemoryMb ?? 1536) * 1048576 });
  let a;
  try {
    a = await assess(new GitRepo(config.repoDir), change.baseSha, change.headSha, { signal: limits.signal });
  } finally {
    limits.dispose();
  }
  const body = renderComment(a, change);
  const comment = await config.client.upsertComment(owner, name, change.number, body);
  const check = await config.client.createCheckRun({
    owner,
    repo: name,
    headSha: change.headSha,
    name: "patchwork/assessment",
    title: `PATCHWORK: ${a.risk.level.toUpperCase()} (${a.risk.score}/100)`,
    summary: body,
  });
  config.log?.(`${analysisKey(change)}: comment ${comment.action}, check run ${check.id}`);
}

const READ_LIMIT = 1024 * 1024;

function readBody(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > READ_LIMIT) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", () => resolve(null));
  });
}

function respond(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ status, message }));
}

/**
 * Secure webhook endpoint for GitHub App `pull_request` events. Verifies the HMAC signature over the raw body,
 * validates the payload shape, dedupes deliveries, answers 202 immediately and analyses in the background, one
 * delivery per pull request at a time. Binds to loopback unless told otherwise; TLS is the job of the proxy in
 * front (documented in docs/GITHUB-APP.md).
 */
export async function startWebhookServer(config: WebhookServerConfig): Promise<WebhookServer> {
  if (!config.webhookSecret) throw new Error("webhookSecret is required; an endpoint without signature verification would trust anyone who can POST");
  const ledger = config.ledger ?? new DeliveryLedger();
  const log = config.log ?? (() => undefined);
  const analyze = config.analyze ?? ((change: PullRequestChange) => analyzeChange(config, change));
  const queues = new Map<string, Promise<void>>();
  const pending = new Set<Promise<void>>();

  const enqueue = (change: PullRequestChange, deliveryId: string | undefined): void => {
    const key = `${change.repo}#${change.number}`;
    const prev = queues.get(key) ?? Promise.resolve();
    const next = prev
      .then(() => analyze(change))
      .catch((e) => {
        // Forget the delivery so a redelivery or the next push retries instead of being dropped as a duplicate.
        ledger.release(deliveryId, change);
        log(`${analysisKey(change)}: analysis failed: ${(e as Error).message}`);
      })
      .finally(() => {
        pending.delete(next);
        if (queues.get(key) === next) queues.delete(key);
      });
    queues.set(key, next);
    pending.add(next);
  };

  const server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/healthz") return respond(res, 200, "ok");
    if (req.method !== "POST" || req.url !== "/webhook") return respond(res, 404, "not found");
    const raw = await readBody(req);
    if (!raw) return respond(res, 413, "body too large or unreadable");
    if (!verifySignature(config.webhookSecret, raw, req.headers["x-hub-signature-256"] as string | undefined)) return respond(res, 401, "bad signature");
    let payload: unknown;
    try {
      payload = JSON.parse(raw.toString("utf8"));
    } catch {
      return respond(res, 400, "body is not JSON");
    }
    if (req.headers["x-github-event"] !== "pull_request") return respond(res, 202, "event type not handled");
    const parsed = parsePullRequestEvent(payload);
    if (!parsed.ok) return respond(res, 400, parsed.reason);
    const gate = shouldAnalyse(parsed.change);
    if (!gate.analyse) return respond(res, 202, gate.reason);
    const admitted = ledger.admit(req.headers["x-github-delivery"] as string | undefined, parsed.change);
    if (admitted !== "new") return respond(res, 202, admitted);
    enqueue(parsed.change, req.headers["x-github-delivery"] as string | undefined);
    return respond(res, 202, "analysis queued");
  });

  const port = config.port ?? 7431;
  const host = config.host ?? "127.0.0.1";
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const address = server.address();
  return {
    server,
    port: typeof address === "object" && address ? address.port : port,
    drain: () => Promise.allSettled([...pending]).then(() => undefined),
  };
}

export interface EnvConfig {
  webhookSecret: string;
  repoDir: string;
  client: GitHubClient;
  port?: number;
  host?: string;
}

/** Configuration from the environment. Secret values are read, never printed; missing pieces are one error each. */
export function webhookConfigFromEnv(env: NodeJS.ProcessEnv = process.env): EnvConfig {
  const missing: string[] = [];
  const need = (name: string): string | undefined => {
    const v = env[name];
    if (!v) missing.push(name);
    return v;
  };
  const appId = need("PATCHWORK_GITHUB_APP_ID");
  const installationId = need("PATCHWORK_GITHUB_INSTALLATION_ID");
  const webhookSecret = need("PATCHWORK_GITHUB_WEBHOOK_SECRET");
  const repoDir = need("PATCHWORK_GITHUB_REPO_DIR");
  let privateKey = env.PATCHWORK_GITHUB_PRIVATE_KEY;
  if (!privateKey) {
    const path = env.PATCHWORK_GITHUB_PRIVATE_KEY_PATH;
    if (path) privateKey = readFileSync(path, "utf8");
    else missing.push("PATCHWORK_GITHUB_PRIVATE_KEY or PATCHWORK_GITHUB_PRIVATE_KEY_PATH");
  }
  if (missing.length) throw new Error(`missing configuration: ${missing.join(", ")}`);
  return {
    webhookSecret: webhookSecret!,
    repoDir: repoDir!,
    client: new GitHubClient({ appId: appId!, privateKey: privateKey!, installationId: installationId!, ...(env.PATCHWORK_GITHUB_API_BASE ? { apiBase: env.PATCHWORK_GITHUB_API_BASE } : {}) }),
    ...(env.PATCHWORK_GITHUB_PORT ? { port: Number(env.PATCHWORK_GITHUB_PORT) } : {}),
    ...(env.PATCHWORK_GITHUB_HOST ? { host: env.PATCHWORK_GITHUB_HOST } : {}),
  };
}
