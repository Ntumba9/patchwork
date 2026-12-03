# Reconstruction note

Three engine source files were missing from the repository copy this work started from. They were lost when the project was uploaded to GitHub through a browser, and the original machine, with its full commit history, no longer exists.

Rebuilt files:

- `packages/engine/src/types.ts` (shared fact and result types, `ANALYZER_VERSION`)
- `packages/engine/src/tests.ts` (`discoverTests`, `mapTests`)
- `packages/engine/src/select.ts` (`selectTests`, `selectFromRun`)

They were written again from how the rest of the code, the 144 engine tests, the CLI, the benchmarks, `ARCHITECTURE.md` and ADR 0008 use them. They are not the original code.

What was checked afterwards:

- The build, type check and all tests pass: 144 engine tests and 9 CLI tests.
- `bench/accuracy.mjs` was re-run from scratch with the same seeds (6 seeds, 5 mutations per language). The counts match the earlier published run exactly: dependency detection 793 and 941 true positives with no errors, impact precision 0.8856 (Python) and 0.8302 (TypeScript) with recall 1.00, test selection 112 and 101 true positives with no false positives or misses. That run was stored in `bench/results/accuracy.reconstructed.json`; it was later superseded by the post-classification re-measurement in `bench/results/accuracy.json` (see docs/BENCHMARKS.md) and removed.
- Matching numbers on a synthetic benchmark show the reconstruction behaves the same on those scenarios. They do not prove it matches the original on every input. Rules that the old tests do not pin down, such as exact reason priority when a test file is selected for several reasons, may differ.

The git history here starts with a single import commit. The earlier history is not available.
