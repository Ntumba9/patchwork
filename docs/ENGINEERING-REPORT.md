# Engineering report: refinement round of December 2026

This report covers the nine-phase refinement of PATCHWORK. It distinguishes what existed, what changed,
what is proven by tests, and what remains unproven. Nothing here is claimed on the basis of code existing
alone; every claim names the test or benchmark that backs it, or is marked as untested.

## Provenance caveat, stated first

The original development environment was lost before this round started. The GitHub copy of the repository
was a flat export missing three files (`packages/engine/src/types.ts`, `packages/engine/src/tests.ts`,
`packages/engine/src/select.ts`). Those three were reconstructed from the contracts visible in the rest of
the codebase, the build and the full test suite were brought back to green, and the accuracy benchmark was
re-measured from scratch rather than carried over. The reconstruction is documented in
docs/RECONSTRUCTION.md and committed as 9df00ec. There is no pre-import git history; the local repository
starts at the import commit 6f268d2. Behaviour of the reconstructed files is covered by the test suite but
cannot be diffed against the originals.

## What was already implemented

At the start of the round (post-reconstruction baseline):

- Snapshot analysis straight from the Git object database (`packages/engine/src/analyze.ts`, `git.ts`).
- TypeScript/JavaScript and Python parsing with symbols, imports, exports and line spans
  (`packages/engine/src/adapters/`, the `packages/engine/python/ast_helper.py` helper invoked
  through `adapters/python.ts`).
- Symbol-level diff between revisions (`diff.ts`).
- Import resolution and dependency graph with per-edge confidence, rule name and evidence
  (`resolve-ts.ts`, `resolve-py.ts`, `build-graph.ts`, `graph.ts`).
- Impact analysis with explaining paths (`impact.ts`).
- Test discovery and mapping for JS and Python test frameworks (`tests.ts`, reconstructed).
- Test selection with reasons and uncovered-change reporting (`select.ts`, reconstructed).
- Breaking-change detection by named rules (`breaking.ts`) and factor-based risk scoring (`risk.ts`).
- CLI (`packages/cli/src/main.ts`) and a local web interface with a JSON API
  (`packages/cli/src/server.ts`, `page.ts`).
- SQLite facts cache keyed by blob hash (`cache.ts`).
- GitHub webhook payload parsing and comment rendering, no network client
  (`packages/engine/src/github.ts`).
- Accuracy, risk-distribution and single-run performance benchmarks (`bench/`).

## What changed, per phase

### Phase 1: impact precision (commit 5ac8155)

- Every impact now carries a classification (`direct_reference`, `transitive_reference`,
  `import_dependency`, `structural_dependency`, `uncertain_dependency`), a status (`confirmed`,
  `uncertain`, `import-only`, `type-only`), a status reason, a plain-language explanation, source
  evidence with line numbers, and the dependency chain as structured steps (`impact.ts`).
- Unused imports and type-only uses are separated out and no longer counted as affected.
- Precision regression tests added (`packages/engine/test/precision.test.ts`, `classify.test.ts`).
- Accuracy benchmark re-run after the change: synthetic-corpus precision went from 0.8856 to 1.00
  (Python) and 0.8302 to 1.00 (TypeScript). The corpus is small and synthetic; docs/BENCHMARKS.md says so.

### Phase 2: type-aware TypeScript method resolution (commit 8388760)

- New `packages/engine/src/type-resolve.ts`: an in-memory `ts.Program` uses the compiler's checker to
  resolve instance-method calls. Statically resolved calls are CONFIRMED; unions and overrides are
  INFERRED; `any`/`unknown` receivers fall back to name matching across at most 3 candidates; wide
  dispatch is capped at 5 targets.
- Wired into graph build, impact, selection and assessment; CLI flag `--no-types`. ADR: docs/adr/0011.
- Evidence: `packages/engine/test/types.test.ts`; accuracy counts unchanged (re-run, not copied).

### Phase 3: mutation-testing validation of test selection (commit 21a149f)

- New `bench/mutation.mjs` injects behaviour-changing mutations and checks whether the full suite kills
  them and whether the selected subset catches them. Documented in docs/MUTATION-TESTING.md.
- Committed run (bench/results/mutation.json): 18 mutations per language, 13 killed by the full suite,
  all 13 caught by the selected subset, 0 missed, catch rate 1.00. Corpus limits are documented; this
  validates selection on the synthetic corpus, not on real project history.

### Phase 4: GitHub App integration (commit c73a68a)

- New `packages/engine/src/github-app.ts`: app JWT, installation tokens, retries, review-comment upsert,
  neutral check runs.
