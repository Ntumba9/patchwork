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

## Rerunning

```
npm ci && npm run build
python3 -m venv ~/venv && ~/venv/bin/pip install 'pytest==7.4.4' coverage
git clone https://github.com/pallets/click ~/corp/click
python3 bench/real/eval_python.py bench/real/cases.json /tmp/out.json
```

`cases.json` refers to commits by short hash relative to the clone, so a full clone is needed. Runs take about 6 seconds per commit.
