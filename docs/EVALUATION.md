# Real-repository evaluation

Synthetic benchmarks (docs/BENCHMARKS.md, docs/MUTATION-TESTING.md) show the engine does what its authors planted. This document describes the evaluation on real projects and real commits, what it can and cannot establish, and how to rerun it.

## Method (Python, pytest projects)

`bench/real/eval_python.py CASES.json OUT.json` takes a list of (repository, base commit, head commit) pairs from `bench/real/cases.json`, and for each pair:

1. Runs `patchwork select` on the pair and records the mode, the selected test files and the selected tests.
2. Checks out base and head in separate worktrees and runs the project's own test suite under coverage.py with `dynamic_context = test_function`, so each executed line is recorded against the test that executed it.
3. Computes the ground truth set: a test is **affected** if, at base, it executed a line the commit deleted or changed, or, at head, it executed a line the commit added or changed. Only non-test Python source files count. A changed line inside a multi-line statement is mapped to the statement's first line, which is how coverage.py records it.
4. Compares: false negatives are affected tests PATCHWORK did not select (by file and by test); false positives are selected tests that are not in the ground truth set.

## What the ground truth is, and is not

It is dynamic coverage of the commit's changed lines. It is **not** a failure ground truth: a test that executes changed code may still pass, and a test that never executes it cannot fail because of it. Treat "false positive" as "selected but did not execute the changed lines", which is a cost in test time, not an error in every case.

Known gaps, stated so the numbers are not over-read:

- Lines that run at import time (module-level code, class bodies, decorators, `__version__`) execute outside any test, so per-test coverage cannot say which tests they affect. Every test that imports the module is in fact affected. A commit that changes such a line is recorded as `coverage-partial` and its false-positive count must not be trusted.
- Coverage is line coverage. A removed line cannot be executed at head, so deletions are checked against the base run only.
- Tests that need services, network or optional dependencies are skipped in the sandbox, so they are absent from the ground truth.
- Commits that change only comments, annotations, docstrings or non-Python files yield an empty ground truth. They are recorded, not counted as correct.

Where ground truth cannot be established the record says `unverified` and the reason. No accuracy percentage is published from this suite: the case count is too small for one.

## Results so far

Project: pallets/click, tags 8.1.0 to 8.1.7, 16 commits that touch `src/` (pinned in `bench/real/cases.json`). Python 3.10, pytest 7.4.4. Raw records: `bench/real/results/`.

| Run | Commits | Fully verifiable | Import-time (partial) | Commits with a missed affected test |
| --- | --- | --- | --- | --- |
| before the fix below (`click-8.1-before-fix.json`) | 16 | not separated (harness predates the import-time check) | | 1 (7 tests missed) |
| after the fix (`click-8.1-after-fix.json`) | 16 | 4 | 12 | 0 |

Finding: commit 4cf7c6c changed `_is_incomplete_argument` in `click/shell_completion.py`. Seven tests in `tests/test_shell_completion.py` executed the changed line. PATCHWORK selected zero tests, because the tests reach the function through a dispatcher and module attribute access, which the graph does not follow, and the only edges from tests were import edges judged unused. The selection recorded the change as "uncovered" but still recommended a targeted run with nothing selected. Fixed in `select.ts` (step 5b): when a changed component has no counted test impact, the tests that directly import its file are selected by file, marked INFERRED, with the dependency chain as the reason; transitive importers are used only when no test imports the file. Regression test: `selects tests that import a file whose changed function no test reaches...` in `select.test.ts`.

Cost of the fix: on commits that change only module-level code, more tests are selected (up to the 18 test files that import click). For those commits the import-time caveat above applies: the broad selection is plausibly correct, but this suite cannot confirm it.

Only one project and one author's commit history have been evaluated so far. TypeScript projects, monorepos, path aliases and a second Python project are not yet covered. Results from click do not generalise.

### Second Python project: pallets/itsdangerous

10 commits that touch `src/` between 2.1.2 and 2.2.0 (297 tests, run with pytest 7.4.4 and freezegun, Python 3.10). Raw output: `bench/real/results/itsdangerous.json`. Result: 0 test files missed in 10 commits, and 0 individual tests missed. 4 commits had affected tests (15 to 31 tests, 2 to 3 files) and selection covered all of them; selection was broader than the ground truth by 0 to 2 files. Six commits changed no executed test code (typing, packaging, release housekeeping): 3 of them were handled by selecting nothing, 3 by recommending the full suite or extra files.

Caveats: every commit also changed lines that run at import time, so the coverage ground truth is partial for all 10 (as with click). The sample is small and the commits are mostly typing changes. This harness found a bug in itself: it compared test names as `Class.method` against bare function names, which reported 25 false misses on class-based tests. The comparison now uses the function name only; the click file-level numbers do not depend on that comparison, but its per-test numbers were produced before this fix and were not re-run.

## Method (TypeScript, vitest projects): real-code mutation

`bench/real/mutate_ts.mjs <repo> <out.json> --seed N --count K` applies seeded line-level mutations (flip `===`/`!==`, `&&`/`||`, `<`/`>`, bump a number) to real source files, commits each mutant on top of the pinned commit, runs the project's own vitest suite, and compares the failing test files with `patchwork select` (file level, and with `--fine-tests`). Ground truth here is a **failure** truth: a test file is affected when it fails on the mutant. Mutants the full suite does not detect are counted as `survived` and excluded from the comparison. The repository is reset after each mutant. Mutations are synthetic, the code and tests are real.

