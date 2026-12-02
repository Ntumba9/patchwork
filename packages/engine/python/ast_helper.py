"""Static fact extraction for Python source using only the standard library ast module.

Reads {"files": [{"path": str, "source": str}]} from stdin and writes one JSON result to stdout.
Source is parsed, never imported or executed.
"""
import ast
import hashlib
import json
import sys

try:
    import resource

    resource.setrlimit(resource.RLIMIT_AS, (1 << 30, 1 << 30))
except Exception:  # not available on every platform
    pass

sys.setrecursionlimit(4000)  # deep trees fail per file instead of crashing the process


def digest(text):
    return hashlib.sha1(text.encode("utf-8", "replace")).hexdigest()


def first_line(node):
    lines = [node.lineno] + [d.lineno for d in getattr(node, "decorator_list", [])]
    return min(lines)


def unparse(node):
    try:
        return ast.unparse(node)
    except Exception:
        return ""


def params_of(args):
    out = []
    positional = list(args.posonlyargs) + list(args.args)
    defaults = [None] * (len(positional) - len(args.defaults)) + list(args.defaults)
    for a, d in zip(positional, defaults):
        out.append({"name": a.arg, "kind": "positional", "optional": d is not None, "hasDefault": d is not None,
                    **({"type": unparse(a.annotation)} if a.annotation else {})})
    if args.vararg:
        out.append({"name": args.vararg.arg, "kind": "rest", "optional": True, "hasDefault": False})
    for a, d in zip(args.kwonlyargs, args.kw_defaults):
        out.append({"name": a.arg, "kind": "kwonly", "optional": d is not None, "hasDefault": d is not None,
                    **({"type": unparse(a.annotation)} if a.annotation else {})})
    if args.kwarg:
        out.append({"name": args.kwarg.arg, "kind": "varkw", "optional": True, "hasDefault": False})
    return out


def without_docstring(body):
    if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant) and isinstance(body[0].value.value, str):
        return body[1:]
    return body


def is_dunder(name):
    return name.startswith("__") and name.endswith("__")


MODEL_CALLS = ("Column", "mapped_column", "relationship")


def call_name(value):
    if isinstance(value, ast.Call):
        f = value.func
        if isinstance(f, ast.Attribute):
            return f.attr
        if isinstance(f, ast.Name):
            return f.id
    return None


def model_members(node):
    """Columns, relationships and __tablename__ of a class that looks like a SQLAlchemy model, else []."""
    out = []
    for stmt in without_docstring(node.body):
        if isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
            ann = unparse(stmt.annotation)
            value = stmt.value
            if ann.startswith("Mapped[") or call_name(value) in MODEL_CALLS:
                text = ann + (" = " + unparse(value) if value is not None else "")
                optional = "None" in ann or "nullable=True" in text
                out.append({"name": stmt.target.id, "optional": optional, "readonly": False, "type": text})
        elif isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
            name = stmt.targets[0].id
            if call_name(stmt.value) in MODEL_CALLS:
                text = unparse(stmt.value)
                out.append({"name": name, "optional": "nullable=True" in text, "readonly": False, "type": text})
            elif name == "__tablename__":
                out.append({"name": name, "optional": False, "readonly": False, "type": unparse(stmt.value)})
    return out if any(m["name"] != "__tablename__" for m in out) else []


