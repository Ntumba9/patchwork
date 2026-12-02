import { createRequire } from "node:module";
import { extensionOf } from "./classify.js";
import { ANALYZER_VERSION, type ParseResult } from "./types.js";

/** Per-file facts keyed by blob content, so unchanged files are never parsed twice. */
export interface FactsCache {
  get(blobSha: string, path: string): ParseResult | undefined;
  set(blobSha: string, path: string, facts: ParseResult): void;
  close(): void;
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
 */
export async function openSqliteCache(file: string): Promise<FactsCache> {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (path: string) => SqliteDatabase };
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; CREATE TABLE IF NOT EXISTS facts (key TEXT PRIMARY KEY, json TEXT NOT NULL)");
  const read = db.prepare("SELECT json FROM facts WHERE key = ?");
  const write = db.prepare("INSERT OR REPLACE INTO facts (key, json) VALUES (?, ?)");
  let open = false;
  return {
    get(blobSha, path) {
      const row = read.get(keyOf(blobSha, path)) as { json: string } | undefined;
      if (!row) return undefined;
      try {
        return JSON.parse(row.json) as ParseResult;
      } catch {
        return undefined;
      }
    },
    set(blobSha, path, facts) {
      if (!open) {
        db.exec("BEGIN");
        open = true;
      }
      write.run(keyOf(blobSha, path), JSON.stringify(facts));
    },
    close() {
      if (open) db.exec("COMMIT");
      db.close();
    },
  };
}
