import { createRequire } from "node:module";
import { extensionOf } from "./classify.js";
import { ANALYZER_VERSION, type ParseResult } from "./types.js";

/** Per-file facts keyed by blob content, so unchanged files are never parsed twice. */
export interface FactsCache {
  get(blobSha: string, path: string): ParseResult | undefined;
  set(blobSha: string, path: string, facts: ParseResult): void;
  close(): void;
  /** Why the cache stopped accepting writes, when it has. Cache failures never fail an analysis. */
  degraded?(): string | undefined;
}

const keyOf = (blobSha: string, path: string) => `${ANALYZER_VERSION}:${extensionOf(path)}:${blobSha}`;

export class MemoryFactsCache implements FactsCache {
  private readonly map = new Map<string, ParseResult>();
  get(blobSha: string, path: string) {
    return this.map.get(keyOf(blobSha, path));
  }
  set(blobSha: string, path: string, facts: ParseResult) {
    this.map.set(keyOf(blobSha, path), facts);
  }
  close() {
    this.map.clear();
  }
}

interface SqliteStatement {
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
}
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

/**
 * Persistent cache in a SQLite file. The cache holds derived facts only (no source text) and can be deleted at any time.
 * Uses the `node:sqlite` module that ships with Node, loaded only when a cache file is requested because
 * Node still marks it experimental.
 *
 * Consistency guarantees:
 * - Every write is its own atomic statement (INSERT OR REPLACE, autocommit): a row is either fully stored
 *   or absent, and an interrupted run never loses data it had already written or leaves a partial row.
 * - WAL with a 5 s busy timeout plus a short retry loop, so concurrent readers never block and concurrent
 *   writers on one file serialise instead of failing. A writer that still cannot get through degrades to
 *   no-op (reported via degraded()) and the analysis continues uncached; it never fails the run.
 * - Entries left by a different ANALYZER_VERSION are purged on open; a row whose JSON does not parse is
 *   deleted and reported as a miss.
 * - A file that is not a readable database is renamed aside (<file>.corrupt-<timestamp>) and recreated.
 * - Not guaranteed: durability across an OS crash (synchronous=NORMAL trades the last commits for speed)
 *   and multi-machine sharing (the file is for local use, not NFS).
 */
export async function openSqliteCache(file: string): Promise<FactsCache> {
  let db: SqliteDatabase;
  try {
    db = open(file);
  } catch {
    // Not a readable database (corrupt or garbage file): move it aside and start over.
    const { renameSync } = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
    renameSync(file, `${file}.corrupt-${Date.now()}`);
    db = open(file);
  }
  return makeCache(db);
}

function open(file: string): SqliteDatabase {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (path: string) => SqliteDatabase };
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS facts (key TEXT PRIMARY KEY, json TEXT NOT NULL)");
  return db;
}

/** Blocking sleep for the busy-retry loop; writes are short, so a few milliseconds is plenty. */
function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const RETRIES = 5;

function makeCache(db: SqliteDatabase): FactsCache {
  // Drop facts written by a different analyser version; keys are version-prefixed, so they could never hit.
  // Failure here (e.g. a lock held by another opener) is tolerated: stale rows waste space but cannot hit.
  try {
    db.prepare("DELETE FROM facts WHERE substr(key, 1, instr(key, ':')) != ?").run(`${ANALYZER_VERSION}:`);
  } catch { /* skipped this open */ }
  const read = db.prepare("SELECT json FROM facts WHERE key = ?");
  const write = db.prepare("INSERT OR REPLACE INTO facts (key, json) VALUES (?, ?)");
  const del = db.prepare("DELETE FROM facts WHERE key = ?");
  let closed = false;
  let degradedReason: string | undefined;
  return {
    get(blobSha, path) {
      if (closed) throw new Error("cache is closed");
      const key = keyOf(blobSha, path);
      let row: { json: string } | undefined;
      try {
        row = read.get(key) as { json: string } | undefined;
      } catch {
        return undefined; // locked past the timeout: treat as a miss, the analysis still works
      }
      if (!row) return undefined;
      try {
        return JSON.parse(row.json) as ParseResult;
      } catch {
        try { del.run(key); } catch { /* row stays, still reported as a miss */ }
        return undefined;
      }
    },
    set(blobSha, path, facts) {
      if (closed) throw new Error("cache is closed");
      if (degradedReason !== undefined) return;
      const key = keyOf(blobSha, path);
      const json = JSON.stringify(facts);
      for (let attempt = 0; ; attempt++) {
        try {
          write.run(key, json);
          return;
        } catch (e) {
          if (attempt < RETRIES) {
            sleepMs(10 * (attempt + 1));
            continue;
          }
          degradedReason = `cache write failed: ${e instanceof Error ? e.message : String(e)}`;
          return;
        }
      }
    },
    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
    degraded: () => degradedReason,
  };
}
