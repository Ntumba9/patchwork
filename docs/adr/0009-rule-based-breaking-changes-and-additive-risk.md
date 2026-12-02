# 0009: Named breaking-change rules and an additive risk score

Status: accepted

Decision: breaking changes come from a fixed list of named rules. A modification that matches none is not reported, except a changed exported signature whose cause is unknown, which is reported at medium and never escalated. Risk is the sum of eight named factors, each capped, each printed with its arithmetic.

Why: the brief asks that not every modification be called breaking and that every score be explainable. A rule list can be tested and challenged one rule at a time. A weighted sum can be reproduced by hand from the report.

Dependants are computed per finding by walking the graph from that component, not taken from the impact list. The impact list assigns each dependant to a single changed component, which undercounts when one function uses several changed ones. A test found this.

Symbols are looked up by id, not by name. Declaration merging (an interface and a const with the same name, common in zod) made a name lookup compare the wrong symbols and produced five false findings on a real window. The real-window check after the fix reports one finding, a required member added to an interface, which holds up on reading the diff.

Severity: base level per rule; one level down with no dependants in the repository; one level up with ten or more direct dependants. Dependants outside the repository are invisible, so a library export with no internal users is lowered but the report says why.

Risk thresholds: LOW below 25, MEDIUM from 25, HIGH from 50, CRITICAL from 75. These are heuristics. Two real 10-commit windows (zod, flask) scored 66 and 69, with blast radius and depth at their caps. The factors saturate on wide changes, so Phase 8 will test whether the score ranks changes usefully, and the weights will be changed if it does not.

Rejected: a learned model (excluded by the brief, and no failure history exists) and a single severity label per change without factors (not explainable).
