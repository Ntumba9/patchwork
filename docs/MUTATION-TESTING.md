# Mutation-testing validation of test selection

`bench/mutation.mjs` validates that the tests PATCHWORK selects are the tests that actually fail. It applies real
semantic mutations to a repository, runs the recommended tests, runs the full suite, and compares.

```
node bench/mutation.mjs [--seeds 3] [--mutations 6] [--lang python,typescript] [--out bench/results/mutation.json]
```

## Method

1. A deterministic generator (seeded RNG) builds a small repository per language: 20 modules, each computing a
   function over earlier modules, so dependencies are real and transitive. 75 percent of modules have a test; the
   rest are uncovered on purpose. Python tests are `unittest.TestCase` classes; TypeScript tests are vitest files.
   The generator computes the exact expected values, and the unmutated full suite must pass before any trial runs.
2. One mutation is applied per trial and committed: negate the constant in a return statement (`+ K` to `- K`), or
   bump it (`+ K` to `+ K+1`). Both change observable behaviour wherever the function is covered.
3. `selectTests(base, head)` runs exactly as in production. When it recommends a targeted run, only the selected
   tests run (per test case for Python, per file for TypeScript, because TypeScript selection is file-level). When
   it recommends the full suite, the full suite is the selected set.
4. The full suite also runs. Detection is the runner's exit code (`python3 -m unittest`, `vitest run`).

## What the metrics mean

- A mutation the full suite does not catch is NOT counted against selection. It is either an equivalent mutant or a
  genuine gap in the repository's own tests, and the framework cannot tell which. These are reported as
  `notKilledByFullSuite` with examples. In the generated corpus they are the deliberately uncovered modules.
- `detectionRate = caughtBySelected / killedByFullSuite`, over mutations the full suite demonstrably catches. A rate
  of 1 is reported only because it was measured that way on this corpus; it says nothing beyond it.
- `missedBySelected` lists every missed regression with the mutation, the selection size and the recommendation.

## Measured results

Current committed run (`bench/results/mutation.json`, 3 seeds x 6 mutations per language, 20-module repos):

| Language | Mutations | Killed by full suite | Caught by selected | Missed | Detection rate |
| --- | --- | --- | --- | --- | --- |
| Python (per-test selection) | 18 | 13 | 13 | 0 | 1.00 |
| TypeScript (per-file selection) | 18 | 13 | 13 | 0 | 1.00 |

## Limits

- The corpus is generated and structurally simple: a layered module graph with exact arithmetic assertions. Real
  repositories have weaker oracles, shared fixtures, global state and flaky tests. A perfect rate here does not
  transfer to them. Running the framework against real repositories needs their test suites to pass cleanly twice
  per mutation, which has not been set up.
- Two mutation operators, both arithmetic. They exercise the selection pipeline end to end but do not approximate
  the variety of real faults.
- Detection is the runner's exit code. A test suite that fails for an unrelated reason (environment, flakiness)
  would be misread as a kill; the generated suites are deterministic, so this does not arise here.
- TypeScript selection is file-level, so a "caught" verdict means the right file ran, not that a specific `it`
  block was isolated. Python selection is per test case and is exercised as such.
- One run per mutation, no repetitions. The generated tests are deterministic, so repetition adds nothing here.