- New `packages/cli/src/github-server.ts` (`patchwork github-serve`): HMAC verification before parsing,
  payload validation, delivery dedup, 202 with background analysis, fetch-commits to assess to comment
  and check pipeline.
- 19 tests including a locally simulated end-to-end (`packages/engine/test/github-app.test.ts`,
  `packages/cli/test/`). Never verified against github.com; docs/GITHUB-APP.md lists the exact remaining
  live steps.

### Phase 5: resource and security hardening (commits e2002bb, 4cd6fe9, b3dd713)

- Type resolution runs in a pooled worker thread with a 512 MB heap limit and a 60 s wall clock. The
  checker-OOM pathological repository now disables the pass with a recorded reason instead of killing the
  process (tested with a 128 MB worker limit).
- Cooperative cancellation: every public entry point accepts an `AbortSignal` checked between stages and
  rejects with `CancelledError`; the CLI has `--timeout-ms` and exits 3 on cancellation. Abort is
  stage-boundary cooperative; it does not interrupt the parser or the type worker mid-work.
- Repository-wide file-count limit: `maxFiles` option, default 20000 tree entries, CLI `--max-files`,
  refusing oversized repositories before parsing.
- docs/LIMITATIONS.md keeps the honest inventory of what exists and what does not.
- Evidence: `test/cancel.test.ts` (6 tests), worker-isolation tests in `test/types.test.ts`, maxFiles test
  in `test/analyze.test.ts`.

### Phase 6: cache reliability and concurrency (commit 32e8ab6)

- The SQLite cache moved from one long transaction (crash loses everything, concurrent writer fails with
  SQLITE_BUSY) to per-statement atomic writes in autocommit. An interrupted run keeps every completed
  write; no partial rows are possible.
- WAL, 5 s busy timeout and a bounded retry loop serialise concurrent writers. A writer that still cannot
  get through degrades to no-op, reports why via `degraded()` (the CLI prints a warning) and never fails
  the analysis.
- Self-healing: a corrupt JSON row is deleted and reported as a miss; a file that is not a database is
  renamed aside (`<file>.corrupt-<timestamp>`) and recreated; entries from a different analyser version
  are purged on open; `get`/`set` after `close` throw; `close` is idempotent.
- Evidence: 9 tests in `packages/engine/test/cache.test.ts` covering concurrent reads, concurrent
  writers, interrupted writes, corrupted entries, content-addressed invalidation, version change,
  recovery without close, simultaneous analyses sharing one file, and closed-handle misuse. Consistency
  guarantees documented in ARCHITECTURE.md.

### Phase 7: benchmark credibility (commit b059de8)

- `bench/perf.mjs` rewritten: 5 repetitions per scenario, median and nearest-rank p95, peak RSS through
  getrusage, per-stage timings (snapshot, graph construction, impact analysis, test selection) via
  in-process API calls, cache hit rate from real cache statistics, and a concurrency measure. The
  methodology is embedded in bench/results/perf.json.
- Measured on this machine and published in docs/BENCHMARKS.md: express (MIT, fresh depth-40 clone,
  HEAD~10..HEAD) and generated repositories of 200 and 1000 modules. Findings stated plainly:
  - A warm facts cache saves only about 10 percent at these sizes; type resolution and graph construction
    dominate, not parsing.
  - Four concurrent in-process `assess` calls take 4.3 to 5.1 times the wall time of one: in-process
    concurrency is slower than sequential. Parallelise by process.
  - Warm-cache hit rate is 1.00 on an unchanged snapshot, which is expected for content addressing and
    says nothing about real development history.
- zod (746 files) was attempted but exceeds the practical per-run time in this environment; no zod numbers
  are published rather than a single-run figure. The old pre-type-resolution single-run table is marked
  superseded and preserved in git history.

### Phase 8: developer investigation experience (commit cf13ee7)

- The existing `patchwork serve` interface was improved in place, not rebuilt. The impact tab now shows,
  per affected component: path and symbol, direct/indirect level, confidence, classification, status,
  can-break-users flag, depth, why-affected reason, status-assignment reason, the plain-language chain,
  evidence as clickable source links with line numbers, and a collapsible dependency chain with each
  edge's kind, resolution rule, confidence, use kind and source locations (`packages/cli/src/page.ts`).
- Changed file and symbol (Changed tab), recommended tests with per-test reasons and confidence (Tests
  tab) and source tracing already existed and are unchanged. Deep links via `#base=&head=&tab=` allow
  sharing an investigation view.
- Verified visually with a headless-Chrome screenshot against a live server; expanded-chain content
  verified in the rendered DOM.

### Phase 9: CI/CD and release readiness (commit 588c385)

