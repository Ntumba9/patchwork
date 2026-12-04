import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ParseResult } from "../types.js";

const HELPER = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "python", "ast_helper.py");
const MAX_BATCH_FILES = 100;
const MAX_BATCH_BYTES = 4 * 1024 * 1024;

export interface PythonInput {
  key: string;
  path: string;
  text: string;
}

function failed(message: string): ParseResult {
  return { status: "failed", symbols: [], imports: [], exports: [], diagnostics: [{ line: 1, message }] };
}

/**
 * Command line for the helper. With PATCHWORK_PY_SANDBOX=bwrap the helper runs inside bubblewrap: read-only
 * filesystem, empty /tmp, no network, no IPC or PID namespace sharing, killed with its parent. This is real OS
 * isolation, unlike the rlimit and timeout the helper always has. It is opt-in because it needs bubblewrap and
 * unprivileged user namespaces; if requested and unavailable the parse fails loudly rather than running unsandboxed.
 */
export function helperCommand(env: NodeJS.ProcessEnv = process.env): { cmd: string; args: string[] } {
  const py = ["python3", "-I", "-X", "utf8", HELPER];
  if (env["PATCHWORK_PY_SANDBOX"] === "bwrap") {
    return { cmd: "bwrap", args: ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--unshare-all", "--die-with-parent", "--new-session", ...py] };
  }
  return { cmd: py[0]!, args: py.slice(1) };
}

function runHelper(files: { path: string; source: string }[], timeoutMs: number): Promise<Record<string, ParseResult>> {
  return new Promise((resolve, reject) => {
    const { cmd, args } = helperCommand();
    const child = spawn(cmd, args, { env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => reject(new Error("python helper timed out")));
    }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.length < 16 && err.push(d));
    child.stdin.on("error", () => undefined);
    child.on("error", (e) => finish(() => reject(new Error(`cannot run ${cmd}: ${e.message}`))));
    child.on("close", (code) =>
      finish(() => {
        if (code !== 0) return reject(new Error(`python helper exited ${code}: ${Buffer.concat(err).toString("utf8").slice(0, 300)}`));
        try {
          const parsed = JSON.parse(Buffer.concat(out).toString("utf8")) as { results: (ParseResult & { path: string })[] };
          const map: Record<string, ParseResult> = {};
          for (const r of parsed.results) {
            const { path, ...rest } = r;
            map[path] = rest;
          }
          resolve(map);
        } catch (e) {
          reject(new Error(`python helper returned invalid output: ${(e as Error).message}`));
        }
      }),
    );
    child.stdin.end(JSON.stringify({ files }));
  });
}

/**
 * Extracts facts for Python files in batches. A batch that fails as a whole (crash, timeout)
 * is split so one pathological file cannot take its neighbours down with it.
 */
export async function extractPython(inputs: PythonInput[], timeoutMs = 30_000): Promise<Map<string, ParseResult>> {
  const results = new Map<string, ParseResult>();

  const solve = async (group: PythonInput[]): Promise<void> => {
    try {
      const map = await runHelper(group.map((g) => ({ path: g.key, source: g.text })), timeoutMs + group.length * 50);
      for (const g of group) results.set(g.key, map[g.key] ?? failed("no result from python helper"));
    } catch (e) {
      if (group.length === 1) {
        results.set(group[0]!.key, failed(`python analysis failed: ${(e as Error).message}`));
        return;
      }
      const mid = Math.ceil(group.length / 2);
      await solve(group.slice(0, mid));
      await solve(group.slice(mid));
    }
  };

  let batch: PythonInput[] = [];
  let bytes = 0;
  const batches: PythonInput[][] = [];
  for (const input of inputs) {
    if (batch.length >= MAX_BATCH_FILES || (bytes + input.text.length > MAX_BATCH_BYTES && batch.length > 0)) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(input);
    bytes += input.text.length;
  }
  if (batch.length) batches.push(batch);
  for (const b of batches) await solve(b);
  return results;
}
