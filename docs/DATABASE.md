# Database schema

The analysis cache is a single SQLite file, opened with `--cache <file>`. It uses Node's built-in `node:sqlite`, so there is no native dependency.

```sql
CREATE TABLE IF NOT EXISTS facts (
  key  TEXT PRIMARY KEY,   -- analyzer version, git blob SHA and path
  json TEXT NOT NULL       -- extracted symbols, imports, exports, references, tests, routes
);
```

- The key contains the analyzer version, so upgrading the analyzer invalidates old entries without a migration. Old rows are simply never read.
- Content is addressed by blob SHA, so the same file in two commits or two branches is parsed once.
- A row that fails to parse is treated as a miss and rewritten.
- The file uses WAL mode with `synchronous=NORMAL`. Concurrent writers from several processes are not tested.
- The history file written by `patchwork serve --history` is a JSON array and is not part of this schema.

The Postgres design for a multi-user server (installations, repositories, analyses, findings) is in the Phase 0 specification. It is not built, so there is no Postgres schema yet.
