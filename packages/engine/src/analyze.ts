import type { FactsCache } from "./cache.js";
import { classifyPath, detectLanguage } from "./classify.js";
import { GitRepo } from "./git.js";
import { decodeSource, parseFiles, type ParseInput } from "./parse.js";
import {
  ANALYZER_VERSION,
  throwIfAborted,
  type Completeness,
  type FileRecord,
  type SkipReason,
  type SnapshotAnalysis,
} from "./types.js";

export interface AnalyseOptions {
  /** Files larger than this are recorded as skipped, not parsed. Default 1 MB. */
  maxFileBytes?: number;
  /** Repositories with more tree entries than this are refused outright. Default 20000. */
  maxFiles?: number;
  /** Source bytes that will be read and parsed in one snapshot. Default 256 MB; larger snapshots are refused before reading. */
  maxTotalBytes?: number;
  /** When given, facts for unchanged blobs are read from the cache and new facts are written to it. */
  cache?: FactsCache;
  /** Cooperative cancellation: checked between stages. Aborted runs throw CancelledError. */
  signal?: AbortSignal;
}

const DEFAULT_MAX_FILE_BYTES = 1_000_000;
const DEFAULT_MAX_FILES = 20_000;
const DEFAULT_MAX_TOTAL_BYTES = 256 * 1024 * 1024;

/**
 * Analyses every source file at a commit. Per-file failures are recorded on the file and never
 * abort the run. Nothing is checked out and no repository code is executed.
 */
export async function analyseSnapshot(repo: GitRepo, rev: string, options: AnalyseOptions = {}): Promise<SnapshotAnalysis> {
  const started = performance.now();
  const maxBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  throwIfAborted(options.signal);
  const commit = await repo.resolveCommit(rev);
  const tree = await repo.listTree(commit);
  throwIfAborted(options.signal);
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  if (tree.length > maxFiles) {
    throw new Error(`repository tree has ${tree.length} entries, above the ${maxFiles} limit; pass a higher maxFiles to analyse it anyway`);
  }

  const files: FileRecord[] = [];
  const toRead: { index: number; sha: string }[] = [];

  for (const entry of tree) {
    const language = detectLanguage(entry.path);
    const kind = classifyPath(entry.path);
    const record: FileRecord = { path: entry.path, blobSha: entry.sha, size: entry.size ?? 0, language, kind, status: "skipped" };
    const skip = (reason: SkipReason) => {
      record.skipReason = reason;
    };
    if (entry.mode === "120000") skip("symlink");
    else if (entry.type === "commit" || entry.mode === "160000") skip("submodule");
    else if (language === "other") skip("not-analysable");
    else if (kind !== "source" && kind !== "test-candidate") skip("excluded-kind");
    else if ((entry.size ?? 0) > maxBytes) skip("too-large");
    else toRead.push({ index: files.length, sha: entry.sha });
    files.push(record);
  }

  const totalBytes = toRead.reduce((n, t) => n + (files[t.index]?.size ?? 0), 0);
  const maxTotal = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  if (totalBytes > maxTotal) {
    throw new Error(`repository has ${totalBytes} bytes of analysable source, above the ${maxTotal} byte limit; pass a higher maxTotalBytes to analyse it anyway`);
  }
  const blobs = await repo.readBlobs(toRead.map((t) => t.sha));
  throwIfAborted(options.signal);
  const inputs: ParseInput[] = [];
  for (const { index, sha } of toRead) {
    const record = files[index]!;
    const buf = blobs.get(sha);
    if (!buf) {
      record.status = "failed";
      record.error = "blob could not be read";
      continue;
    }
    const decoded = decodeSource(buf);
    if (decoded.binary) {
      record.skipReason = "binary";
      continue;
    }
    inputs.push({ key: record.path, path: record.path, language: record.language, text: decoded.text });
  }

  const cache = options.cache;
  const shaOf = new Map(files.map((f) => [f.path, f.blobSha]));
  const cached = new Map<string, import("./types.js").ParseResult>();
  const misses: ParseInput[] = [];
  for (const input of inputs) {
    const hit = cache?.get(shaOf.get(input.path) as string, input.path);
    if (hit) cached.set(input.key, hit);
    else misses.push(input);
  }
  const parsed = await parseFiles(misses);
  throwIfAborted(options.signal);
  for (const [k, v] of cached) parsed.set(k, v);
  if (cache) for (const input of misses) {
    const facts = parsed.get(input.key);
    if (facts && facts.status !== "failed") cache.set(shaOf.get(input.path) as string, input.path, facts);
  }
  const byPath = new Map(files.map((f) => [f.path, f]));
  for (const input of inputs) {
    const record = byPath.get(input.key)!;
    const facts = parsed.get(input.key);
    if (!facts) {
      record.status = "failed";
      record.error = "no parse result";
      continue;
    }
    record.facts = facts;
    record.status = facts.status === "ok" ? "parsed" : facts.status === "partial" ? "partial" : "failed";
    if (facts.status === "failed") record.error = facts.diagnostics[0]?.message ?? "parse failed";
  }

  return {
    analyzerVersion: ANALYZER_VERSION,
    commit,
    files,
    completeness: computeCompleteness(files),
    ...(cache ? { cache: { hits: cached.size, misses: misses.length } } : {}),
    durationMs: Math.round(performance.now() - started),
  };
}

export function computeCompleteness(files: FileRecord[]): Completeness {
  const skipped: Record<string, number> = {};
  let eligible = 0;
  let parsed = 0;
  let partial = 0;
  let failed = 0;
  for (const f of files) {
    if (f.status === "skipped") {
      const reason = f.skipReason ?? "unknown";
      skipped[reason] = (skipped[reason] ?? 0) + 1;
      // large and binary files are analysable by kind but not analysed: they count against completeness
      if (reason === "too-large" || reason === "binary") eligible++;
      continue;
    }
    eligible++;
    if (f.status === "parsed") parsed++;
    else if (f.status === "partial") partial++;
    else failed++;
  }
  return {
    totalFiles: files.length,
    eligible,
    parsed,
    partial,
    failed,
    skipped,
    ratio: eligible === 0 ? 1 : (parsed + partial) / eligible,
    cleanRatio: eligible === 0 ? 1 : parsed / eligible,
  };
}
