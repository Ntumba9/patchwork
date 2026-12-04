#!/usr/bin/env python3
"""Real-repository evaluation of PATCHWORK test selection for pytest projects.

Ground truth is dynamic: per-test coverage (coverage.py dynamic_context=test_function) at the base and head
commits. A test is "affected" when, at base, it executed a line the commit deleted or changed, or, at head,
it executed a line the commit added or changed (source files only, tests excluded from the line sets).
This is a coverage ground truth, not a failure ground truth: it says which tests execute changed code,
not which tests would fail. See docs/EVALUATION.md.

Usage: eval_python.py CASES.json OUT.json [--only NAME]
"""
import json, os, re, subprocess, sys, shutil, tempfile
sys.path.insert(0, str(__import__("pathlib").Path.home() / "venv/lib/python3.10/site-packages"))
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CLI = ROOT / "packages/cli/dist/main.js"
VENV_PY = os.environ.get("EVAL_PYTHON", str(Path.home() / "venv/bin/python"))


def run(cmd, cwd=None, env=None, check=True, timeout=1800):
    r = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, timeout=timeout)
    if check and r.returncode != 0:
        raise RuntimeError(f"{cmd} failed: {r.stderr[-800:]}")
    return r


def worktree(repo, rev, dest):
    run(["git", "-C", repo, "worktree", "add", "--detach", "-f", dest, rev])


def changed_lines(repo, base, head, src_prefix, test_re):
    """Return (old_lines, new_lines): {file: set(line)} for non-test .py files under src_prefix."""
    out = run(["git", "-C", repo, "diff", "-U0", "--no-renames", base, head, "--", "*.py"]).stdout
    old, new, cur = {}, {}, None
    for line in out.splitlines():
        if line.startswith("+++ "):
            cur = line[6:] if line.startswith("+++ b/") else None
        elif line.startswith("--- "):
            curold = line[6:] if line.startswith("--- a/") else None
            old_file = curold
        elif line.startswith("@@"):
            m = re.match(r"@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", line)
            os_, oc, ns, nc = int(m[1]), int(m[2] or 1), int(m[3]), int(m[4] or 1)
            if old_file and old_file.startswith(src_prefix) and not test_re.search(old_file):
                old.setdefault(old_file, set()).update(range(os_, os_ + oc))
            if cur and cur.startswith(src_prefix) and not test_re.search(cur):
                new.setdefault(cur, set()).update(range(ns, ns + nc))
    return old, new


def coverage_contexts(wt, src_dir, pytest_args, pythonpath):
    cfg = Path(wt) / ".pw_coveragerc"
    cfg.write_text("[run]\ndynamic_context = test_function\nbranch = False\nsource = " + src_dir + "\nrelative_files = False\n")
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(str(Path(wt) / p) for p in pythonpath), "PYTHONDONTWRITEBYTECODE": "1"}
    run([VENV_PY, "-m", "coverage", "run", "--rcfile", str(cfg), "-m", "pytest", "-q", "-p", "no:cacheprovider", "-x", "--no-header", *pytest_args], cwd=wt, env=env, check=False)
    db = Path(wt) / ".coverage"
    return str(db) if db.exists() else None


def ctx_to_test(ctx):
    ctx = ctx.split("|")[0]
    if not ctx:
        return None
    parts = ctx.split(".")
    # tests.test_options.test_x  or tests.test_options.TestY.test_x
    for i, p in enumerate(parts):
        if p.startswith("test_") or p.endswith("_test") or p == "tests":
            continue
    return ctx


IMPORT_TIME = []


def affected_tests(db, lines_by_file):
    """Contexts (tests) that executed any of the given lines, read from the coverage sqlite file."""
    import sqlite3
    hit = set()
    if not db:
        return hit
    from coverage.numbits import numbits_to_nums
    con = sqlite3.connect(db)
    try:
        root = Path(db).parent
        for f, lines in lines_by_file.items():
            q = con.execute("select lb.numbits, c.context from line_bits lb join file f on f.id=lb.file_id join context c on c.id=lb.context_id where f.path = ?", (str(root / f),)).fetchall()
            for nb, ctx in q:
                if lines.intersection(numbits_to_nums(nb)):
                    t = ctx_to_test(ctx)
                    if t:
                        hit.add(t)
                    elif ctx == "":
                        IMPORT_TIME.append(f)
    finally:
        con.close()
    return hit


def patchwork_select(repo, base, head):
    r = run(["node", str(CLI), "select", repo, "--base", base, "--head", head, "--json"], timeout=900)
    return json.loads(r.stdout)


_IDX = {}


def _index(wt):
    if wt not in _IDX:
        idx = {}
        for p in Path(wt).rglob("*.py"):
            rel = p.relative_to(wt).as_posix()
            if rel.startswith((".git/", "node_modules/")):
                continue
            parts = rel[:-3].split("/")
            for i in range(len(parts)):
                idx.setdefault(".".join(parts[i:]), rel)
        _IDX[wt] = idx
    return _IDX[wt]


