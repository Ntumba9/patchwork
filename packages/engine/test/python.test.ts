import { describe, expect, it } from "vitest";
import { extractPython } from "../src/adapters/python.js";

const run = async (src: string) => (await extractPython([{ key: "k", path: "m.py", text: src }])).get("k")!;

describe("Python extraction", () => {
  it("extracts functions, classes, methods, params and visibility", async () => {
    const r = await run(`import os
from . import sibling
from ..pkg import thing as t, other
import a.b.c as d

def public(a, b=1, *args, c, d=2, **kw) -> int:
    return a

def _private(): pass

class Service(Base, metaclass=Meta):
    attr = 1
    def run(self, x: int): ...
    def _hidden(self): ...
    def __init__(self): ...
    @staticmethod
    def make(): ...
    class Inner:
        def go(self): ...
`);
    expect(r.status).toBe("ok");
    const by = (q: string) => r.symbols.find((s) => s.qualifiedName === q)!;
    expect(by("public").exported).toBe(true);
    expect(by("public").signature).toBe("public(a, b=1, *args, c, d=2, **kw) -> int");
    expect(by("public").params?.map((p) => [p.name, p.kind, p.hasDefault])).toEqual([
      ["a", "positional", false],
      ["b", "positional", true],
      ["args", "rest", false],
      ["c", "kwonly", false],
      ["d", "kwonly", true],
      ["kw", "varkw", false],
    ]);
    expect(by("_private").exported).toBe(false);
    expect(by("Service").signature).toBe("class Service(Base, metaclass=Meta)");
    expect(by("Service.run").exported).toBe(true);
    expect(by("Service._hidden").exported).toBe(false);
    expect(by("Service.__init__").exported).toBe(true);
    expect(by("Service.make").isStatic).toBe(true);
    expect(by("Service.Inner.go").kind).toBe("method");
    expect(r.imports.map((i) => [i.kind, i.specifier, i.level, i.names.map((n) => n.imported + ":" + n.local).join(",")])).toEqual([
      ["import", "os", 0, "os:os"],
      ["from", "", 1, "sibling:sibling"],
      ["from", "pkg", 2, "thing:t,other:other"],
      ["import", "a.b.c", 0, "a.b.c:d"],
    ]);
  });

  it("uses __all__ for exports when it is a literal", async () => {
    const r = await run(`__all__ = ["a"]\ndef a(): pass\ndef b(): pass\n`);
    expect(r.symbols.find((s) => s.name === "a")!.exported).toBe(true);
    expect(r.symbols.find((s) => s.name === "b")!.exported).toBe(false);
    expect(r.exports.map((e) => e.name)).toEqual(["a"]);
  });

  it("flags a non-literal __all__", async () => {
    const r = await run(`__all__ = [n for n in dir()]\ndef a(): pass\n`);
    expect(r.dynamicAll).toBe(true);
  });

  it("marks dynamic imports and keeps literal ones resolvable", async () => {
    const r = await run(`import importlib\nx = importlib.import_module("pkg.mod")\ny = __import__(name)\ndef f():\n    import json\n`);
    expect(r.imports.map((i) => [i.kind, i.specifier, i.resolvable, Boolean(i.nested)])).toEqual([
      ["import", "importlib", true, false],
      ["dynamic", "pkg.mod", true, false],
      ["dynamic", "", false, false],
      ["import", "json", true, true],
    ]);
  });

  it("marks TYPE_CHECKING imports", async () => {
    const r = await run(`from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from a import B\n`);
    expect(r.imports.find((i) => i.specifier === "a")!.typeOnly).toBe(true);
  });

  it("finds definitions under try and if, and includes decorators in the span", async () => {
    const r = await run(`try:\n    import fast\nexcept ImportError:\n    def impl(): pass\n@deco\ndef wrapped(): pass\n`);
    expect(r.symbols.find((s) => s.name === "impl")).toBeDefined();
    const w = r.symbols.find((s) => s.name === "wrapped")!;
    expect([w.startLine, w.endLine, w.decorators]).toEqual([5, 6, ["deco"]]);
  });

  it("body hash ignores formatting and comments", async () => {
    const a = await run(`def f(x):\n    return x+1\n`);
    const b = await run(`def f(x):\n    # note\n    return (x + 1)\n`);
    expect(a.symbols[0]!.bodyHash).toBe(b.symbols[0]!.bodyHash);
    const c = await run(`def f(x):\n    return x+2\n`);
    expect(a.symbols[0]!.bodyHash).not.toBe(c.symbols[0]!.bodyHash);
  });

  it("treats docstring-only edits as unchanged", async () => {
    const a = await run(`def f(x):\n    """old"""\n    return x\n\nclass K:\n    """doc"""\n    n = 1\n`);
    const b = await run(`def f(x):\n    """new, longer docs"""\n    return x\n\nclass K:\n    n = 1\n`);
    expect(a.symbols.map((s) => s.bodyHash)).toEqual(b.symbols.map((s) => s.bodyHash));
  });

  it("reports syntax errors per file without failing the batch", async () => {
    const out = await extractPython([
      { key: "ok", path: "ok.py", text: "def a(): pass\n" },
      { key: "bad", path: "bad.py", text: "def (:\n" },
      { key: "deep", path: "deep.py", text: "x = " + "(".repeat(100000) + "1" + ")".repeat(100000) },
      { key: "nul", path: "nul.py", text: "x = 1\u0000\n" },
    ]);
    expect(out.get("ok")!.status).toBe("ok");
    expect(out.get("bad")!.status).toBe("failed");
    expect(out.get("bad")!.diagnostics[0]!.line).toBe(1);
    expect(out.get("deep")!.status).toBe("failed");
    expect(out.get("nul")!.status).toBe("failed");
  });

  it("never executes the analysed source", async () => {
    const r = await run(`import os\nos.system("touch /tmp/pw-should-not-exist")\nraise SystemExit(3)\n`);
    expect(r.status).toBe("ok");
    const { existsSync } = await import("node:fs");
    expect(existsSync("/tmp/pw-should-not-exist")).toBe(false);
  });
});
