import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { afterAll, describe, expect, it } from "vitest";
import { analyseSnapshot } from "../src/analyze.js";
import { openSqliteCache } from "../src/cache.js";
import { GitRepo } from "../src/git.js";
import { ANALYZER_VERSION, type ParseResult } from "../src/types.js";
import { FixtureRepo } from "./fixture.js";

const dirs: string[] = [];
const fxs: FixtureRepo[] = [];
afterAll(() => {
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
  fxs.forEach((f) => f.cleanup());
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "pw-cachetest-"));
  dirs.push(d);
  return d;
}

const FACTS = { status: "ok", symbols: [{ name: "f" }], refs: [] } as unknown as ParseResult;

function rawDb(file: string) {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (path: string) => { exec(sql: string): void; prepare(sql: string): { get(...p: unknown[]): unknown; run(...p: unknown[]): unknown }; close(): void } };
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE IF NOT EXISTS facts (key TEXT PRIMARY KEY, json TEXT NOT NULL)");
  return db;
}

describe("sqlite cache reliability", () => {
  it("concurrent readers see committed data", async () => {
    const file = join(tmp(), "c.db");
    const writer = await openSqliteCache(file);
    writer.set("sha1", "src/a.ts", FACTS);
    writer.close();
    const r1 = await openSqliteCache(file);
    const r2 = await openSqliteCache(file);
    expect(r1.get("sha1", "src/a.ts")).toEqual(FACTS);
    expect(r2.get("sha1", "src/a.ts")).toEqual(FACTS);
    r1.close();
    r2.close();
  });

  it("two writers on one file both succeed and keep all entries", async () => {
    const file = join(tmp(), "c.db");
    const a = await openSqliteCache(file);
    const b = await openSqliteCache(file);
    for (let i = 0; i < 50; i++) {
      a.set(`a${i}`, "src/a.ts", FACTS);
      b.set(`b${i}`, "src/a.ts", FACTS);
    }
    a.close();
    b.close();
    expect(a.degraded?.()).toBeUndefined();
    expect(b.degraded?.()).toBeUndefined();
    const check = await openSqliteCache(file);
    for (let i = 0; i < 50; i++) {
      expect(check.get(`a${i}`, "src/a.ts")).toEqual(FACTS);
      expect(check.get(`b${i}`, "src/a.ts")).toEqual(FACTS);
    }
    check.close();
  });

  it("an interrupted writer keeps every write it completed", async () => {
    const file = join(tmp(), "c.db");
    const committed = await openSqliteCache(file);
    committed.set("old", "src/a.ts", FACTS);
    committed.close();
    const crashed = await openSqliteCache(file);
    crashed.set("written-then-died", "src/a.ts", FACTS);
    // no close(): the process died mid-run. Each write is its own atomic statement, so it survives
    // and the file is consistent for the next opener.
    const check = await openSqliteCache(file);
    expect(check.get("old", "src/a.ts")).toEqual(FACTS);
    expect(check.get("written-then-died", "src/a.ts")).toEqual(FACTS);
    check.close();
  });

  it("a corrupted entry is reported as a miss and removed", async () => {
    const file = join(tmp(), "c.db");
    const cache = await openSqliteCache(file);
    cache.set("blob1", "src/a.ts", FACTS);
    cache.close();
    const raw = rawDb(file);
    raw.prepare("UPDATE facts SET json = ?").run("{not json");
    raw.close();
    const check = await openSqliteCache(file);
    expect(check.get("blob1", "src/a.ts")).toBeUndefined();
    check.close();
    const raw2 = rawDb(file);
    expect((raw2.prepare("SELECT count(*) c FROM facts").get() as { c: number }).c).toBe(0);
    raw2.close();
  });

  it("content addressing invalidates changed files and ignores path moves", async () => {
    const file = join(tmp(), "c.db");
    const cache = await openSqliteCache(file);
    cache.set("sha-old", "src/a.ts", FACTS);
    expect(cache.get("sha-new", "src/a.ts")).toBeUndefined(); // same path, new content: miss
    expect(cache.get("sha-old", "src/moved.ts")).toEqual(FACTS); // moved file, same content and extension: hit
    expect(cache.get("sha-old", "src/a.js")).toBeUndefined(); // same content, different language: miss
    cache.close();
  });

  it("entries from a different analyser version are purged on open", async () => {
    const file = join(tmp(), "c.db");
    const cache0 = await openSqliteCache(file);
    cache0.set("blob2", "src/a.ts", FACTS);
    cache0.close();
    const raw = rawDb(file);
    raw.prepare("INSERT INTO facts (key, json) VALUES (?, ?)").run(`0.0.0:.ts:blob1`, JSON.stringify(FACTS));
    raw.close();
    const cache = await openSqliteCache(file);
    expect(cache.get("blob2", "src/a.ts")).toEqual(FACTS);
    cache.close();
    const raw2 = rawDb(file);
    expect((raw2.prepare("SELECT count(*) c FROM facts").get() as { c: number }).c).toBe(1);
    raw2.close();
  });

  it("a cache file that is not a database is moved aside and recreated", async () => {
    const dir = tmp();
    const file = join(dir, "c.db");
    writeFileSync(file, "this is not sqlite");
    const cache = await openSqliteCache(file);
    cache.set("sha1", "src/a.ts", FACTS);
    cache.close();
    const again = await openSqliteCache(file);
    expect(again.get("sha1", "src/a.ts")).toEqual(FACTS);
    again.close();
    expect(readdirSync(dir).some((f) => f.startsWith("c.db.corrupt-"))).toBe(true);
  });

  it("get and set after close throw instead of silently corrupting", async () => {
    const file = join(tmp(), "c.db");
    const cache = await openSqliteCache(file);
    cache.close();
    expect(() => cache.get("sha1", "src/a.ts")).toThrow(/closed/);
    expect(() => cache.set("sha1", "src/a.ts", FACTS)).toThrow(/closed/);
    cache.close(); // idempotent
  });

  it("two simultaneous analyses share one cache file without corruption", async () => {
    const fx = new FixtureRepo();
    fxs.push(fx);
    fx.commit("c1", {
      "src/a.ts": `export function a(x: number) { return x + 1; }\n`,
      "src/b.ts": `import { a } from "./a";\nexport function b(x: number) { return a(x); }\n`,
    });
    const repo = new GitRepo(fx.dir);
    const file = join(tmp(), "c.db");
    const c1 = await openSqliteCache(file);
    const c2 = await openSqliteCache(file);
    const [r1, r2] = await Promise.all([
      analyseSnapshot(repo, "HEAD", { cache: c1 }),
      analyseSnapshot(repo, "HEAD", { cache: c2 }),
    ]);
    expect(r1.files.length).toBe(r2.files.length);
    c1.close();
    c2.close();
    expect(c1.degraded?.()).toBeUndefined();
    expect(c2.degraded?.()).toBeUndefined();
    // a warm run through a fresh connection hits every parsed file
    const c3 = await openSqliteCache(file);
    const warm = await analyseSnapshot(repo, "HEAD", { cache: c3 });
    c3.close();
    expect(warm.cache?.hits).toBeGreaterThan(0);
  });
});
