# 0010: Classify every impact and separate unused imports and type-only uses

Status: accepted

Problem: the benchmark showed impact precision of 0.89 (Python) and 0.83 (TypeScript). Every false positive was an import of a changed function by a file that never uses it. An import edge was treated as a dependency.

Decision: each impact gets one of five classifications and one of four statuses (see ARCHITECTURE.md). Only `confirmed` and `uncertain` are counted. Unused imports of a changed symbol and type-only uses of a function with a declared type are reported separately with their reason, not dropped. An import of a deleted or un-exported symbol is still `confirmed`, because the import fails. Inferred or unresolved edges make a result `uncertain` and stay counted, so recall is not traded for precision.

Rejected: dropping import edges from the traversal. It would hide breakage from deleted symbols and hide the reasoning.

Consequence: `impacts` no longer contains unused importers. `excluded` and `nonImpactedFiles` do. Consumers that want the old behaviour can read `[...impacts, ...excluded]`.
