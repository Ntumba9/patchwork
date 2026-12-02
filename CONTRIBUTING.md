# Contributing

## Setup

Node 22 or newer, git 2.34 or newer, Python 3.10 or newer.

```
npm install
npm run build
npm test
```

## Rules

- No claim without a test. A new rule, adapter or heuristic needs a fixture test that fails without it.
- Over-reporting is the accepted error. A change that can make the tool miss an affected test needs a very good reason and a benchmark run.
- Heuristics are named and documented in `docs/LIMITATIONS.md`. If you add one, add its blind spot there.
- Do not execute analysed code. Do not pass repository-controlled strings to a shell.
- Bump `ANALYZER_VERSION` in `packages/engine/src/types.ts` whenever extracted facts change, so cached facts are not reused.
- Record significant design decisions as an ADR in `docs/adr/`.
- Docs are plain prose. No marketing language, no placeholder numbers.

## Workflow

1. Write the failing test.
2. Fix it.
3. Run `npm test` and `npm run typecheck`.
4. If extraction or impact logic changed, run `node bench/accuracy.mjs` and commit the new `bench/results/accuracy.json` when numbers move.
5. Keep commits small, with a message that says what changed and why.
