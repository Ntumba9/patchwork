# 0007: Impact traversal follows symbol edges, with file edges only where they carry behaviour

Status: accepted

Decision: a changed symbol's dependants are found by walking REFERENCES, EXTENDS, IMPLEMENTS and IMPORTS_SYMBOL edges backwards. File-level IMPORTS edges are used only for module-level changes, and for files whose own top-level code references something.

Why: following every file import from a changed file marks nearly the whole repository as affected. Before comment-only hunks were excluded, a doc comment edit in express lib/request.js reached 93 files through file-level imports, which shows how far file edges spread. Symbol edges keep the answer to the code that uses the changed thing.

Cost: anything the graph cannot see is missed, so the report carries an explicit insufficient-information list instead of implying completeness. Over-reporting is preferred to missing a dependant (see ADR 0004), so classes seed as a whole and module-level hunks reach all importers.

Deleted components are looked up in the base graph. In the head graph their users have unresolved imports, which does not say what they used.

Rejected: a single combined graph (cannot represent deleted components), and numeric impact scores in this phase (scoring belongs to phase 5 and needs measured weights).

Measured, 10 commit windows on shallow clones, depth 3, including both graph builds from a cold cache: flask 18 changed files in about 1.2 s, zod 20 changed files in about 4 s, express 20 changed files in about 1 s.
