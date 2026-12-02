# 0004: Change detection by normalised body hash

Status: accepted

Decision: a symbol counts as modified when its normalised body hash or signature changes. TypeScript hashes the token stream without trivia or semicolons. Python hashes `ast.dump` without docstrings.

Alternatives rejected: line-range overlap with hunks (flags unchanged symbols whose neighbours changed, and misses nothing but over-reports heavily) and text diff per symbol (sensitive to formatting).

Known gap: trailing commas and parentheses still register as modifications in TypeScript. The error direction is over-reporting.
