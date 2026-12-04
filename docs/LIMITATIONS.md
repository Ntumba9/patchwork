# Known limitations

## Resource and security hardening

An honest inventory of the guards that exist and the ones that do not.

Exists:
- Every git invocation uses an argument array, a scrubbed environment, no shell, a 60 s timeout and a 512 MB output cap.
- The Python parser is a helper process: `python3 -I` (isolated mode), environment scrubbed to PATH only, a 1 GB address-space rlimit set by the helper itself, a wall clock timeout enforced with SIGKILL, batches capped at 100 files or 4 MB, and a batch that fails is split so one bad file cannot hide its neighbours. No repository code runs; `ast.parse` only.
- TypeScript type resolution runs in a worker thread with a 512 MB heap limit and a 60 s wall clock limit. A pathological repository disables the pass with a recorded reason instead of killing the process.
- Type resolution also has a file cap (1500) and a source byte cap (12 MB); the snapshot analyser and diff have a per-file byte cap (1 MB default); a parse-level recursion or runaway regex has no guard beyond the file size cap.
- A repository-wide file-count limit (20000 tree entries by default, overridable) refuses oversized repositories before any parsing starts. Total byte size is not capped.
- Malformed and hostile files are covered by the adversarial test suite (syntax errors in both languages, pathological nesting, binary content, huge literals, symlink and submodule handling).
- The graph algorithms are iterative (Tarjan, traversals), so deep graphs do not overflow the call stack.
- The webhook endpoint verifies the HMAC signature before parsing, caps bodies at 1 MB, binds to loopback by default and never logs secrets.
- Every public entry point accepts an `AbortSignal` checked between stages; aborting rejects with `CancelledError` (CLI exit 3), and the CLI has `--timeout-ms` for an overall deadline. The abort takes effect at the next stage boundary; it does not interrupt work currently inside the parser or the type worker.

Does not exist yet:
- Memory: `maxTotalBytes` (default 256 MB of source) refuses an oversized snapshot before reading it. `limitSignal` gives a deadline and a process-memory budget (the webhook server uses it, default 1536 MB resident). It samples every 200 ms and is checked at stage boundaries, so one stage can overshoot first, and the figure is the whole process, not one analysis. It is not a hard cap; use `--max-old-space-size` or a container limit for that.
- The webhook queue and the local developer interface (`serve`, default 120 s per request, answers 503) both have a deadline. Like the other limits it is checked between analysis stages, so one long stage can overshoot.
- The Python helper runs with `python3 -I`, a timeout and batch caps. Setting `PATCHWORK_PY_SANDBOX=bwrap` runs it inside bubblewrap (read-only filesystem, empty /tmp, no network, own namespaces). That was verified here to block writes and network and still parse; it needs bubblewrap and user namespaces, so it is opt-in and fails loudly rather than falling back. No seccomp filter, and not tested on macOS or Windows.
- Temp directories in tests and benchmarks clean themselves up; the CLI itself creates none.

- Only TypeScript, JavaScript and Python are parsed. Other file types are listed as not analysable.
- TypeScript and JavaScript parsing runs in-process on the calling thread. A single very large or pathological file cannot be interrupted mid-parse, so the file size limit (1 MB by default) is the guard. Parallel and time-limited parsing is not implemented.
- Renames are only recognised at file level, using git's rename detection. A function that is renamed inside a file appears as one deleted and one added symbol.
- Symbols are keyed by qualified name within a file. Repeated names (conditional redefinitions in Python) are keyed by occurrence order.
- Trailing commas and redundant parentheses count as modifications. Over-reporting is deliberate.
- Python helper requires `python3` 3.9 or newer on the machine running the analysis.
- The limits that have been measured, rather than assumed, are in docs/BENCHMARKS.md.

## Resolution and graph (Phase 2)

