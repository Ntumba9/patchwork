# Testing strategy

Run everything with `npm test`. The engine suite uses vitest and builds real git repositories in temporary directories, so tests exercise the same git and parser paths as production.

| Layer | Where | What it checks |
| --- | --- | --- |
| Unit | `packages/engine/test/graph-unit.test.ts` | graph edges, traversal, cycles, validation |
| Integration | `graph.test.ts`, `impact.test.ts`, `select.test.ts`, `assess.test.ts` | full pipeline on fixture repositories: resolution, impact with evidence chains, test selection and fallback, breaking-change rules, risk arithmetic, SQLAlchemy and route detection |
| Interface | `packages/cli/test/server.test.ts` | the JSON API and its error handling |
| GitHub layer | `github.test.ts` | payload parsing, signature check, idempotency ledger, comment rendering |
| Adversarial | `adversarial.test.ts` | syntax errors, binary files, deep nesting, huge files, circular and unresolved imports, odd file names, hostile revisions, repository-configured commands, no code execution |
| Regression | inside the files above | each bug found on a real repository or by the benchmark has a test: docstring false positives, namespace packages, declaration merging, CommonJS require bindings |
| Accuracy | `bench/accuracy.mjs` | precision and recall against generated ground truth, with Python tests really executed |
| Performance | `bench/perf.mjs` | wall time and peak memory |
| Real repositories | manual runs on express, flask and zod, with findings checked by hand against the diff | discovery counts compared with independent grep |

Rules the suite follows:

- No mocks of git or the parsers. Fixtures are real repositories.
- A reported bug is fixed together with a test that fails without the fix.
- Benchmarks print what they measured, including the bad numbers, and the results are committed.

Not covered: the SQLite cache across concurrent processes, Windows paths, and repositories over 12500 files.