- `.github/workflows/ci.yml`: install, verify (toolchain, build, typecheck, tests), lint, security audit
  of production dependencies, package validation (`npm pack --dry-run` both packages), benchmark smoke
  (generated 50 modules, 1 repetition). Authored and every step verified locally; the file itself was
  missing from the pushed repository and was restored in the pre-launch audit. It has never run on
  GitHub Actions.
- eslint set up (flat config, recommended rules); 6 real findings fixed; `npm run lint` is clean.
- MIT LICENSE added (Copyright (c) 2026 Ntumba Kalongo), consistent with the root package.json. The
  LICENSE file was missing from the pushed repository and was restored in the pre-launch audit.
- README status replaced with: "Local alpha: core analysis implemented; GitHub App integration and
  production deployment pending." plus an explicit statement that the GitHub App was tested against
  simulated payloads only and nothing is production-ready.
- npm distribution assessment added to docs/DEPLOYMENT.md: packages are publishable in shape, CLI and
  engine publish together, python3 remains a system requirement, publishing waits for live GitHub
  verification; no Docker, with the reason stated.

## Architectural decisions

- Type-checker resolution is optional and degradable: `--no-types`, file and byte caps, worker isolation,
  and automatic disable with a recorded reason on OOM. Recorded in docs/adr/0011.
- Cache writes are per-statement atomic rather than batched: correctness under interruption and
  concurrency was chosen over marginal write throughput.
- Cache failures degrade to uncached analysis with a surfaced warning, never to a failed run.
- Cancellation is cooperative at stage boundaries rather than preemptive: simpler to reason about, at the
  cost of not interrupting in-flight parser or checker work.
- The developer interface was extended, not rebuilt; investigation depth lives in the impact tab.

## New capabilities

- Type-aware instance-method resolution for TypeScript (`type-resolve.ts`).
- Impact classification, status, evidence and dependency chains, exposed in JSON, CLI and UI.
- Mutation-testing validation harness for test selection (`bench/mutation.mjs`).
- GitHub App client and webhook server (`github-app.ts`, `github-server.ts`), locally tested.
- Cooperative cancellation and overall deadlines (`--timeout-ms`), repository size limits
  (`--max-files`), heap-isolated type resolution.
- Concurrent-safe, self-healing facts cache.
- Repeatable benchmark protocol with median, p95, peak memory, stage timings and concurrency measurement.
- CI pipeline, linting, license, honest release status.

## Tests added

- `test/precision.test.ts`, `test/classify.test.ts` (Phase 1)
- `test/types.test.ts` (Phase 2, including worker isolation and OOM)
- mutation benchmark harness with committed results (Phase 3)
- `test/github-app.test.ts` plus CLI webhook tests (Phase 4, 19 tests)
- `test/cancel.test.ts` (Phase 5, 6 tests), maxFiles test in `test/analyze.test.ts`
- `test/cache.test.ts` (Phase 6, 9 tests)

## Tests executed and their actual results

- Engine suite: 204 of 204 passing across 18 files (about 73 s).
- CLI suite: 17 of 17 passing across 4 files.
- TypeScript build: clean. eslint: clean. `npm audit --omit=dev`: 0 vulnerabilities.
- `npm pack --dry-run` passes for both packages; benchmark smoke run passes.
- No test was skipped, deleted or softened during this round.

## Benchmark comparisons

- Accuracy (synthetic corpus, re-measured): precision 0.8856 to 1.00 (Python), 0.8302 to 1.00
  (TypeScript) after Phase 1. Small synthetic corpus; see docs/BENCHMARKS.md.
- Mutation validation (Phase 3, new measurement, no baseline): catch rate 1.00 over 13 killed mutations
  per language, 0 missed.
- Performance (Phase 7, new protocol, old figures superseded): see the tables in docs/BENCHMARKS.md and
  raw data in bench/results/perf.json. The old table is not comparable (different machine, single run,
  pre-type-resolution) and is preserved only in git history.

## Security improvements

- Checker OOM can no longer kill the host process (heap-limited worker).
- Webhook endpoint: HMAC verification before parsing, 1 MB body cap, loopback bind by default, no secret
  logging (pre-existing, re-documented in LIMITATIONS).
- Repository size limits refuse oversized inputs before parsing.
- Cache file poisoning (corrupt or garbage cache files) is handled without crashing.
- Production dependency audit in CI; 0 vulnerabilities at audit time.

## Remaining limitations

- No OS-level sandbox for the Python helper (rlimits only); a compromised helper script would run with
  user privileges.
- No overall memory budget for the main Node process; total repository bytes are not capped.
- Cancellation is stage-boundary cooperative; in-flight parser and checker work is not interrupted.
- Type resolution caps (1500 files, 12 MB source) disable the pass on very large repositories.
- In-process concurrent analyses are slower than sequential (measured, Phase 7); cause is hypothesised as
  main-thread and checker contention, not separately measured.
