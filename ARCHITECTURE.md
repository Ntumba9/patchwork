# Architecture

PATCHWORK is a modular application: a pure analysis library with thin front ends. This document describes what exists. Sections for later phases are added as they are built.

## Phase 1 pipeline

```
git object database
   |  GitRepo: rev-parse, ls-tree, cat-file --batch, diff --raw / -U0
   v
file records (path, blob sha, size, language, kind)
   |  classify.ts, size and binary guards
   v
parse.ts
   |-- TypeScript / JavaScript: in-process, TypeScript compiler API (syntax tree only)
   |-- Python: isolated helper process, standard library ast
   v
per-file facts: symbols, imports, exports, diagnostics, status
   |
   |--> analyseSnapshot: all files at a commit, plus completeness
   '--> analyseDiff: changed files, hunks, symbol changes between two commits
```

## Phase 2: resolution and graph

```
FileFacts (per blob, cached) --> resolvers --> buildGraph --> DependencyGraph
                                 TsResolver     lookupExport     nodes: file, symbol, external, unknown
                                 PythonResolver re-export chains edges: DEFINES, IMPORTS, IMPORTS_EXTERNAL,
                                                scope-aware refs        IMPORTS_SYMBOL, REFERENCES, EXTENDS,
                                                                        IMPLEMENTS, UNRESOLVED
```

- **Resolution.** TypeScript uses `ts.resolveModuleName` over a host that reads tsconfig, package.json and file existence from the commit's blobs. Workspace package names resolve to their entry file. Python resolves relative imports, outermost-`__init__` package names and namespace subpackages, and separates the standard library (a generated module list) from third-party packages.
- **References.** Adapters emit identifier uses with their enclosing symbol. Names shadowed by parameters, locals or inner blocks are dropped and counted, not linked.
- **Type-aware member resolution.** `resolveTypes` builds an in-memory `ts.Program` from the snapshot blobs and asks the type checker to resolve property-access calls, `new` and `super(...)` (ADR 0011). Confirmed answers (imports, aliases, factory returns, inheritance, interfaces) become CONFIRMED REFERENCES edges; union receivers and possible overrides become INFERRED edges; calls on `any`/`unknown` values are recorded as dynamic calls and name-matched only when unambiguous; dispatches wider than the fan-out limit are recorded as wide dispatches. Bounded by file and byte caps, run in a worker thread with its own heap limit (512 MB) and a 60 s wall clock limit so a pathological repository disables the pass instead of killing the process, disablable with `types: "off"` or `--no-types`.
- **Confidence.** Every edge carries a confidence and a rule name, plus evidence (file, line). `CONFIRMED`: resolved by the language rules from source alone. `INFERRED`: depends on a convention such as workspace package entry points or a tsconfig alias. `UNRESOLVED`: recorded as an edge to an unknown node with the reason. Nothing is silently dropped.
- **Cycles.** Iterative Tarjan over a filtered edge set. Runtime cycles ignore type-only and lazy (dynamic or function-level) imports.
- **Validation.** `graph.validate()` checks dangling edges, duplicate edges, missing evidence, bad spans and orphan symbols. It runs in tests and on the real-repo corpus.
- **Cache.** Facts are keyed by analyzer version, extension and blob SHA, in memory or in SQLite (`--cache file`). The graph is not cached: it is rebuilt from facts each time. See ADR 0006.

## Phase 3: impact analysis

`analyseImpact(repo, base, head, { maxDepth })` runs the diff analysis, builds the graph at both revisions, and walks dependants backwards from each changed component (ADR 0007).

- **Seeds.** Added, deleted, modified and signature-changed symbols, symbols that stopped being exported, and `module_level` changes (hunks that touch code outside every symbol, comments and blank lines excluded).
- **Which graph.** Deleted components are looked up in the base graph, because the head graph no longer contains them. Everything else uses the head graph.
- **Traversal.** From a symbol seed, follow REFERENCES, EXTENDS, IMPLEMENTS and IMPORTS_SYMBOL edges backwards. File-level IMPORTS edges are followed only into files that have module-level code referencing something, since that is the only way a file's own load behaviour can pass a change on. From a module-level seed, follow IMPORTS backwards.
- **Output per impact.** Level (direct is one hop, indirect is more), depth, the weakest confidence on the path, a potentially-breaking flag, and the edge chain with file and line evidence.
- **Potentially breaking.** Direct dependants of a deleted, signature-changed or un-exported component.
- **Insufficient information.** Reported, never hidden: changed source, config or schema files that were not analysed, files with syntax errors, star imports of a changed module, repository-wide dynamic imports, and changed instance methods the graph cannot follow (Python methods, resolution off or over the limit, or a recorded dynamic call or wide dispatch by that name).
- **Dependency and import changes.** Added and removed import specifiers per file, and added, removed and changed dependencies in `package.json` and `requirements*.txt`.

### Impact classification and evidence

Every impact carries a `classification`, a `status`, a `statusReason`, an `explanation`, per-edge `evidence` (file, line, what happens there) and the edge `chain`.

| Classification | Meaning |
| --- | --- |
| `direct_reference` | uses the changed component through a confirmed edge (call, new, read) |
| `transitive_reference` | uses something that uses it, confirmed edges only |
| `import_dependency` | imports the changed symbol or module. For a symbol it counts only if the import breaks or the file also uses it. For a module it is a load-time dependency |
| `structural_dependency` | extends or implements the changed class or interface |
| `uncertain_dependency` | an edge on the path is inferred or unresolved (star import, name from an unfollowed re-export, import bound inside a function, type use of a component with an inferred type) |

