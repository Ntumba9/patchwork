# 0001: Modular monolith that reads from the Git object database

Status: accepted

Context: repositories are untrusted input. Checking them out exposes hooks, filters, symlink escapes and path traversal. Analysis must also be reproducible.

Decision: a single library reads blobs by object id with `git cat-file --batch` and never creates a working tree. A snapshot is a commit SHA. No microservices.

Consequences: language tooling that expects a file system needs a custom host (relevant to phase 2). Reproducibility and isolation come for free.
