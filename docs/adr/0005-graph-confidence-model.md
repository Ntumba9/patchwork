# 0005: Graph edges carry confidence, a rule and evidence

Status: accepted

Decision: every edge records a confidence (`CONFIRMED`, `INFERRED`, `UNRESOLVED`), the name of the rule that produced it, and up to five evidence locations. Imports that cannot be resolved become edges to `unknown` nodes with a reason, so they stay visible to impact analysis.

Why: later phases must be able to say how sure they are and show why. A graph that only holds edges it is sure about hides the risk it cannot see.

Alternatives rejected: numeric scores (false precision, nothing to explain) and dropping unresolved edges (silent under-reporting).

Consequence: impact results can be filtered by confidence, and the unresolved count is part of every completeness report.

Measured on real repositories (shallow clones): express 408 imports, 3 unresolved, all dynamic specifiers; flask 677 imports, 2 unresolved; zod 1453 imports, 4 unresolved. Graph validation reported no issues. A manual check of 24 random symbol-level edges against source found no wrong edge. That sample is small and is not an accuracy claim.
