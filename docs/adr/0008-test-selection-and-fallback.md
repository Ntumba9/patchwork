# 0008: Select tests from the impact result, fall back to a full run by explicit rules

Status: accepted

Decision: tests are selected from the same dependants the impact analysis finds. A test file is chosen because the graph connects it to a changed component, never because of its file name. Where the graph cannot follow a use (instance method calls, star imports), the tests that depend on the file at all are selected, marked INFERRED. When the effect of a change cannot be traced, the report recommends the full suite and lists the reasons.

Full-suite triggers: lockfile change; manifest change with detected dependency changes, or any change to a non-`package.json` manifest; build or test configuration, other configuration (CI directories excluded) and schema files; a changed source file that was not analysed or had syntax errors; less than 90 percent of eligible source files analysed.

Why a rule list: the alternatives were a numeric confidence threshold (nothing to calibrate it against before phase 8) and always running everything (no value). Rules can be read, tested and challenged. The 90 percent figure is a starting value, to be tuned with phase 8 measurements.

Selection granularity: Python is per test, JavaScript and TypeScript per file. Test callbacks are not graph nodes, and creating them would mean attributing references to anonymous callbacks, which this phase does not do.

Discovery is exact where it can be checked: on real repositories the discovered counts match an independent grep of test declarations for express (1159 tests, 561 suites) and zod (2734 tests). For flask the engine finds 392 of 408 `def test` lines. The gap is nested helper functions inside tests and in non-test source, which are not tests.

Measured, HEAD~10..HEAD: zod 134 of 203 test files selected (34 percent skipped), express 9 of 89 (90 percent skipped, with a full-suite recommendation because package.json dependencies changed), flask 28 of 28 (a changed `conftest.py` fixture builds the app for every test).
