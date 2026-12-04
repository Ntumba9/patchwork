import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { CancelledError, GitRepo, analyseSnapshot, assess, buildGraph, fileId, limitSignal, type Assessment } from "@patchwork/engine";
import { PAGE } from "./page.js";

export interface HistoryEntry {
  id: number;
  at: string;
  base: string;
  head: string;
  risk: { score: number; level: string };
  breaking: number;
  selected: number;
  testFiles: number;
  recommendation: string;
  durationMs: number;
}

export interface ServeOptions {
  port?: number;
  host?: string;
  historyFile?: string;
  /** Deadline for one API request, in milliseconds. Default 120000. Cooperative: checked between analysis stages. */
  requestTimeoutMs?: number;
}

const MAX_SOURCE_BYTES = 1024 * 1024;

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Local developer interface: a JSON API over the engine plus one static page. Binds to loopback by default. */
export function startServer(repo: GitRepo, options: ServeOptions = {}): Promise<{ server: Server; port: number }> {
  const history: HistoryEntry[] = options.historyFile && existsSync(options.historyFile) ? JSON.parse(readFileSync(options.historyFile, "utf8")) : [];
  const assessments = new Map<string, Assessment>();
  const snapshots = new Map<string, Awaited<ReturnType<typeof analyseSnapshot>>>();
  const graphs = new Map<string, Awaited<ReturnType<typeof buildGraph>>>();

  async function snapshot(rev: string, signal?: AbortSignal) {
    const sha = await repo.resolveCommit(rev);
    let s = snapshots.get(sha);
    if (!s) snapshots.set(sha, (s = await analyseSnapshot(repo, sha, { signal })));
    return { sha, snap: s };
  }

  async function handle(url: URL, signal: AbortSignal): Promise<unknown> {
    const q = (name: string, fallback?: string) => {
      const v = url.searchParams.get(name) ?? fallback;
      if (v === undefined || v === "") throw new HttpError(400, `missing query parameter: ${name}`);
      return v;
    };
    switch (url.pathname) {
      case "/api/overview": {
        const { sha, snap } = await snapshot(q("rev", "HEAD"), signal);
        let g = graphs.get(sha);
        if (!g) graphs.set(sha, (g = await buildGraph(repo, snap, { signal })));
        const languages: Record<string, number> = {};
        for (const f of snap.files) languages[f.language ?? "other"] = (languages[f.language ?? "other"] ?? 0) + 1;
        return { commit: sha, languages, completeness: snap.completeness, graph: g.graph.stats(), build: g.stats, analyzerVersion: snap.analyzerVersion };
      }
      case "/api/assess": {
        const base = await repo.resolveCommit(q("base"));
        const head = await repo.resolveCommit(q("head", "HEAD"));
        const key = `${base}..${head}`;
        let a = assessments.get(key);
        if (!a) {
          a = await assess(repo, base, head, { signal });
          assessments.set(key, a);
          history.push({ id: history.length + 1, at: new Date().toISOString(), base, head, risk: { score: a.risk.score, level: a.risk.level }, breaking: a.breaking.length, selected: a.selection.summary.selectedFiles, testFiles: a.selection.summary.testFiles, recommendation: a.selection.recommendation.mode, durationMs: a.durationMs });
          if (options.historyFile) {
            mkdirSync(dirname(options.historyFile), { recursive: true });
            writeFileSync(options.historyFile, JSON.stringify(history, null, 1));
          }
        }
        return a;
      }
      case "/api/history":
        return history.slice().reverse();
      case "/api/graph": {
        const { sha, snap } = await snapshot(q("rev", "HEAD"), signal);
        let g = graphs.get(sha);
        if (!g) graphs.set(sha, (g = await buildGraph(repo, snap, { signal })));
        const path = q("file");
        const id = fileId(path);
        if (!g.graph.nodes.has(id)) throw new HttpError(404, `no such file in the graph: ${path}`);
        const edge = (e: ReturnType<typeof g.graph.outgoing>[number]) => ({ from: e.from, to: e.to, kind: e.kind, confidence: e.confidence, rule: e.rule, count: e.count, evidence: e.evidence });
        return { file: path, imports: g.graph.outgoing(id).filter((e) => e.kind !== "DEFINES").map(edge), importedBy: g.graph.incoming(id).filter((e) => e.kind !== "DEFINES").map(edge) };
      }
      case "/api/source": {
        const sha = await repo.resolveCommit(q("rev", "HEAD"));
        const path = q("path");
        // The path is looked up in the commit's tree rather than passed to git, so it cannot name anything else.
        const entry = (await repo.listTree(sha)).find((e) => e.path === path && e.type === "blob");
        if (!entry) throw new HttpError(404, `no such file at ${sha.slice(0, 10)}: ${path}`);
        if (entry.size !== null && entry.size > MAX_SOURCE_BYTES) throw new HttpError(413, "file is larger than 1 MiB");
        const buf = (await repo.readBlobs([entry.sha])).get(entry.sha);
        if (!buf) throw new HttpError(404, "blob not readable");
        if (buf.includes(0)) throw new HttpError(415, "binary file");
        return { path, commit: sha, text: buf.toString("utf8") };
      }
      default:
        throw new HttpError(404, "not found");
    }
  }

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const send = (status: number, type: string, body: string) => {
      res.writeHead(status, { "content-type": type, "x-content-type-options": "nosniff", "cache-control": "no-store", "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:" });
      res.end(body);
    };
    if (req.method !== "GET") return send(405, "application/json", JSON.stringify({ error: "GET only" }));
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/") return send(200, "text/html; charset=utf-8", PAGE);
    const limits = limitSignal({ timeoutMs: options.requestTimeoutMs ?? 120_000 });
    handle(url, limits.signal).finally(limits.dispose).then(
      (data) => send(200, "application/json", JSON.stringify(data)),
      (e: unknown) => {
        const status = e instanceof HttpError ? e.status : e instanceof CancelledError ? 503 : e instanceof Error && /invalid revision|revision not found/.test(e.message) ? 400 : 500;
        send(status, "application/json", JSON.stringify({ error: e instanceof Error ? e.message : "internal error" }));
      },
    );
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 7420, options.host ?? "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: typeof addr === "object" && addr ? addr.port : (options.port ?? 7420) });
    });
  });
}
