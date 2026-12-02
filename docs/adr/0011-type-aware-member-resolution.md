# 0011: Resolve TypeScript instance calls with the compiler's type checker

Status: accepted

Problem: instance method calls (`obj.method()`) produced no edges. A changed method could not name its callers, so every instance method change was reported as insufficient information and test selection fell back to selecting by file. This was the largest known gap in impact completeness.

Decision: a new pass, `resolveTypes`, builds an in-memory `ts.Program` from the commit's blobs (plus the compiler's own lib files from disk, parsed once and cached) and asks the type checker for the symbol behind every property-access call, `new` expression and `super(...)` call. The program never writes to disk and runs no repository code. `buildGraph` runs it by default ("auto") and turns the results into REFERENCES edges:

- `type-resolved-method`, `type-resolved-constructor`, `super-call`, `super-constructor` and `interface-member-call` are CONFIRMED, because the checker's answer follows imports, aliases, factory returns and inheritance by the language's own rules. An interface member call attaches to the interface symbol.
- `union-type-member` and `possible-override` are INFERRED. A union receiver may be either arm, and dynamic dispatch may run an override in a subclass or an implementing class, which are listed as possible targets.
- Calls on values typed `any` or `unknown` are not resolved. They are recorded as dynamic calls, and only when at most three repository methods share the name are name-matched INFERRED edges added (`untyped-receiver-name-match`). Otherwise the call stays recorded and unmatched.
- A call that can dispatch to more overriding methods than the fan-out limit (5 by default) is not listed target by target. It is recorded as a wide dispatch, because listing hundreds of targets is noise, not precision. In a generated 800-class override chain this produced 794 wide dispatches instead of 319,600 inferred edges.

The pass is bounded (1500 files and 12 MB of source by default) and reports why it did not run. `ImpactOptions.types: "off"` and the CLI's `--no-types` disable it. Resolution stats land in `BuildStats.typeResolution`, and the unresolved remainder lands on `DependencyGraph.typeResolution` (`dynamicCalls`, `wideDispatches`).

Honesty rule: a changed TypeScript instance method is reported as insufficient information only when the pass did not run (resolution off or over the size limit) or when a recorded dynamic call or wide dispatch names that method. Otherwise the callers are the resolved ones and no caveat is emitted. Python instance methods are always listed, because nothing resolves them yet. Test selection's by-file fallback is driven by the same list, so a resolved method no longer widens selection to the whole file.

Rejected: resolving calls heuristically, by variable name or by the class of the nearest `new` expression. That handles the easy cases and silently misses aliases, factory returns, unions and overrides, exactly the cases that make the answer wrong. Using the checker costs a one-time program build (about 0.4 to 0.6 s at 50 to 200 files, 2 s at 800) and gives the language-correct answer.

Consequence: the graph now depends on the repository compiling as one program, not only on each file parsing. Files with type errors still resolve, because the checker recovers, but an answer from such a file is only as good as that recovery. The pass runs in a worker thread with its own heap limit (512 MB) and a wall clock limit (60 s): a pathological inheritance hierarchy exhausted the host heap before isolation, and now it disables the pass for that repository with the reason recorded, instead of killing the process.