- Instance method calls (`obj.method()`) in TypeScript and JavaScript are resolved by the type checker (ADR 0011): imports, aliases, factory returns and inheritance are followed. Calls on `any` or `unknown` values are matched by method name only when at most three methods share it, and a call with more than five possible overrides is recorded as a wide dispatch, not listed. Both remainders are reported on the graph and in the impact caveats. Python instance calls are still not resolved.
- Type resolution runs the TypeScript checker in a worker thread with its own heap limit (512 MB by default) and a wall clock limit (60 s by default). A pathological hierarchy (an 800-class chain in which every class adds a uniquely named method) exhausted the host heap before isolation; now it kills the worker and the graph is built without type edges, with the reason recorded in `BuildStats.typeResolution`.
- Type resolution answers come from the whole repository compiling as one program. A file with type errors still gets answers, from the checker's error recovery, and those answers are only as good as that recovery.
- An import used only inside a function produces a file-level edge, not a symbol-level one, when the binding is function-scoped.
- Names brought in by a star import (`from x import *`, `export *` used locally) are not tracked as references. The star import itself is recorded as an UNRESOLVED edge with the reason.
- Block scoping for `var` is approximated. Shadowing detection can miss a hoisted `var`.
- The tsconfig for a file is the nearest ancestor. `references` and `include` patterns are not evaluated.
- Python variables become symbols only for simple top-level assignments.
- Dynamic imports with a non-literal specifier, and `importlib.import_module` style calls, are reported as UNRESOLVED and never guessed.
- The graph is rebuilt in full on every run (about 260 ms on a 517 file repository). Only parsing is incremental.
- The SQLite cache uses `node:sqlite`, which Node still marks experimental.
- Alias and workspace resolution is INFERRED, not CONFIRMED, because it depends on config that the language itself does not enforce.

## Impact analysis (Phase 3)

- Impact is as complete as the graph. Callers through Python instance methods, unresolved dynamic calls and wide dispatches, star-imported names and dynamic imports are not found, and the report says so when a changed component is exposed to them.
- Changing a class lists dependants of the class even when only one method changed, because a class-level change is not split by member. A changed method finds its instance callers through type resolution.
- A `module_level` seed means a hunk touched code outside any symbol. Class attributes, top-level statements and imports all land here. It then reports every importer of that file, which over-reports.
- Test files with top-level `describe` or `it` calls are module-level code, so edits to them seed `module_level` and list their importers.
- Database schema files are listed as changed and not analysed. Dependency changes are read from `package.json` and `requirements*.txt` only. Lockfiles and other manifests are not compared.
- Moved or renamed symbols appear as a delete plus an add.
- Depth counts graph hops. A file that imports a symbol and a function that uses it are both one hop from the symbol.
- Impact is computed on two full graphs per run, with the facts cache avoiding re-parsing. Caching the base graph across runs is not implemented.

## Test discovery and selection (Phase 4)

- No test is ever run, so selection is a static claim. It is validated against real test outcomes on a synthetic corpus by mutation testing (docs/MUTATION-TESTING.md); real project history is not measured.
- JavaScript and TypeScript tests are selected by file by default: every test in a selected file is listed. With `--fine-tests` (engine option `fineTests`) only the `it`/`test` callbacks that contain every confirmed use of the changed code are selected. The whole file is kept when any use is outside a leaf test callback (imports, `beforeEach` and other hooks, suite bodies, module-level code), when the evidence list was truncated, or when the link is not a confirmed direct reference. Indirect use through shared helper functions defined in the test file is not followed, so a changed helper's callers inside a callback are found only through the graph. This option has only been tested on constructed repositories and has not been validated on real projects.
- Tests discovered only by call shape: a file with a custom wrapper around `it` is missed, and a non-test helper that happens to take a string and a callback under a test-like path could be counted.
- Python test classes are recognised by the `Test` prefix or a unittest import, not by inspecting base classes.
- pytest fixtures are matched by name within scope (conftest directory or defining file): direct parameter use, use through another fixture, `usefixtures` marks and autouse fixtures. Overrides and fixtures supplied by plugins are not resolved. By default a changed `conftest.py` still selects every test beneath it; `--fine-fixtures` (engine option `fineFixtures`) narrows that to the tests that use the changed fixtures when the conftest change only edits fixture functions. That option is unit-tested on constructed repositories only and has not been validated on real projects. Parametrized tests are listed once by function (`file.py::test_x`), which pytest expands itself: running `test_p.py::test_x`, `::TestA::test_m` and a unittest method ran 3 + 2 + 1 cases in a local check (pytest 7.4.4). Individual parameter ids are not listed or selected, which is by design.
- Tests that reach code through subprocesses, HTTP calls, plugins, dependency injection by string, or files read at runtime have no graph edge and are reported as unmapped. They are not selected by analysis.
- Skipped tests are listed in the discovery but are still selected when affected. Nothing checks that a test has assertions.
- The full-suite recommendation is a blunt rule list. It does not tell which part of a configuration change matters.
- Coverage of direct dependants is checked for at most 300 per run.

## Breaking changes and risk (Phase 5)

