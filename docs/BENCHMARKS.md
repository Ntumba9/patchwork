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

`bench/perf.mjs` runs the CLI as a subprocess and the engine API in-process. Full methodology and raw
numbers are in `bench/results/perf.json`; every figure below was measured in one benchmark run on this
machine (node version and CPU count are recorded in the JSON). Nothing is carried over from older runs.

Protocol: 5 repetitions per CLI scenario unless a result record says otherwise; median and nearest-rank
p95 reported (with 5 repetitions p95 is close to the max); peak RSS is the largest `ru_maxrss` of the node
child across repetitions; the warm-cache scenario fills the cache once before the measured repetitions and
cold-cache deletes it before each one. Stage timings are single in-process API calls, so they carry more
noise than the CLI medians.

| Repository | Files | `assess` no cache, median (p95) | `assess` cold cache, median | `assess` warm cache, median | Peak RSS |
| --- | --- | --- | --- | --- | --- |
| express (MIT, depth-40 clone, HEAD~10..HEAD) | 216 | 4036 ms (4070) | 3942 ms | 3681 ms | 480 MB |
| generated, 200 modules | 250 | 2095 ms (2140) | 2046 ms | 1957 ms | 399 MB |
| generated, 1000 modules | 1250 | 3067 ms (3200) | 3038 ms | 2718 ms | 446 MB |

Stage timings (single in-process run, milliseconds):

| Repository | Snapshot | Graph construction | Impact analysis | Test selection | Cache hit rate, warm |
| --- | --- | --- | --- | --- | --- |
| express | 460 | 1718 | 2725 | 2508 | 1.00 (142/142) |
| generated, 200 modules | 126 | 919 | 1225 | 1187 | 1.00 (250/250) |
| generated, 1000 modules | 331 | 1379 | 1848 | 1826 | 1.00 (1250/1250) |

Concurrent analysis, in-process (wall time of 4 concurrent `assess` calls versus 1, same repository):

| Repository | 1 call | 4 concurrent | Slowdown |
| --- | --- | --- | --- |
| express | 2681 ms | 11511 ms | 4.3x |
| generated, 200 modules | 1152 ms | 5872 ms | 5.1x |
| generated, 1000 modules | 1755 ms | 8606 ms | 4.9x |

Findings, stated plainly:

- **A warm facts cache saves only about 10 percent at these sizes.** Parsing is a small share of a run;
  type-aware resolution and graph construction dominate. The cache helps most where parsing dominates,
  which these targets do not show.
- **In-process concurrency makes runs slower, not faster.** Four concurrent `assess` calls take 4 to 5
  times the wall time of one, worse than running them sequentially. The likely cause is main-thread
  parsing and type-checker contention (a hypothesis, not measured separately). Run analyses in separate
  processes if you need parallelism.
- **The warm-cache hit rate is 1.00 on an unchanged snapshot.** Expected: keys are content-addressed, so
  an unchanged tree cannot miss. This says nothing about hit rates across real development history.
- The express window (HEAD~10..HEAD) produced **zero impacts** (the measured range touched no source
  behaviour), so its impact and selection timings are mostly pipeline overhead, not traversal.
- zod (746 files) was attempted as a second real repository but exceeds the practical per-run time in this
  environment; no zod numbers are published here rather than publishing a single-run figure. The script
  accepts any repository path: `node bench/perf.mjs <path> --reps 5`.
- The previous performance table (express, flask, zod, generated up to 12500 files) was measured before
  type-aware resolution existed, with one run per cell, on a different machine. It is superseded by this
  table and preserved in git history.
- The generated repositories are synthetic (linear plus skip dependencies) and change one root file, so
  the blast radius is small. A change with a very large blast radius has not been timed separately.
- No repository larger than 1250 files was measured in this run. The server and any web interface were
  not load tested.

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

## Profile on a real repository (unjs/ufo)

Measured on 2 CPUs, Node 22, ufo pinned at f06c800 (39 files in the tree), range HEAD~10..HEAD, 3 repetitions. Raw output: `bench/real/results/perf-ufo.json`. Stage split: `node bench/profile-stages.mjs <repo>`.

| Measurement | Result |
| --- | --- |
| `assess`, no cache, median | 2471 ms, peak RSS 422 MB |
| `assess`, warm cache, median | 2371 ms, peak RSS 424 MB |
| Snapshot | about 150 ms |
| Graph, type checker on | about 1150 ms, of which type resolution about 820 ms |
| Graph, type checker off | about 11 ms |
| 4 concurrent `assess` vs 1 | 7118 ms vs 1396 ms |

Findings:

- The TypeScript checker is about 70 percent of graph construction, even on a 39-file repository. Without it the graph takes about 11 ms.
- The facts cache hit rate was 100 percent when warm, but it saved only about 100 ms (4 percent), because the cost is the type pass and test selection, which the cache does not cover. A warm cache is not a meaningful speedup on this repository.
- Four concurrent analyses took about 5 times as long as one, on 2 CPUs: no gain from concurrency here.
- Peak RSS of about 420 MB for a 39-file repository is mostly the checker and Node baseline. This was not broken down further.
- Not done: a larger real repository profile (the earlier zod measurements predate type resolution), a CPU profile inside the checker, and any optimisation. An incremental graph and caching type results are the obvious candidates, and neither is implemented.