Limits: mutants are single-line operator edits, not realistic patches; only one project (unjs/ufo v1.6.4, 14 test files once the discovery fix is applied, small) has been run; ufo generates most of its test cases in loops, so PATCHWORK sees 37 test titles where vitest runs 489. The per-test comparison is therefore not meaningful for ufo (titles are computed), so the `--fine-tests` column in the raw results must not be read as accuracy. Only the file-level comparison is reported.

| Run | Mutants | Killed by full suite | Killed mutants with a failing test file not selected |
| --- | --- | --- | --- |
| before any fix, first 6 of seed 1 (`ufo-seed1-first6-before-fixes.json`) | 6 | 5 | 5 (selected 0 or 1 files) |
| after the import-resolution fix only (`ufo-seed1-after-resolver-fix.json`) | 12 | 10 | 2 |
| after all fixes below, seed 1 (`ufo-seed1.json`) | 12 | 10 | 0 |
| after all fixes, seed 2, mutants not used to derive any fix (`ufo-seed2.json`) | 12 | 9 | 0 |

Three defects were found and fixed this way, each with a regression test:

1. **Directory imports were unresolved.** ufo's tsconfig sets `module: ESNext` without `moduleResolution`, so TypeScript falls back to classic resolution and cannot resolve `"../src"` to `src/index.ts`. Every test file imported `"../src"`, so no test was linked to any code and PATCHWORK selected zero tests while still recommending a targeted run. Now a relative import that TypeScript cannot resolve is retried with extension and directory-index lookup (INFERRED, rule `relative-extension-or-index-fallback`).
2. **Tests with computed titles were not discovered.** `test(t.input.toString(), ...)` inside a loop was not recognised as a test call, so `test/encoding.test.ts` was not a test file at all and could never be selected. Any non-spread title is now accepted when the call has a callback.
3. **Class members were not followed to tests.** A change reached `$URL.get search` and the only test using `new $URL(...)` was not selected. Tests that use the class are now selected by file (INFERRED) when a changed or affected member is not reached by any test.

What this does not show: that PATCHWORK is safe on other projects. After three fixes the suite found nothing more on 21 killed mutants of one small project. Selection also became broader: median 6 test files per mutant, from 1 to 2 before fixes. Seed 2 was run after the fixes and is the only unbiased sample; 9 mutants is too few for a rate.

### Monorepo with path aliases: vuejs/pinia

Pinned at f9b05de. The repository is a pnpm monorepo: `packages/testing` imports `pinia` through a tsconfig `paths` alias that points at the `packages/pinia/src` directory. Baseline: 3 nuxt spec files fail before any mutation (recorded and excluded by the harness); the other 33 pass. Raw output: `bench/real/results/pinia-seed1.json`, `pinia-seed2.json`. Mutated `packages/pinia/src` only, vitest with coverage and typecheck switched off.

- 8 mutants (2 seeds x 4), 5 killed by the suite, 3 survived. 0 test files missed in the 5 killed mutants. In the first mutant, failing files included `packages/testing/src/*.spec.ts`, which reach the changed code only through the alias, so alias and directory-index resolution worked on this project.
- Selection is broad on pinia's core: median 227 of about 299 tests (22 files). Narrow for leaf code (mapHelpers: 1 file, 10 tests).
- The per-test metric shows 6 missed failing tests in one mutant. Those tests are in files that were selected; the titles are not enumerated statically (generated titles), so this is a naming artifact, as on ufo, not a missed file.
- This run found a real crash: when a typed change had a type-only dependant behind a value dependant, impact analysis threw `Cannot read properties of undefined (reading 'node')` and `select` failed. Fixed (a hidden-id filter had truncated the explanation chains), with a regression test that fails on the old code. A selection tool that crashes is worse than a broad one.

Caveats: 8 mutants; only `packages/pinia/src` was mutated; coverage-based ground truth was not used here; one project.

## Rerunning

```
npm ci && npm run build
python3 -m venv ~/venv && ~/venv/bin/pip install 'pytest==7.4.4' coverage
git clone https://github.com/pallets/click ~/corp/click
git clone https://github.com/unjs/ufo ~/corp/ufo && git -C ~/corp/ufo checkout f06c800d0c59f2a4a1b9ba65eb6cb61a84419be6 && (cd ~/corp/ufo && npm i --ignore-scripts)
node bench/real/mutate_ts.mjs ~/corp/ufo /tmp/ufo.json --seed 2 --count 12
python3 bench/real/eval_python.py bench/real/cases.json /tmp/out.json
```

`cases.json` refers to commits by short hash relative to the clone, so a full clone is needed. Runs take about 6 seconds per commit.

## Risk score: what can and cannot be said

The score has no outcome labels behind it. The real-repository work here (click commits, ufo mutants) measures test selection, not whether a change caused a failure, and a mutant killed by the test suite is not the same event as a production regression. Scoring 24 mutants against kill status would give a number that looks like calibration and is not, so it was not done. The weights and thresholds stay uncalibrated, as `docs/BENCHMARKS.md` already says. What is measured is the spread of scores over real history (see "Risk score spread"). Calibrating it needs a corpus of changes labelled by outcome, for example reverted commits or commits linked to a later fix, which is outstanding.

## Packaging check (run locally, not in CI)

`npm pack` of both packages, installed into an empty directory, then `patchwork assess` on ufo: works, and the tarball contains `python/ast_helper.py`. `npm audit --omit=dev` reports 0 vulnerabilities. The CI benchmark smoke command (`node bench/perf.mjs --generated 50 --reps 1`) exits 0 locally. The GitHub Actions workflow itself was not run (no CI runs were allowed), so its behaviour on the hosted runner is unverified.