- SQLAlchemy models are recognised by their `Column`, `mapped_column`, `relationship` or `Mapped[...]` attributes, and `__tablename__`. Removed columns, required columns added without a default, changed column definitions (compared as text) and table renames are reported. Models built through mixins, `declarative_base` factories with custom metaclasses, imperative mapping, Alembic migrations written in Python, and Django or other ORMs are not analysed. A column definition that is only reformatted is normalised by the parser and is not reported.
- Endpoints: removed routes, changed paths and changed methods are detected for Express, Fastify, Flask and FastAPI. Request and response contracts are not compared separately. A FastAPI handler's parameters are checked by the ordinary signature rules, but the body schema of a request model is not.
- Route discovery needs the file to import the framework. Express code that loads it through a relative path, as the express repository's own examples do, yields no routes (0 found in that repository). Routes registered in variables, loops, `use` mounts or with prefixes are not resolved, and decorators on nested functions are not seen (flask has 311 route decorators in grep, 40 of them at top level).
- A removed Express or Fastify route is reported as removed even if it moved, with the routes added in the same file named as a hint. Python routes are matched to their handler, so path and method changes are told apart from removal.
- Schema analysis compares changed lines with patterns for SQL and Prisma. It does not parse SQL or know the current database, so a `DROP COLUMN` in a new migration is flagged but whether data is lost depends on the data.
- Compatibility is judged from declared signatures. Types are compared as text: `number` to `Number`, or a widened union, count as a change. A parameter type change is reported at medium, not as a proven break.
- A renamed symbol is recognised only when its normalised body hash is identical. A rename with an edit appears as a removal and an addition.
- Dependency bumps are judged by the first number in the version range. Ranges, tags and git URLs are not understood. Only `package.json` and `requirements*.txt` are read.
- Interface changes in methods, call signatures or inherited members are not compared member by member. A change that only adds members is treated as compatible, and one that changes a method is not reported.
- The risk weights, the thresholds and the sensitive path list are heuristics. No outcome data supports them yet. The blast radius factor was rescaled after saturation was measured over 75 real history windows (docs/BENCHMARKS.md); the dependency depth factor still saturates in a fifth of those windows, and the score is an explained ordering, not a failure probability.
- Severity escalation by dependants only sees dependants inside the repository.

## GitHub integration

- App auth (RS256 JWT), installation tokens, the webhook endpoint, comment create-or-update and check runs are implemented and tested locally against a fake API server and a simulated git remote. Nothing has run against github.com: no live token, delivery, comment or check run has ever existed. docs/GITHUB-APP.md lists what the first live test must show.
- The payload parser follows GitHub's documented `pull_request` event but was written from documentation, not captured from a live delivery.
- The delivery ledger is in memory. A restart can cause one repeat analysis, never a skipped one. Persistent dedup needs a deployment with storage.
- The endpoint answers 202 and analyses in the background. A crash between the answer and the finished analysis loses that analysis; there is no durable queue.
- Fork pull requests fetch the head from the fork's remote with the installation token. That fetch is not covered by the local simulation, which uses one remote for both ends.
- Check runs are always completed with `conclusion: neutral`. PATCHWORK advises; it never fails a check on its own.
- Rate-limit handling (Retry-After, reset headers, backoff) is tested with synthetic 429 and 5xx responses only.

## Developer interface

- Single user, local use. No authentication and no TLS. It refuses non-GET requests and binds to loopback by default.
- State is in memory. History survives restarts only with `--history`. The Postgres server design in the Phase 0 spec is not built.
- The dependency view lists one file's edges. There is no whole-graph drawing, on purpose: a hairball of 1000 nodes tells a developer nothing.
- The impacted list is capped at 300 rows. Use `assess --json` for the full data.
- The page was checked by screenshot in headless Chrome only, in light and dark themes and at 1280 px and 420 px widths. Accessibility, keyboard navigation and other browsers are untested.
- Large repositories: the first request analyses the whole commit while the page waits. There is no progress reporting.

## Dynamic and nested imports

- `import()` and `require()` inside a function body are linked at symbol level. Destructured names (`const { a, b: c } = await import("x")`) link exactly those symbols. A namespace bound that way (`const m = await import("x")`) is not followed through member accesses, so every export of the target is linked with INFERRED confidence. That over-reports and is the deliberate direction.
- Specifiers that are not string literals cannot be resolved and are reported as unresolved.

## Impact classification

- The `import-only` decision relies on reference tracking. Names used through computed property access on a namespace, `eval` or string-based lookup are not tracked, so a file can be listed as not affected when it reaches the symbol that way.
- Uses of a class member through an instance are resolved for TypeScript and JavaScript by the type checker. What stays unresolved: Python instance calls, calls on `any` or `unknown` values (name-matched only when unambiguous), and dispatches wider than the override fan-out limit. A changed instance method exposed to one of those is reported as insufficient information.
- A `type-only` exclusion applies only to functions, methods and annotated variables whose declared type is explicit. Components with inferred types stay `uncertain`.
- Inherited members: a subclass is linked to a changed class (`structural_dependency`) but not to a changed method it inherits, unless the method is called by name.
