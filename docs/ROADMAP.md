# Roadmap

| Phase | Scope | Status |
|---|---|---|
| 0 | Technical investigation and specification | done |
| 1 | Repository ingestion, git diff analysis, source parsing | done |
| 2 | Symbol resolution, dependency graph, cycles, unresolved imports, caching | done |
| 3 | Change impact analysis with evidence | done |
| 4 | Test discovery, mapping and selection | done |
| 5 | Breaking change detection, deterministic risk scoring | done |
| 6 | GitHub integration (webhooks, pull request comments) | client and webhook server built and tested locally against simulated payloads; not verified against github.com (needs a registered App and a live installation) |
| 7 | Developer interface | done as a local server; no Postgres, no auth, no multi-user |
| 8 | Performance, security, accuracy and failure validation | done, see BENCHMARKS.md |
| 9 | Release preparation | done for what exists: deployment notes, pinned toolchain versions, verify script, demonstration repository, CI workflow, MIT license. No container files and no hosted deployment |