Status: `confirmed` and `uncertain` are counted in `impacts` and `affectedFiles`. `import-only` (imports a changed symbol, no use found) and `type-only` (only a type use of a function whose declared type cannot change with its body) are listed in `excluded` and `nonImpactedFiles` and are not counted. Uncertain results are kept for recall and never shown as confirmed (`uncertainFiles`). A file that imports a changed symbol and also contains an affected component stays on the list as a file. Test selection uses `impacts`, so an unused import no longer selects a test.

## Phase 4: test discovery and selection

- **Discovery** (`discoverTests`). JavaScript and TypeScript: `describe`/`it`/`test` calls (with `.only`, `.skip`, `.each`, `test.describe`) are extracted by the adapter. A file counts as a test file when it has such calls and either sits at a test-like path or imports a known framework. Python: `test*` functions and methods of `Test*` classes (or any class in a file that imports unittest) at test-like paths. A test-like path with no tests is a support file, not a test file. File names alone never select anything.
- **Mapping** (`mapTests`). One hop of graph edges from a test file to non-test repository code. Python tests map per test, because they are symbols. JavaScript tests map per file, because callbacks are not symbols.
- **Selection** (`selectTests`). Tests are selected from the impact result: changed tests, tests that depend on a changed component (any depth up to the limit, with the edge chain as the reason), tests that use a changed pytest fixture, every test under a changed `conftest.py`, and a by-file fallback driven by the insufficient-information list (unresolved instance methods, star imports).
- **Gaps.** Changed components that no test reaches, and direct dependants that no test reaches, are listed with recommended tests to add. Test files with no edge into repository code are listed as unmapped.
- **Fallback.** A full run is recommended, with the reasons, when lockfiles, dependency manifests, build or test configuration or schema files change, when a changed source file was not analysed, or when too little of the repository was analysed (ADR 0008).

## Phase 5: breaking changes and risk

- **Breaking changes** (`detectBreaking`). Named rules over exported symbols: removed export, un-exported, renamed (same normalised body under a new name), required parameter added, parameter removed, reordered, now required, type changed, return type changed, interface member removed, required member added, member changed. Endpoint rules (removed, path changed, method changed) cover Express, Fastify, Flask and FastAPI routes, found from call shapes or decorators in files that import the framework. SQLAlchemy model rules (column removed, required column added, column changed, table renamed) read columns from the Python helper. Also dependency major bumps and removals (`package.json`, `requirements*.txt`) and SQL or Prisma schema changes by changed lines (destructive statements are critical). Body-only edits, new symbols and added optional parameters are not reported. Each finding has the component, the modification, dependants (direct and indirect), evidence, a severity with its reason, and verification steps. A change that matches no finer rule is reported as `exported_signature_changed` and its severity is never raised for dependants, because the specific change is unknown.
- **Severity.** Each rule has a base level. It drops one level when no dependant exists in the repository and rises one level when ten or more components depend on it directly (never for schema, dependency or unknown-shape findings).
- **Risk** (`scoreRisk`). A sum of named factors, each with points, a maximum and the arithmetic behind it: blast radius, dependency depth, public interface changes, security-sensitive paths, database schema, dependency changes, test coverage, dependency uncertainty. Score 0 to 100 maps to LOW (under 25), MEDIUM (25), HIGH (50) and CRITICAL (75). Weights are heuristics and say so in every report. Historical failure data is not a factor.
- **One pass.** `assess` runs impact once and feeds selection, breaking changes and risk from it.

## Facts cache consistency

`FactsCache` stores per-blob parse results, keyed by analyser version, file extension and blob SHA, so
unchanged files are never parsed twice and a changed file is always a miss. The SQLite implementation
(`openSqliteCache`) gives these guarantees, each covered by cache.test.ts:

- Every write is one atomic `INSERT OR REPLACE` in autocommit: an interrupted run keeps every write it
  completed and can never leave a partial row.
- WAL with a 5 s busy timeout plus a retry loop: concurrent readers never block, and concurrent writers on
  one file (two processes, or two analyses in one process) serialise instead of failing. A writer that still
  cannot get through degrades to no-op, reports why through `degraded()` (the CLI prints a warning) and the
  analysis completes uncached.
- Entries from a different analyser version are purged on open. A row whose JSON does not parse is deleted
  and reported as a miss. A file that is not a readable database is renamed aside and recreated.
- `get`/`set` after `close` throw instead of touching a closed handle; `close` is idempotent.

Not guaranteed: durability of the last commits across an OS crash (`synchronous = NORMAL`), and use over
network filesystems. The cache holds derived facts only, never source text, so deleting it is always safe.

## Decisions that shape the code

- **No checkout.** Blobs are read by object id. Repository hooks, filters, symlinks and path traversal never come into play, and a snapshot is identified by a commit SHA alone. Every git call uses an argument array, a scrubbed environment and no shell. Revisions are validated and passed after `--end-of-options`.
- **Failure isolation.** Every file gets a status: parsed, partial (syntax errors, facts recovered), failed or skipped with a reason. Completeness is computed from these and reported with every result.
- **No code execution.** Python is parsed with `ast.parse` in a separate process with a memory limit and a timeout. A failing batch is split so one bad file cannot hide its neighbours.
- **Honest change detection.** Symbols carry a hash of their normalised body. Whitespace, comments, docstrings and optional semicolons do not change it. Anything else does, so formatting-adjacent edits such as trailing commas are over-reported rather than missed.

## Phase 6: GitHub App

`GitHubClient` (App JWT, installation tokens, rate-limit aware requests) plus `patchwork github-serve` (signed webhook endpoint, payload validation, delivery dedup, background analysis, one updated comment and an advisory check run per pull request). Setup, least-privilege scopes and what remains unverified live are in docs/GITHUB-APP.md. Tested locally against a fake API server and a simulated remote; never against github.com.

## Not yet built

Production deployment.
