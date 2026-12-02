# Benchmarks

Everything here is produced by scripts in `bench/` and the raw output is in `bench/results/`. Numbers were measured on a 2 CPU sandbox with Node 22 and Python 3.10, analyzer version 0.5.3 (accuracy figures re-measured after the impact classification change). Treat them as a record of one environment, not a promise.

Reproduce:

```
npm run build
node bench/accuracy.mjs --seeds 6 --mutations 5
node bench/perf.mjs <repo>... --generated 2000
node bench/perf.mjs --generated 10000 --out bench/results/perf-large.json
node bench/risk-distribution.mjs <repo>...
```

## Accuracy

`bench/accuracy.mjs` generates repositories with known structure. Each has 40 modules and 25 test files. Modules import 1 to 4 earlier modules, in several styles, and call about 60 percent of what they import. The rest are imported and never called, so the engine has to tell the two apart.

- Python styles: `from pkg.m import f`, `import pkg.m as x`, relative imports, `from pkg import m`.
- TypeScript styles: named, namespace, aliased with a `.js` suffix, through a re-exporting `index.ts`, and CommonJS `require`.
- A mutation changes one constant in one module. 6 seeds and 5 mutations each give 30 mutations per language.

Ground truth:

- Dependencies: the import statements the generator wrote.
- Impact: the modules whose computed value depends on the mutated one, from the generator's call graph.
- Python tests: the tests that actually fail when run after the mutation. Python test files are executed with `unittest`, so this is observed, not derived.
- TypeScript tests: derived from the call graph. They are not executed.

| Measure | Python | TypeScript |
| --- | --- | --- |
| Dependency detection precision / recall | 1.00 / 1.00 (793 edges) | 1.00 / 1.00 (941 edges) |
| Impact precision / recall | 1.00 / 1.00 (209 tp, 0 fp) | 1.00 / 1.00 (220 tp, 0 fp) |
| Test selection precision / recall | 1.00 / 1.00 | 1.00 / 1.00 |
| Mutations where an affected test was missed | 0 of 30 | 0 of 30 |
| Test files skipped | 85.1 percent | 86.5 percent |

How to read this:

- The repositories are synthetic and regular. Perfect dependency detection here says the resolver handles these constructs. It says nothing about real code with aliases, generated files or dynamic loading.
- Before the classification change, impact precision was 0.8856 (Python) and 0.8302 (TypeScript), recall 1.00. Every false positive was a module that imports a function and never calls it. Such a file is now listed as `import-only` and is not counted as affected, so precision is 1.00 here. This is a statement about the generator: it contains exactly one kind of false positive, and that kind is now handled. It is not evidence of 1.00 precision on real code. Real repositories have other false-positive sources (type-only users, inherited members, dynamic use) that this benchmark does not contain. Those are covered by targeted tests in `packages/engine/test/precision.test.ts`, not by this benchmark.
- The first run of this benchmark on TypeScript had impact recall 0.68 and missed an affected test in 6 of 30 mutations. The cause was a real bug: `const { f } = require("./m")` created a local symbol that shadowed the import binding. It is fixed and covered by regression tests. The benchmark found it, not a review.
- Not measured: Python repositories using decorators, metaclasses or `importlib`, TypeScript path aliases, monorepo package imports, and dynamic imports inside functions (a known gap, see LIMITATIONS).

## Mutation validation of test selection

`bench/mutation.mjs` applies real semantic mutations to generated repositories, runs the selected tests and the full suite, and compares. Methodology and limits are in `docs/MUTATION-TESTING.md`; raw output in `bench/results/mutation.json`. Committed run (3 seeds x 6 mutations, 20-module repos):

| Language | Mutations | Killed by full suite | Caught by selected | Missed | Detection rate |
| --- | --- | --- | --- | --- | --- |
| Python (per-test selection) | 18 | 13 | 13 | 0 | 1.00 |
| TypeScript (per-file selection) | 18 | 13 | 13 | 0 | 1.00 |