class Extractor:
    def __init__(self, tree):
        self.tree = tree
        self.symbols = []
        self.imports = []
        self.exports = []
        self.all_names = None
        self.dynamic_all = False
        self.counts = {}

    def add_symbol(self, s):
        n = self.counts.get(s["qualifiedName"], 0) + 1
        self.counts[s["qualifiedName"]] = n
        s["id"] = s["qualifiedName"] if n == 1 else "%s#%d" % (s["qualifiedName"], n)
        self.symbols.append(s)

    def function(self, node, prefix, parent_public, is_method):
        name = node.name
        decorators = [unparse(d) for d in node.decorator_list]
        public = (not name.startswith("_") or is_dunder(name)) and parent_public
        sig = "%s(%s)" % (name, unparse(node.args))
        if node.returns is not None:
            sig += " -> " + unparse(node.returns)
        body = ast.dump(ast.Module(body=without_docstring(node.body), type_ignores=[]))
        head = ast.dump(node.args) + (ast.dump(node.returns) if node.returns is not None else "") + "|".join(decorators)
        s = {
            "name": name,
            "qualifiedName": prefix + name,
            "kind": "method" if is_method else "function",
            "exported": public,
            "startLine": first_line(node),
            "endLine": node.end_lineno or node.lineno,
            "signature": sig,
            "params": params_of(node.args),
            "bodyHash": digest(head + "#" + body),
        }
        if node.returns is not None:
            s["returnType"] = unparse(node.returns)
        if decorators:
            s["decorators"] = decorators
            if any(d == "staticmethod" for d in decorators):
                s["isStatic"] = True
        self.add_symbol(s)

    def klass(self, node, prefix, parent_public):
        name = node.name
        public = not name.startswith("_") and parent_public
        decorators = [unparse(d) for d in node.decorator_list]
        bases = [unparse(b) for b in node.bases] + ["%s=%s" % (k.arg, unparse(k.value)) for k in node.keywords]
        data_stmts = [n for n in without_docstring(node.body) if not isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))]
        s = {
            "name": name,
            "qualifiedName": prefix + name,
            "kind": "class",
            "exported": public,
            "startLine": first_line(node),
            "endLine": node.end_lineno or node.lineno,
            "signature": "class %s(%s)" % (name, ", ".join(bases)),
            "bodyHash": digest("|".join(bases) + "|".join(decorators) + "#" + ast.dump(ast.Module(body=data_stmts, type_ignores=[]))),
        }
        if decorators:
            s["decorators"] = decorators
        members = model_members(node)
        if members:
            s["members"] = members
        self.add_symbol(s)
        for child in node.body:
            self.definitions(child, prefix + name + ".", public, True)

    def definitions(self, node, prefix, public, in_class):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            self.function(node, prefix, public, in_class)
        elif isinstance(node, ast.ClassDef):
            self.klass(node, prefix, public)
        elif isinstance(node, (ast.Assign, ast.AnnAssign)) and not in_class and prefix == "":
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            for t in targets:
                if isinstance(t, ast.Name) and t.id != "__all__" and getattr(node, "value", None) is not None:
                    self.add_symbol({
                        "name": t.id, "qualifiedName": t.id, "kind": "variable",
                        "exported": not t.id.startswith("_"),
                        "startLine": node.lineno, "endLine": node.end_lineno or node.lineno,
                        "bodyHash": digest(ast.dump(node.value)),
                    })
        elif isinstance(node, (ast.If, ast.Try)):
            for field in ("body", "orelse", "finalbody"):
                for child in getattr(node, field, []):
                    self.definitions(child, prefix, public, in_class)
            for handler in getattr(node, "handlers", []):
                for child in handler.body:
                    self.definitions(child, prefix, public, in_class)

    def literal_names(self, value):
        if isinstance(value, (ast.List, ast.Tuple)) and all(
            isinstance(e, ast.Constant) and isinstance(e.value, str) for e in value.elts
        ):
            return [e.value for e in value.elts]
        return None

    def module_level(self, body):
        for node in body:
            if isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "__all__" for t in node.targets):
                names = self.literal_names(node.value)
                if names is None:
                    self.dynamic_all = True
                else:
                    self.all_names = (self.all_names or []) + names
            elif isinstance(node, ast.AugAssign) and isinstance(node.target, ast.Name) and node.target.id == "__all__":
                names = self.literal_names(node.value)
                if names is None:
                    self.dynamic_all = True
                else:
                    self.all_names = (self.all_names or []) + names
            elif isinstance(node, (ast.If, ast.Try)):
                for field in ("body", "orelse", "finalbody"):
                    self.module_level(getattr(node, field, []))

    def walk_imports(self, node, nested, type_checking):
        if isinstance(node, ast.Import):
            for alias in node.names:
                local = alias.asname or alias.name.split(".")[0]
                self.imports.append({"specifier": alias.name, "kind": "import", "level": 0, "line": node.lineno,
                                     "names": [{"imported": alias.name, "local": local}], "resolvable": True,
                                     **({"nested": True} if nested else {}),
                                     **({"typeOnly": True} if type_checking else {})})
        elif isinstance(node, ast.ImportFrom):
            self.imports.append({"specifier": node.module or "", "kind": "from", "level": node.level or 0, "line": node.lineno,
                                 "names": [{"imported": a.name, "local": a.asname or a.name} for a in node.names],
                                 "resolvable": True,
                                 **({"nested": True} if nested else {}),
                                 **({"typeOnly": True} if type_checking else {})})
        elif isinstance(node, ast.Call):
            f = node.func
            dyn = (isinstance(f, ast.Name) and f.id in ("__import__", "import_module")) or (
                isinstance(f, ast.Attribute) and f.attr == "import_module"
            )
            if dyn:
                arg = node.args[0] if node.args else None
                lit = isinstance(arg, ast.Constant) and isinstance(arg.value, str)
                self.imports.append({"specifier": arg.value if lit else "", "kind": "dynamic", "level": 0, "line": node.lineno,
                                     "names": [], "resolvable": bool(lit), **({"nested": True} if nested else {})})
        is_tc = type_checking or (
            isinstance(node, ast.If)
            and (
                (isinstance(node.test, ast.Name) and node.test.id == "TYPE_CHECKING")
                or (isinstance(node.test, ast.Attribute) and node.test.attr == "TYPE_CHECKING")
            )
        )
        inner_nested = nested or isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda))
        for child in ast.iter_child_nodes(node):
            self.walk_imports(child, inner_nested, is_tc if isinstance(node, ast.If) and child in node.body else type_checking)

    def local_names(self, body, args=None):
        names = set()
        if args is not None:
            for a in list(args.posonlyargs) + list(args.args) + list(args.kwonlyargs):
                names.add(a.arg)
            if args.vararg:
                names.add(args.vararg.arg)
            if args.kwarg:
                names.add(args.kwarg.arg)
        declared_global = set()

        def walk(n):
            for child in ast.iter_child_nodes(n):
                if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    names.add(child.name)
                    continue
                if isinstance(child, ast.Lambda):
                    continue
                if isinstance(child, ast.Name) and isinstance(child.ctx, (ast.Store, ast.Del)):
                    names.add(child.id)
                elif isinstance(child, ast.ExceptHandler) and child.name:
                    names.add(child.name)
                elif isinstance(child, (ast.Import, ast.ImportFrom)):
                    for a in child.names:
                        names.add(a.asname or a.name.split(".")[0])
                elif isinstance(child, (ast.Global, ast.Nonlocal)):
                    declared_global.update(child.names)
                walk(child)

        for stmt in body:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                names.add(stmt.name)
                continue
            if isinstance(stmt, ast.Name) and isinstance(stmt.ctx, ast.Store):
                names.add(stmt.id)
            walk(ast.Module(body=[stmt], type_ignores=[]))
        return names - declared_global

    def collect_refs(self, tracked):
        refs = []
        seen = set()
        shadowed = [0]

        def add(name, chain, line, use):
            key = (name, tuple(chain), use, line)
            if key in seen:
                return
            seen.add(key)
            r = {"name": name, "line": line, "use": use}
            if chain:
                r["chain"] = chain
            refs.append(r)

        def is_shadowed(name, scopes):
            return any(name in s for kind, s in scopes if kind == "func" or kind == "class")

        def attr_chain(node):
            chain = []
            cur = node
            while isinstance(cur, ast.Attribute) and len(chain) < 4:
                chain.append(cur.attr)
                cur = cur.value
            return cur, list(reversed(chain))

        def visit_expr(node, scopes, use_hint, parent_call=False):
            if node is None:
                return
            if isinstance(node, (ast.Attribute, ast.Name)):
                root, chain = attr_chain(node)
                if isinstance(root, ast.Name) and isinstance(getattr(root, "ctx", ast.Load()), ast.Load) and root.id in tracked:
                    if is_shadowed(root.id, scopes):
                        shadowed[0] += 1
                    else:
                        add(root.id, chain, node.lineno, use_hint)
                    return
                if isinstance(node, ast.Attribute):
                    visit_expr(root, scopes, "read")
                    return
                return
            if isinstance(node, ast.Call):
                visit_expr(node.func, scopes, "call" if use_hint != "type" else "type")
                for a in node.args:
                    visit_expr(a, scopes, "read")
                for k in node.keywords:
                    visit_expr(k.value, scopes, "read")
                return
            if isinstance(node, ast.Lambda):
                inner = scopes + [("func", self.local_names([ast.Expr(value=node.body)], node.args))]
                for d in node.args.defaults + [d for d in node.args.kw_defaults if d is not None]:
                    visit_expr(d, scopes, "read")
                visit_expr(node.body, inner, "read")
                return
            for child in ast.iter_child_nodes(node):
                visit_expr(child, scopes, "read")

        def visit_stmt(node, scopes):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for d in node.decorator_list:
                    visit_expr(d, scopes, "call" if isinstance(d, ast.Call) else "read")
                a = node.args
                for d in a.defaults + [d for d in a.kw_defaults if d is not None]:
                    visit_expr(d, scopes, "read")
                for arg in list(a.posonlyargs) + list(a.args) + list(a.kwonlyargs) + ([a.vararg] if a.vararg else []) + ([a.kwarg] if a.kwarg else []):
                    if arg.annotation is not None:
                        visit_expr(arg.annotation, scopes, "type")
                if node.returns is not None:
                    visit_expr(node.returns, scopes, "type")
                inner = [x for x in scopes if x[0] != "class"] + [("func", self.local_names(node.body, a))]
                for st in node.body:
                    visit_stmt(st, inner)
            elif isinstance(node, ast.ClassDef):
                for d in node.decorator_list:
                    visit_expr(d, scopes, "call" if isinstance(d, ast.Call) else "read")
                for b in node.bases:
                    visit_expr(b, scopes, "extends")
                for k in node.keywords:
                    visit_expr(k.value, scopes, "read")
                inner = scopes + [("class", self.local_names(node.body))]
                for st in node.body:
                    visit_stmt(st, inner)
            elif isinstance(node, ast.AnnAssign):
                visit_expr(node.annotation, scopes, "type")
                visit_expr(node.value, scopes, "read")
                visit_expr(node.target, scopes, "read")
            else:
                for field, value in ast.iter_fields(node):
                    items = value if isinstance(value, list) else [value]
                    for item in items:
                        if isinstance(item, ast.stmt):
                            visit_stmt(item, scopes)
                        elif isinstance(item, ast.expr):
                            visit_expr(item, scopes, "read")
                        elif isinstance(item, ast.AST):
                            # handlers, with-items, match cases, comprehension holders
                            visit_holder(item, scopes)

        def visit_holder(node, scopes):
            for field, value in ast.iter_fields(node):
                items = value if isinstance(value, list) else [value]
                for item in items:
                    if isinstance(item, ast.stmt):
                        visit_stmt(item, scopes)
                    elif isinstance(item, ast.expr):
                        visit_expr(item, scopes, "read")
                    elif isinstance(item, ast.AST):
                        visit_holder(item, scopes)

        for st in self.tree.body:
            visit_stmt(st, [])
        refs.sort(key=lambda r: (r["line"], r["name"]))
        return refs, shadowed[0]

    def run(self):
        self.module_level(self.tree.body)
        for node in self.tree.body:
            self.definitions(node, "", True, False)
        self.walk_imports(self.tree, False, False)
        if self.all_names is not None:
            allset = set(self.all_names)
            for s in self.symbols:
                if "." not in s["qualifiedName"]:
                    s["exported"] = s["name"] in allset
            for n in self.all_names:
                self.exports.append({"name": n, "kind": "all", "line": 1})
        else:
            for s in self.symbols:
                if s["exported"] and "." not in s["qualifiedName"]:
                    self.exports.append({"name": s["name"], "kind": "declaration", "line": s["startLine"]})
        self.symbols.sort(key=lambda s: (s["startLine"], s["qualifiedName"]))
        self.imports.sort(key=lambda i: i["line"])
        tracked = set()
        for imp in self.imports:
            if not imp.get("nested") and imp["kind"] in ("import", "from"):
                for n in imp["names"]:
                    if n["local"] != "*":
                        tracked.add(n["local"])
        for sym in self.symbols:
            if "." not in sym["qualifiedName"]:
                tracked.add(sym["name"])
        self.references, self.shadowed = self.collect_refs(tracked)


