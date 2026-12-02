# Scripts

- `verify.mjs` (`npm run verify`): checks Node, git and Python are present, then builds, typechecks and runs every test.
- `make-demo.mjs` (`npm run demo -- <dir>`): writes a small shop repository (TypeScript plus a Python model) with three tagged changes and refuses to write into a non-empty directory.

## Demonstration

```sh
npm ci && npm run build
npm run demo -- /tmp/shop-demo
node packages/cli/dist/main.js assess /tmp/shop-demo --base demo-base --head demo-safe
node packages/cli/dist/main.js assess /tmp/shop-demo --base demo-safe --head demo-breaking
node packages/cli/dist/main.js assess /tmp/shop-demo --base demo-breaking --head demo-schema
node packages/cli/dist/main.js serve /tmp/shop-demo
```

| Range | Change | Expected result |
|---|---|---|
| demo-base..demo-safe | internal rewrite of a price helper | LOW risk, no breaking findings, 2 of 4 test files |
| demo-safe..demo-breaking | required parameter added to `applyDiscount` | one HIGH `required_param_added` finding |
| demo-breaking..demo-schema | column dropped, required column added, route renamed | three HIGH findings (two schema, one removed endpoint) |

These expectations are asserted in `packages/cli/test/demo.test.ts`. The risk numbers are from uncalibrated weights; see docs/BENCHMARKS.md.