- Risk-score weights are uncalibrated; the score is an explained ordering, not a failure probability.
- Accuracy and mutation results come from a small synthetic corpus.

## Known technical debt

- The three reconstructed files cannot be diffed against the lost originals (docs/RECONSTRUCTION.md).
- Fixed: a deep-linked tab is now applied when the assessment finishes, and `<body data-state>` is `loading`, `ready` or `error`, so tests and automation can wait on it instead of a timer. Checked in headless Chrome against ufo for `tab=tests`, `tab=impact` and an invalid tab (falls back to summary).
- Type-worker startup is paid per in-process call; CLI runs pay it once per process.
- `packages/engine/test/fixture-py` is a local untracked fixture used for manual CLI checks.

## Features that still require live integration testing

- GitHub App end to end: app registration, webhook delivery, installation token exchange, comment upsert
  and check runs against github.com (exact steps in docs/GITHUB-APP.md).
- The CI workflow itself, on GitHub Actions.
- Actual npm publishing (only dry-run validation has been done).
- Performance on zod-scale real TypeScript repositories.

## Acceptance criteria

1. **More accurate and explainable impact analysis. COMPLETE.**
   `packages/engine/src/impact.ts`; evidence: `test/precision.test.ts`, `test/classify.test.ts`,
   `test/impact.test.ts`; re-measured synthetic precision 1.00 both languages (caveated in
   docs/BENCHMARKS.md); classification, evidence and chain visible in CLI JSON and the UI.
2. **Reliable resolution of statically identifiable TypeScript instance methods. COMPLETE, within
   documented bounds.** `packages/engine/src/type-resolve.ts`; evidence: `test/types.test.ts`;
   CONFIRMED only for statically resolved calls, INFERRED for unions/overrides, bounded fallback for
   any/unknown; docs/adr/0011 records the bounds.
3. **Independently validated regression-test selection. COMPLETE, within corpus limits.**
   `bench/mutation.mjs`, docs/MUTATION-TESTING.md, bench/results/mutation.json: 13/13 killed mutations
   caught, 0 missed, rate 1.00 on the synthetic corpus; corpus limits documented.
4. **Secure and functional GitHub integration, or clearly documented remaining integration requirements.
   COMPLETE via the second leg.** `packages/engine/src/github-app.ts`, `packages/cli/src/github-server.ts`;
   evidence: 19 tests including a locally simulated end-to-end; docs/GITHUB-APP.md lists the exact live
   steps that remain. Never verified against github.com.
5. **Protection against resource exhaustion and hostile repositories. PARTIALLY COMPLETE.** Exists and
   tested: git argument arrays with scrubbed environment and timeouts, isolated Python helper with
   rlimits, adversarial file suite, heap-limited type worker, cancellation, file-count and per-file byte
   limits. Missing: OS-level sandboxing of the Python helper, overall memory budget, total byte cap,
   preemptive cancellation. Inventory: docs/LIMITATIONS.md.
6. **Reliable cache behaviour under concurrent operations. COMPLETE.** `packages/engine/src/cache.ts`;
   evidence: `test/cache.test.ts` (9 tests covering every scenario the brief lists); guarantees in
   ARCHITECTURE.md.
7. **Reproducible performance benchmarks. COMPLETE.** `bench/perf.mjs`, bench/results/perf.json with the
   full methodology; docs/BENCHMARKS.md publishes only figures measured in the benchmark run and marks
   the old table superseded.
8. **A developer investigation experience that explains every impact decision. COMPLETE.**
   `packages/cli/src/page.ts`; every item the brief lists (changed file and symbol, affected component,
   relationship, direct/transitive, confidence, evidence, dependency chain, recommended tests with
   reasons) is rendered; verified with a headless-browser screenshot and DOM inspection against a live
   server.
9. **Automated CI validation. PARTIALLY COMPLETE.** `.github/workflows/ci.yml` plus eslint; every step
   (verify, lint, audit, pack validation, benchmark smoke) executed locally and passing; the workflow
   file was missing from the pushed repository (restored in the pre-launch audit) and has never run on
   GitHub Actions.
10. **Accurate documentation and release status. COMPLETE.** README carries the local-alpha status line
    and the simulated-payloads-only statement; docs/LIMITATIONS.md, docs/BENCHMARKS.md,
    docs/MUTATION-TESTING.md, docs/GITHUB-APP.md, docs/RECONSTRUCTION.md and docs/DEPLOYMENT.md state what
    is proven and what is not; MIT LICENSE matches the package metadata.
