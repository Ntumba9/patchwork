# Deployment

This page says what can be run today and what cannot. Nothing here has been deployed anywhere, and no hosted service exists.

## What is deployable

| Piece | State |
|---|---|
| CLI (`scan`, `diff`, `graph`, `deps`, `impact`, `tests`, `select`, `assess`, `pr-comment`) | works, tested, runs on a developer machine or a CI runner |
| Local interface (`serve`) | works, tested, single user, no authentication, GET only |
| SQLite cache (`--cache file.db`) | works, local file |
| GitHub App and webhook server (`github-serve`) | built and tested locally against simulated payloads only; never verified against github.com, so treat it as not deployable until docs/GITHUB-APP.md's live checks pass |
| Postgres backed multi-user server | not built. Schema is designed in docs/DATABASE.md and is untested against a live database |
| Container images, Compose files | not provided. The development sandbox has no container runtime, so any such file would be unverified |

## Requirements

- Node 22 or newer
- git 2.34 (the version tested; older versions are untested)
- Python 3.9 or newer, only to analyse Python files (the CLI reports Python files as not analysable if it is missing)
- No network access is needed at run time. The engine makes no outbound calls.

## Install and run from source

```sh
git clone <repository-url> patchwork
cd patchwork
npm ci
npm run build
node packages/cli/dist/main.js assess /path/to/repo --base origin/main --head HEAD
```

Exit codes and flags are in the CLI usage text (`node packages/cli/dist/main.js` with no arguments).

## Use in CI

The CLI needs full history for the range it assesses, so check out with `fetch-depth: 0` (or the equivalent). It writes its report to standard output; `--json` gives a stable machine-readable form. A pipeline step is a plain command, for example:

```sh
node packages/cli/dist/main.js select . --base origin/main --head HEAD --paths
```

The output is a list of test files to run. When the engine cannot give a safe targeted answer it recommends the full suite and says why. Wiring this into a particular CI product is left to the user. It has not been tried on one.

## Run the local interface

```sh
node packages/cli/dist/main.js serve /path/to/repo --history .patchwork/history.json
```

It binds to `127.0.0.1:7420`. There is no authentication and no TLS. Do not bind it to a public address. If it must be reachable by other people, put it behind a reverse proxy that provides both, and treat that as your own deployment work.

## Data and cleanup

- The SQLite cache holds parsed analysis keyed by commit and analyzer version. Deleting the file is always safe.
- The history file for `serve` is plain JSON.
- Nothing is written inside the analysed repository.

## npm distribution assessment

`@patchwork/engine` and `@patchwork/cli` are publishable in shape: both build to `dist`, declare `files`/`bin`, and `npm pack --dry-run` succeeds. The CLI depends on the engine by exact version, so they would be published together. Python analysis still requires `python3` on the user's machine; that cannot be packaged away. The packages are version 0.1.0 and the repository root is private; nothing has been published, and publishing should wait until the GitHub App integration has been verified live. No Docker image is provided: the tool is a Node CLI plus a local python3, and a container would add a wrapper without changing reproducibility, since `npm ci` plus the CI workflow already pin the environment.
