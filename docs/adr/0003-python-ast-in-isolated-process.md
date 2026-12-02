# 0003: Python analysis through stdlib ast in an isolated process

Status: accepted

Context: Python sources must be analysed without importing or running them, and a crash or runaway parse must not take the analysis down.

Decision: a helper script using only the standard library parses source passed on stdin. It runs under `python3 -I` with a memory limit and a timeout. Batches that fail are split until the failing file is isolated. Body hashes use `ast.dump`, so formatting and comments never register as changes, and docstrings are excluded.

Consequences: Python 3.9+ is required (`ast.unparse`). Python call resolution is weaker than TypeScript because there are no types. This is reported, not hidden.
