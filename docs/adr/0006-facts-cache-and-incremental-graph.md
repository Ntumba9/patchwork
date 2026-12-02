# 0006: Cache parsed facts, rebuild the graph

Status: accepted

Decision: cache per-file facts keyed by analyzer version, extension and blob SHA. Rebuild the graph from facts on every run instead of patching it.

Measured on zod (517 source files): cold scan 1573 ms, warm scan 92 ms with 517 hits and no parsing. Graph build alone is about 260 ms, roughly 20 percent of a cold parse.

Why: parsing dominates, and the cache removes it. Patching a graph incrementally has to handle re-export chains, star exports and cycles, where one changed barrel file can change edges far away. At these sizes the full rebuild is cheap and cannot drift from a fresh build.

Reconsider if the graph build passes about a second on target repositories (phase 8 benchmarks).

Storage: SQLite through `node:sqlite` for the CLI (no native dependency). It is experimental in Node 22, so it is loaded lazily and the in-memory cache is the fallback. The server will use Postgres in a later phase.

Failed parses are never cached, so a fixed analyzer version re-attempts them.