def resolve_ctx(ctx, wt):
    """Map a coverage test context (module[.Class].func) to (file, func). Roots differ per project, so match any path suffix."""
    parts = ctx.split(".")
    idx = _index(wt)
    for k in range(len(parts) - 1, 0, -1):
        rel = idx.get(".".join(parts[:k]))
        if rel:
            return (rel, parts[-1])
    return None


def first_lines(wt, rel, lines):
    """Coverage records a multi-line statement at its first line; map changed lines onto statement starts."""
    try:
        from coverage.python import PythonParser
        text = (Path(wt) / rel).read_text(errors="replace")
        return set(PythonParser(text=text, filename=rel).first_lines(lines)) | set(lines)
    except Exception:
        return set(lines)


def module_of_path(p):
    return p[:-3].replace("/", ".")


def main():
    cases = json.load(open(sys.argv[1]))
    out_path = sys.argv[2]
    only = sys.argv[sys.argv.index("--only") + 1] if "--only" in sys.argv else None
    results = []
    for case in cases:
        if only and case["name"] != only:
            continue
        repo = os.path.expanduser(case["repo"])
        test_re = re.compile(case.get("test_re", r"(^|/)(tests?|testing)/|(^|/)test_[^/]*\.py$|conftest\.py$"))
        for pair in case["commits"]:
            base, head = pair["base"], pair["head"]
            rec = {"case": case["name"], "base": base, "head": head, "subject": run(["git", "-C", repo, "log", "-1", "--format=%s", head]).stdout.strip()}
            tmp = tempfile.mkdtemp(prefix="pw-real-")
            try:
                sel = patchwork_select(repo, base, head)
                rec["mode"] = sel["recommendation"]["mode"]
                rec["reasons"] = sel["recommendation"].get("reasons", [])
                rec["summary"] = sel["summary"]
                sel_files = {s["path"] for s in sel["selected"]}
                sel_tests = {(s["path"], t) for s in sel["selected"] for t in [x.split(".")[-1] for x in s.get("tests", [])]}
                old, new = changed_lines(repo, base, head, case.get("src_prefix", "src/"), test_re)
                rec["changedSourceFiles"] = sorted(set(old) | set(new))
                if not rec["changedSourceFiles"]:
                    rec["groundTruth"] = "unverified: no non-test Python source lines changed"
                    results.append(rec); continue
                wb, wh = os.path.join(tmp, "base"), os.path.join(tmp, "head")
                worktree(repo, base, wb); worktree(repo, head, wh)
                cb = coverage_contexts(wb, case.get("src_dir", "src"), case.get("pytest_args", []), case.get("pythonpath", ["src"]))
                ch = coverage_contexts(wh, case.get("src_dir", "src"), case.get("pytest_args", []), case.get("pythonpath", ["src"]))
                if not cb or not ch:
                    rec["groundTruth"] = "unverified: test suite did not produce coverage at base or head"
                    results.append(rec); continue
                old = {f: first_lines(wb, f, l) for f, l in old.items() if (Path(wb) / f).exists()}
                new = {f: first_lines(wh, f, l) for f, l in new.items() if (Path(wh) / f).exists()}
                del IMPORT_TIME[:]
                truth = set()
                for cov, wt, lines in ((cb, wb, old), (ch, wh, new)):
                    for c in affected_tests(cov, lines):
                        r = resolve_ctx(c, wt)
                        truth.add(r if r else ("?", c))
                truth_files = {p for p, _ in truth}
                fn_tests = sorted(t for t in truth if t not in sel_tests)
                fn_files = sorted(f for f in truth_files if f not in sel_files)
                rec["groundTruth"] = "coverage"
                if IMPORT_TIME:
                    rec["groundTruth"] = "coverage-partial: changed lines also run at import time, outside any test context, so every test that imports the module is affected and per-test coverage cannot list them"
                    rec["importTimeFiles"] = sorted(set(IMPORT_TIME))
                rec["truth"] = {"tests": len(truth), "files": len(truth_files)}
                rec["selected"] = {"files": len(sel_files), "tests": len(sel_tests)}
                rec["falseNegativeFiles"] = fn_files
                rec["falseNegativeTests"] = [f"{p}::{n}" for p, n in fn_tests[:50]]
                rec["falseNegativeTestCount"] = len(fn_tests)
                rec["falsePositiveFiles"] = len(sel_files - truth_files)
                rec["falsePositiveTests"] = len(sel_tests - truth)
                rec["totalTests"] = sel["summary"]["totalTests"]
            except Exception as e:
                rec["error"] = str(e)[-500:]
            finally:
                for w in ("base", "head"):
                    d = os.path.join(tmp, w)
                    if os.path.exists(d):
                        subprocess.run(["git", "-C", repo, "worktree", "remove", "--force", d], capture_output=True)
                shutil.rmtree(tmp, ignore_errors=True)
            results.append(rec)
            print(json.dumps({k: rec.get(k) for k in ("case", "head", "mode", "groundTruth", "truth", "selected", "falseNegativeTestCount", "error")}), flush=True)
            json.dump(results, open(out_path, "w"), indent=1)
    json.dump(results, open(out_path, "w"), indent=1)


main()
