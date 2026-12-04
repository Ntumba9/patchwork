# PATCHWORK

[![ci](https://github.com/Ntumba9/patchwork/actions/workflows/ci.yml/badge.svg)](https://github.com/Ntumba9/patchwork/actions/workflows/ci.yml)

Change impact analysis and regression test selection from Git diffs. Deterministic static analysis. Repository code is never executed and no predictions come from trained models.

**Local alpha: core analysis implemented; GitHub App integration and production deployment pending.**

The engine, CLI, breaking-change detection, risk scoring, local web interface and JSON API (`patchwork serve`, see docs/API.md) work locally and are covered by tests. The GitHub App webhook endpoint and API client are implemented and tested against simulated payloads only; they have never been verified against github.com (see docs/GITHUB-APP.md). The Postgres-backed multi-user server is not built. Nothing here is production-ready. See [docs/ROADMAP.md](docs/ROADMAP.md) and [docs/LIMITATIONS.md](docs/LIMITATIONS.md).

## Screenshots

Taken from `patchwork serve` running on the demo repository from `npm run demo`. Each change is scored with the arithmetic shown, so you can see why it got that number.

![Change assessment with risk score and the arithmetic behind it](docs/screenshots/summary.png)

![Breaking change finding with the before and after source lines](docs/screenshots/breaking.png)

![Impacted components, each with the path that explains it](docs/screenshots/impact.png)

| Dark theme | Mobile |
| --- | --- |
| ![Dark theme](docs/screenshots/dark.png) | ![Mobile layout](docs/screenshots/mobile.png) |

## Results

On generated repositories with known structure, the engine found every planted dependency and missed no affected test (0 of 30 mutations per language, Python and TypeScript). Those repositories are regular and synthetic, so this shows the resolver handles the constructs it was built for, not how it does on messy real code. The real-repository evaluation is smaller and reported with its gaps. Methods, numbers and caveats are in [docs/BENCHMARKS.md](docs/BENCHMARKS.md), [docs/MUTATION-TESTING.md](docs/MUTATION-TESTING.md) and [docs/EVALUATION.md](docs/EVALUATION.md). Risk weights are expert guesses, not calibrated on failure data.

## What works today

- Read a repository at any commit straight from the Git object database. No checkout.
- Classify files and detect language (TypeScript, JavaScript, Python).
- Parse source and extract symbols (functions, classes, methods, interfaces, types, enums, variables), imports (static, dynamic, `require`, re-exports) and exports, each with line spans.
- Compare two revisions: changed files, hunks, and symbol-level changes (added, deleted, modified, signature changed). Formatting, comment, docstring and semicolon-only edits are not reported as modifications.
- Resolve imports to files and symbols (tsconfig paths, workspace packages, re-export chains, Python packages and relative imports) and build a dependency graph. Each edge has a confidence level, a rule name and source evidence. Unresolvable imports are listed with the reason.
- Find runtime import cycles and print dependency chains.
- Cache parsed facts by blob hash in SQLite so unchanged files are not parsed again.
- Analyse the impact of a change: which components are directly and indirectly affected, which changes can break their users, and the chain of imports and references that explains each result. Added and removed imports, dependency changes and the things the analysis cannot see are listed too.
- Discover tests (Jest, Vitest, Mocha, node:test, Playwright style calls; pytest and unittest) and map them to the code they use.
- Select the tests a change needs, with the dependency chain that justifies each one, a list of changed code that no test reaches, and a recommendation to run the full suite when the analysis cannot be trusted for that change.
- Detect breaking changes by named rules (removed or renamed exports, changed parameters, interface shape, dependency major bumps, destructive schema changes, removed or changed endpoints, SQLAlchemy model changes) with severity, dependants, evidence and verification steps.
- Score risk from named factors. Every point is traceable in the report.
- Track analysis completeness. A file that fails to parse is recorded with the reason and never aborts the run.

## Try it

```sh
npm install
npm run build
node packages/cli/dist/main.js scan path/to/repo --rev HEAD
node packages/cli/dist/main.js diff path/to/repo --base HEAD~5 --head HEAD
node packages/cli/dist/main.js graph path/to/repo --cache .patchwork-cache.db
node packages/cli/dist/main.js deps path/to/repo src/file.ts --reverse --depth 3
node packages/cli/dist/main.js impact path/to/repo --base HEAD~5 --head HEAD --depth 3
node packages/cli/dist/main.js tests path/to/repo
node packages/cli/dist/main.js select path/to/repo --base HEAD~5 --head HEAD [--paths]
node packages/cli/dist/main.js assess path/to/repo --base HEAD~5 --head HEAD
# add --json for machine-readable output
```

Requires Node 22+, Python 3.9+ (for Python analysis) and git. `npm run verify` checks the toolchain and runs build, typecheck and tests. `npm run demo -- <dir>` writes a demonstration repository; see scripts/README.md. Deployment status is in docs/DEPLOYMENT.md.

## Tests

```sh
npm test
```

## Layout

```
packages/engine   analysis library (git reader, language adapters, snapshot and diff analysis)
packages/cli      command line interface
docs/             architecture, decisions, limitations
```

See [ARCHITECTURE.md](ARCHITECTURE.md), [docs/LIMITATIONS.md](docs/LIMITATIONS.md), [docs/BENCHMARKS.md](docs/BENCHMARKS.md), [docs/MUTATION-TESTING.md](docs/MUTATION-TESTING.md) and [docs/adr](docs/adr).

## Pull request comments (offline)

```
patchwork pr-comment <repo> --event payload.json [--signature sha256=... --secret-env VAR]
```

Verifies the webhook signature when a secret is given, parses a `pull_request` payload, assesses base..head in a local clone and prints the comment Markdown. It makes no network calls.

## Developer interface

```
patchwork serve <repo> --history .patchwork/history.json
```

Opens a local page with the repository overview, analysis history, changed and impacted components, test recommendations, breaking findings, risk factors with their arithmetic, analysis completeness, and links from every finding to its source line. API: docs/API.md.

## License

MIT (see [LICENSE](LICENSE)).