def analyse(item):
    try:
        tree = ast.parse(item["source"], filename=item["path"])
    except SyntaxError as e:
        return {"path": item["path"], "status": "failed", "diagnostics": [{"line": e.lineno or 1, "message": str(e.msg)}],
                "symbols": [], "imports": [], "exports": []}
    except (RecursionError, MemoryError, ValueError, OverflowError) as e:
        return {"path": item["path"], "status": "failed", "diagnostics": [{"line": 1, "message": type(e).__name__ + ": " + str(e)[:200]}],
                "symbols": [], "imports": [], "exports": []}
    try:
        ex = Extractor(tree)
        ex.run()
    except RecursionError:
        return {"path": item["path"], "status": "failed", "diagnostics": [{"line": 1, "message": "RecursionError while walking tree"}],
                "symbols": [], "imports": [], "exports": []}
    result = {"path": item["path"], "status": "ok", "diagnostics": [], "symbols": ex.symbols, "imports": ex.imports, "exports": ex.exports}
    result["references"] = ex.references
    result["shadowedReferences"] = ex.shadowed
    if ex.dynamic_all:
        result["dynamicAll"] = True
    return result


def main():
    payload = json.load(sys.stdin)
    results = [analyse(f) for f in payload["files"]]
    json.dump({"results": results}, sys.stdout)


main()
