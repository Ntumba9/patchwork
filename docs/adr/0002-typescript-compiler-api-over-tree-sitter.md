# 0002: TypeScript compiler API for TypeScript and JavaScript

Status: accepted

Context: Tree-sitter parses syntax only. Cross-file symbol resolution needs module resolution (tsconfig paths, package exports, extension rules) and type information.

Decision: use the `typescript` package. Phase 1 uses only the syntax tree, which tolerates syntax errors. Phase 2 adds module resolution and, where affordable, the type checker.

Spike (zod, 513 files, 2 CPU sandbox): creating a full program took about 1.4 s and about 370 MB resident, plus 0.5 s to ask the checker about import symbols. That scales to roughly 0.7 MB per file, which is too much for very large repositories on small machines, so phase 2 resolves modules with `resolveModuleName` and uses the checker lazily. This is measured again in phase 8.

Tree-sitter stays an option for languages with no compiler API.