Only mutations the full suite catches count toward the rate. The 5 uncaught mutations per language hit deliberately uncovered modules and are reported separately. The corpus is simple generated code; the rate is demonstrated on it and does not claim more.

## Type-aware member resolution

`buildGraph` resolves TypeScript instance calls with the type checker (ADR 0011). Measured cost of the resolution pass alone on generated repositories, same machine as above:

| Repository | Files | Resolution | Result |
| --- | --- | --- | --- |
| module chain with one call per file | 50 | 575 ms (first program, includes parsing the compiler's lib files) | 49 of 49 calls confirmed |
| module chain with one call per file | 200 | 369 ms | 199 of 199 calls confirmed |
| override chain, every class overrides `m` | 800 | 2064 ms | 799 confirmed, 794 wide dispatches (fan-out cap 5) instead of 319,600 inferred edges |

Accuracy counts on the synthetic corpus above are unchanged by the pass. The performance table below predates type resolution, so its `assess` cells do not include it; the benchmark phase of this refinement re-measures them.

## Performance

`bench/perf.mjs` runs the CLI as a subprocess. Wall time includes node start-up. Memory is the peak resident set of the largest child process (the node process), read through `getrusage`. Repositories are shallow clones, so tree sizes are modest.

| Repository | Files in tree | `assess` cold | Peak RSS | `assess` warm cache | Peak RSS |
| --- | --- | --- | --- | --- | --- |
| express (30 commits) | 216 | 1.1 s | 152 MB | 0.8 s | 151 MB |
| flask (58 commits) | 236 | 1.2 s | 150 MB | 0.8 s | 144 MB |
| zod (30 commits) | 746 | 4.4 s | 276 MB | 2.2 s | 234 MB |
| generated, 2000 modules | 2500 | 1.5 s | 205 MB | 1.0 s | 196 MB |
| generated, 10000 modules | 12500 | 4.7 s | 459 MB | 2.8 s | 399 MB |

Window for the real repositories is HEAD~10..HEAD. The generated repositories change one root file, so the impact traversal is small. A change with a very large blast radius is slower and has not been timed separately.

Limits of this measurement: one run per cell, no repeats or confidence intervals, a 2 CPU machine, and no repository larger than 12500 files. The server and the web interface were not load tested.

## Risk score spread

`bench/risk-distribution.mjs` scores single-commit and five-commit windows over the recent history of the three repositories (75 windows).

The first version of the blast radius factor was `5 * log2(1 + impacted components)`, capped at 25. It reached the cap at 31 impacted components. In that version it was at the maximum in 36 percent of windows overall and 60 percent of the five-commit windows, and the five-commit median was 45. The factor is now `25 * sqrt(affected files / files in the repository)`, so it reaches 25 only when every file is affected. Results after the change:

| Window | Windows | LOW | MEDIUM | HIGH | CRITICAL | Median | P90 | Max | Blast radius at max |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 commit | 60 | 47 | 10 | 3 | 0 | 7 | 46 | 58 | 0% |
| 5 commits | 15 | 5 | 6 | 4 | 0 | 39 | 60 | 63 | 0% |

Findings:

- The factor no longer saturates, and the spread across levels is wider. The five-commit windows moved from 7 HIGH of 15 to 4.
- The dependency depth factor still reaches its cap (depth 6 or more) in 21 percent of windows overall and 33 percent of the five-commit windows. It has not been rescaled.
- No window reached CRITICAL. The public interface, database schema and dependency factors are zero in more than 80 percent of windows, because these repositories rarely change those things in 20 to 40 commits. Those factors are therefore barely exercised by this data.
- **The weights are still not calibrated.** Calibration needs outcome data: which changes caused a failure. These repositories have none, and inventing it would be a fake metric. The score is an explained ordering of change size and exposure. It is not a probability of failure. The rescale improves the ordering. It does not make the thresholds meaningful.
