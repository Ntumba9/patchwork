import { spawn } from "node:child_process";
import { resolve } from "node:path";
import type { ChangeStatus, Hunk } from "./types.js";

export class GitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitError";
  }
}

export interface TreeEntry {
  mode: string;
  type: string;
  sha: string;
  /** Blob size in bytes, null for submodules. */
  size: number | null;
  path: string;
}

export interface RawChange {
  status: ChangeStatus;
  path: string;
  oldPath?: string;
  baseBlob?: string;
  headBlob?: string;
}

const NULL_SHA = /^0+$/;

const GIT_ENV: NodeJS.ProcessEnv = {
  PATH: process.env["PATH"] ?? "/usr/bin:/bin",
  HOME: "/nonexistent",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_ASKPASS: "/bin/false",
  LC_ALL: "C",
};

// eslint-disable-next-line no-control-regex -- matching control characters is the point: revisions containing them are rejected
const SAFE_REV = /^[^\s\u0000-\u001f\u007f:?*[\\]+$/;

interface RunOptions {
  input?: Buffer | string;
  timeoutMs?: number;
  maxBytes?: number;
}

/**
 * Read-only access to a Git repository through the git object database.
 * Nothing is checked out, so hooks, filters and symlinks in the repository are never touched.
 * Arguments are always passed as an array, never through a shell.
 */
export class GitRepo {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = resolve(dir);
  }

  private run(args: string[], opts: RunOptions = {}): Promise<Buffer> {
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const maxBytes = opts.maxBytes ?? 512 * 1024 * 1024;
    const full = [
      "-C", this.dir,
      "--no-pager",
      "-c", "core.quotepath=false",
      "-c", "core.fsmonitor=false",
      "-c", "diff.external=",
      ...args,
    ];
    return new Promise((resolvePromise, reject) => {
      const child = spawn("git", full, { env: GIT_ENV, stdio: ["pipe", "pipe", "pipe"] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let size = 0;
      let settled = false;
      const fail = (e: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.kill("SIGKILL");
        reject(e);
      };
      const timer = setTimeout(() => fail(new GitError(`git ${args[0]} timed out`)), timeoutMs);
      child.stdout.on("data", (d: Buffer) => {
        size += d.length;
        if (size > maxBytes) fail(new GitError(`git ${args[0]} output exceeded ${maxBytes} bytes`));
        else out.push(d);
      });
      child.stderr.on("data", (d: Buffer) => {
        if (err.length < 64) err.push(d);
      });
      child.stdin.on("error", () => undefined);
      child.on("error", (e) => fail(new GitError(`cannot run git: ${e.message}`)));
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 0) resolvePromise(Buffer.concat(out));
        else reject(new GitError(`git ${args[0]} failed (${code}): ${Buffer.concat(err).toString("utf8").trim().slice(0, 500)}`));
      });
      child.stdin.end(opts.input);
    });
  }

  /** Resolves a revision to a full commit SHA. Rejects anything that is not a plain revision name. */
  async resolveCommit(rev: string): Promise<string> {
    if (!rev || rev.startsWith("-") || !SAFE_REV.test(rev) || rev.includes("..") || rev.includes("@{")) {
      throw new GitError(`invalid revision: ${JSON.stringify(rev.slice(0, 80))}`);
    }
    const out = await this.run(["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`]).catch(() => {
      throw new GitError(`revision not found: ${rev}`);
    });
    const sha = out.toString("utf8").trim();
    if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new GitError(`revision not found: ${rev}`);
    return sha;
  }

  async listTree(commit: string): Promise<TreeEntry[]> {
    this.assertSha(commit);
    const out = await this.run(["ls-tree", "-r", "-z", "-l", "--full-tree", commit]);
    const entries: TreeEntry[] = [];
    for (const record of out.toString("utf8").split("\0")) {
      if (!record) continue;
      const tab = record.indexOf("\t");
      if (tab < 0) continue;
      const [mode, type, sha, size] = record.slice(0, tab).split(/\s+/);
      if (!mode || !type || !sha) continue;
      entries.push({ mode, type, sha, size: size === "-" || size === undefined ? null : Number(size), path: record.slice(tab + 1) });
    }
    return entries;
  }

  /** Reads blobs in batches. Missing objects are absent from the result. */
  async readBlobs(shas: string[], maxBatchBytes = 32 * 1024 * 1024): Promise<Map<string, Buffer>> {
    const result = new Map<string, Buffer>();
    const unique = [...new Set(shas)];
    for (const s of unique) this.assertSha(s);
    const sizes = await this.blobSizes(unique);
    let batch: string[] = [];
    let batchBytes = 0;
    const flush = async () => {
      if (batch.length === 0) return;
      const out = await this.run(["cat-file", "--batch"], { input: batch.join("\n") + "\n" });
      let pos = 0;
      while (pos < out.length) {
        const nl = out.indexOf(0x0a, pos);
        if (nl < 0) break;
        const header = out.toString("utf8", pos, nl).split(" ");
        pos = nl + 1;
        if (header[1] === "missing") continue;
        const len = Number(header[2]);
        result.set(header[0] as string, out.subarray(pos, pos + len));
        pos += len + 1;
      }
      batch = [];
      batchBytes = 0;
    };
    for (const sha of unique) {
      const size = sizes.get(sha) ?? 0;
      if (batchBytes + size > maxBatchBytes && batch.length > 0) await flush();
      batch.push(sha);
      batchBytes += size;
    }
    await flush();
    return result;
  }

  async blobSizes(shas: string[]): Promise<Map<string, number>> {
    const sizes = new Map<string, number>();
    if (shas.length === 0) return sizes;
    for (const s of shas) this.assertSha(s);
    const out = await this.run(["cat-file", "--batch-check"], { input: shas.join("\n") + "\n" });
    for (const line of out.toString("utf8").split("\n")) {
      const parts = line.split(" ");
      if (parts.length === 3 && parts[1] === "blob") sizes.set(parts[0] as string, Number(parts[2]));
    }
    return sizes;
  }

  async rawDiff(baseCommit: string, headCommit: string): Promise<RawChange[]> {
    this.assertSha(baseCommit);
    this.assertSha(headCommit);
    const out = await this.run(["diff", "--raw", "-z", "-M", "--no-abbrev", "--no-ext-diff", "--no-textconv", baseCommit, headCommit]);
    const tokens = out.toString("utf8").split("\0");
    const changes: RawChange[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const meta = tokens[i];
      if (!meta || !meta.startsWith(":")) continue;
      const fields = meta.slice(1).split(" ");
      const code = (fields[4] ?? "").charAt(0);
      const baseSha = fields[2];
      const headSha = fields[3];
      const first = tokens[++i] ?? "";
      let second: string | undefined;
      if (code === "R" || code === "C") second = tokens[++i];
      const change: RawChange = {
        status: statusOf(code),
        path: second ?? first,
        ...(second !== undefined ? { oldPath: first } : {}),
        ...(baseSha && !NULL_SHA.test(baseSha) ? { baseBlob: baseSha } : {}),
        ...(headSha && !NULL_SHA.test(headSha) ? { headBlob: headSha } : {}),
      };
      changes.push(change);
    }
    return changes;
  }

  async hunks(baseCommit: string, headCommit: string, change: RawChange): Promise<Hunk[]> {
    this.assertSha(baseCommit);
    this.assertSha(headCommit);
    const paths = [change.path, ...(change.oldPath ? [change.oldPath] : [])].map((p) => `:(literal)${p}`);
    const out = await this.run(["diff", "-U0", "--no-color", "-M", "--no-ext-diff", "--no-textconv", baseCommit, headCommit, "--", ...paths]);
    return parseHunks(out.toString("utf8"));
  }

  private assertSha(value: string): void {
    if (!/^[0-9a-f]{40,64}$/.test(value)) throw new GitError("expected a full object id");
  }
}

function statusOf(code: string): ChangeStatus {
  switch (code) {
    case "A": return "added";
    case "D": return "deleted";
    case "R": return "renamed";
    case "C": return "copied";
    case "T": return "typechange";
    default: return "modified";
  }
}

export function parseHunks(patch: string): Hunk[] {
  const hunks: Hunk[] = [];
  const re = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
  for (const line of patch.split("\n")) {
    const m = re.exec(line);
    if (!m) continue;
    hunks.push({
      oldStart: Number(m[1]),
      oldCount: m[2] === undefined ? 1 : Number(m[2]),
      newStart: Number(m[3]),
      newCount: m[4] === undefined ? 1 : Number(m[4]),
    });
  }
  return hunks;
}
