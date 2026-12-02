# Roadmap

| Phase | Scope | Status |
|---|---|---|
| 0 | Technical investigation and specification | done |
| 1 | Repository ingestion, git diff analysis, source parsing | done |
| 2 | Symbol resolution, dependency graph, cycles, unresolved imports, caching | done |
| 3 | Change impact analysis with evidence | done |
| 4 | Test discovery, mapping and selection | done |
| 5 | Breaking change detection, deterministic risk scoring | done |
| 6 | GitHub integration (webhooks, pull request comments) | pure layer done and fixture-tested; live GitHub App and HTTP server not built (needs Phase 7 server and a registered App) |
| 7 | Developer interface | done as a local server; no Postgres, no auth, no multi-user |
| 8 | Performance, security, accuracy and failure validation | done, see BENCHMARKS.md |
| 9 | Release preparation | done for what exists: deployment notes, pinned toolchain versions, verify script, demonstration repository. No container files, no hosted deployment, no push to a remote |
