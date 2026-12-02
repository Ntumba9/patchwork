import { afterAll, describe, expect, it } from "vitest";
import { analyseSnapshot } from "../src/analyze.js";
import { buildGraph } from "../src/build-graph.js";
import type { DependencyGraph, GraphEdge } from "../src/graph.js";
import { GitRepo } from "../src/git.js";
import { FixtureRepo } from "./fixture.js";

const strip = (id: string) => id.replace(/^(file|sym):/, "");
function describeEdge(g: DependencyGraph, e: GraphEdge): string {
  if (e.kind === "UNRESOLVED") return `UNRESOLVED ${strip(e.from)} :: ${e.meta?.reason} :: ${e.evidence[0]?.note}`;
  return `${e.kind} ${strip(e.from)} -> ${strip(e.to)}`;
}
const KINDS = new Set(["IMPORTS", "IMPORTS_SYMBOL", "IMPORTS_EXTERNAL", "REFERENCES", "EXTENDS", "IMPLEMENTS", "UNRESOLVED"]);
function edgeSet(g: DependencyGraph): string[] {
  return [...new Set(g.edges.filter((e) => KINDS.has(e.kind)).map((e) => describeEdge(g, e)))].sort();
}
function score(actual: string[], expected: string[]) {
  const a = new Set(actual);
  const x = new Set(expected);
  const tp = [...a].filter((e) => x.has(e)).length;
  return { precision: tp / a.size, recall: tp / x.size, extra: [...a].filter((e) => !x.has(e)), missing: [...x].filter((e) => !a.has(e)) };
}

async function graphOf(files: Record<string, string>) {
  const fx = new FixtureRepo();
  fx.commit("fixture", files);
  const repo = new GitRepo(fx.dir);
  const snap = await analyseSnapshot(repo, "HEAD");
  const built = await buildGraph(repo, snap);
  return { fx, snap, ...built };
}

describe("TypeScript dependency graph on a fixture with known relationships", () => {
  const files = {
    "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] }, moduleResolution: "bundler", module: "esnext", target: "es2022" } }),
    "src/util.ts": `export function helper(x: number) { return x; }\nexport const LIMIT = 10;\nexport default function main() { return helper(1); }\nexport class Base {}\n`,
    "src/barrel.ts": `export { helper } from "./util";\nexport * from "./models";\nexport { default as main } from "./util";\n`,
    "src/models.ts": `import { Base } from "./util";\nexport class User extends Base {\n  static make() { return new User(); }\n  greet() {}\n}\nexport interface Shape { a: string }\n`,
    "src/app.ts": [
      `import { helper, LIMIT } from "@/barrel";`,
      `import { User, Shape } from "./barrel";`,
      `import main from "./util";`,
      `import * as util from "./util";`,
      `import type { Shape as S2 } from "./models";`,
      `import fs from "node:fs";`,
      `import lodash from "lodash";`,
      `import missing from "./does-not-exist";`,
      `export function run(helper: number) { return helper; }`,
      `export function go(): Shape { const u = User.make(); util.helper(2); return main(); }`,
      `export const lazy = () => import("./models");`,
      `const name = "x";`,
      `export const dyn = () => import(name);`,
      ``,
    ].join("\n"),
    "src/a.ts": `import { b } from "./b";\nexport const a = () => b;\n`,
    "src/b.ts": `import { a } from "./a";\nexport const b = () => a;\nimport type { T } from "./typeonly";\n`,
    "src/typeonly.ts": `import { a } from "./a";\nexport type T = typeof a;\n`,
    "src/lazy1.ts": `export const f = async () => (await import("./lazy2")).g;\n`,
    "src/lazy2.ts": `import { f } from "./lazy1";\nexport const g = f;\n`,
  };
  const fxs: FixtureRepo[] = [];
  afterAll(() => fxs.forEach((f) => f.cleanup()));

  const expected = [
    "IMPORTS src/app.ts -> src/barrel.ts",
    "IMPORTS src/app.ts -> src/models.ts",
    "IMPORTS src/app.ts -> src/util.ts",
    "IMPORTS src/barrel.ts -> src/models.ts",
    "IMPORTS src/barrel.ts -> src/util.ts",
    "IMPORTS src/models.ts -> src/util.ts",
    "IMPORTS_EXTERNAL src/app.ts -> ext:typescript:fs",
    "IMPORTS_EXTERNAL src/app.ts -> ext:typescript:lodash",
    "IMPORTS_SYMBOL src/app.ts -> src/models.ts#Shape",
    "IMPORTS_SYMBOL src/app.ts -> src/models.ts#User",
    "IMPORTS_SYMBOL src/app.ts -> src/util.ts#helper",
    "IMPORTS_SYMBOL src/app.ts -> src/util.ts#main",
    "IMPORTS_SYMBOL src/barrel.ts -> src/util.ts#helper",
    "IMPORTS_SYMBOL src/barrel.ts -> src/util.ts#main",
    "IMPORTS_SYMBOL src/models.ts -> src/util.ts#Base",
    "EXTENDS src/models.ts#User -> src/util.ts#Base",
    "REFERENCES src/models.ts#User.make -> src/models.ts#User",
    "REFERENCES src/app.ts#go -> src/models.ts#Shape",
    "REFERENCES src/app.ts#go -> src/models.ts#User.make",
    "REFERENCES src/app.ts#go -> src/util.ts#helper",
    "REFERENCES src/app.ts#go -> src/util.ts#main",
    "REFERENCES src/util.ts#main -> src/util.ts#helper",
    "UNRESOLVED src/app.ts :: dynamic specifier is not a string literal :: dynamic import",
    "UNRESOLVED src/app.ts :: name is not exported by the target module :: @/barrel:LIMIT",
    "UNRESOLVED src/app.ts :: relative import target not found :: ./does-not-exist",
    "IMPORTS src/a.ts -> src/b.ts",
    "IMPORTS src/b.ts -> src/a.ts",
    "IMPORTS src/b.ts -> src/typeonly.ts",
    "IMPORTS src/typeonly.ts -> src/a.ts",
    "IMPORTS_SYMBOL src/a.ts -> src/b.ts#b",
    "IMPORTS_SYMBOL src/b.ts -> src/a.ts#a",
    "IMPORTS_SYMBOL src/b.ts -> src/typeonly.ts#T",
    "REFERENCES src/app.ts#dyn -> src/app.ts#name",
    "IMPORTS_SYMBOL src/typeonly.ts -> src/a.ts#a",
    "IMPORTS src/lazy1.ts -> src/lazy2.ts",
    "IMPORTS src/lazy2.ts -> src/lazy1.ts",
    "IMPORTS_SYMBOL src/lazy2.ts -> src/lazy1.ts#f",
    "REFERENCES src/a.ts#a -> src/b.ts#b",
    "REFERENCES src/b.ts#b -> src/a.ts#a",
    "REFERENCES src/lazy2.ts#g -> src/lazy1.ts#f",
    "REFERENCES src/typeonly.ts#T -> src/a.ts#a",
  ].sort();

  it("finds exactly the known relationships (precision and recall on the fixture)", async () => {
    const r = await graphOf(files);
    fxs.push(r.fx);
    const s = score(edgeSet(r.graph), expected);
    expect({ extra: s.extra, missing: s.missing }).toEqual({ extra: [], missing: [] });
    expect(s.precision).toBe(1);
    expect(s.recall).toBe(1);
  });

  it("classifies confidence and rule for chained and member references", async () => {
    const r = await graphOf(files);
    fxs.push(r.fx);
    const find = (kind: string, from: string, to: string) => r.graph.edges.find((e) => e.kind === kind && e.from === from && e.to === to)!;
    expect(find("IMPORTS_SYMBOL", "file:src/app.ts", "sym:src/util.ts#helper")).toMatchObject({ confidence: "CONFIRMED", rule: "re-export-chain" });
    expect(find("REFERENCES", "sym:src/app.ts#go", "sym:src/models.ts#User.make").rule).toBe("class-member-access");
    expect(find("REFERENCES", "sym:src/app.ts#go", "sym:src/util.ts#helper").rule).toBe("namespace-member");
    expect(find("REFERENCES", "sym:src/util.ts#main", "sym:src/util.ts#helper").rule).toBe("lexical-scope");
    expect(find("IMPORTS", "file:src/app.ts", "file:src/barrel.ts").evidence[0]).toMatchObject({ path: "src/app.ts", line: 1 });
  });

  it("does not link a shadowed parameter to the import of the same name", async () => {
    const r = await graphOf(files);
    fxs.push(r.fx);
    expect(r.graph.edges.some((e) => e.from === "sym:src/app.ts#run")).toBe(false);
  });

  it("detects runtime cycles and ignores type-only and lazy ones", async () => {
    const r = await graphOf(files);
    fxs.push(r.fx);
    const cycles = r.graph.findCycles((e) => e.kind === "IMPORTS" && !e.meta?.typeOnly && !e.meta?.lazy, (n) => n.kind === "file");
    expect(cycles).toEqual([["file:src/a.ts", "file:src/b.ts"]]);
    const withLazy = r.graph.findCycles((e) => e.kind === "IMPORTS" && !e.meta?.typeOnly, (n) => n.kind === "file");
    expect(withLazy.map((c) => c.join(","))).toContain("file:src/lazy1.ts,file:src/lazy2.ts");
  });

  it("passes structural validation and traverses with explanations", async () => {
    const r = await graphOf(files);
    fxs.push(r.fx);
    expect(r.graph.validate()).toEqual([]);
    const hits = r.graph.traverse(["file:src/util.ts"], { direction: "in", edgeFilter: (e) => e.kind === "IMPORTS" });
    expect([...hits.keys()].sort()).toEqual(["file:src/app.ts", "file:src/barrel.ts", "file:src/models.ts"]);
    expect(hits.get("file:src/app.ts")!.depth).toBe(1);
    const limited = r.graph.traverse(["file:src/models.ts"], { direction: "in", edgeFilter: (e) => e.kind === "IMPORTS", maxDepth: 1 });
    expect([...limited.keys()].sort()).toEqual(["file:src/app.ts", "file:src/barrel.ts"]);
    const deep = r.graph.traverse(["file:src/util.ts"], { direction: "in", edgeFilter: (e) => e.kind === "IMPORTS" });
    expect(r.graph.explain(deep, "file:src/app.ts")).toHaveLength(1);
  });

  it("is deterministic", async () => {
    const a = await graphOf(files);
    const b = await graphOf(files);
    fxs.push(a.fx, b.fx);
    expect(JSON.stringify(a.graph.edges)).toBe(JSON.stringify(b.graph.edges));
  });
});

describe("Python dependency graph on a fixture with known relationships", () => {
  const files = {
    "pkg/__init__.py": `from .core import Engine\nfrom . import utils\n__all__ = ["Engine"]\n`,
    "pkg/core.py": `from .utils import slugify\n\nclass Engine:\n    def run(self):\n        return slugify("x")\n`,
    "pkg/utils.py": `import json\nimport os.path\n\ndef slugify(s):\n    return s\n\n_PRIVATE = 1\n\ndef uses():\n    return os.path.join("a")\n`,
    "pkg/sub/__init__.py": ``,
    "pkg/sub/deep.py": `from ..core import Engine\nfrom .. import utils\nfrom ... import nope\n`,
    "app.py": [
      `import pkg`,
      `import pkg.utils as u`,
      `from pkg import Engine, utils`,
      `from pkg.missing import thing`,
      `import yaml`,
      `import importlib`,
      `from pkg.utils import *`,
      `def main():`,
      `    e = Engine()`,
      `    pkg.utils.slugify("a")`,
      `    u.slugify("b")`,
      `    utils.uses()`,
      `    mod = importlib.import_module(name)`,
      ``,
    ].join("\n"),
    "pkg/a.py": `from pkg import b\n`,
    "pkg/b.py": `from pkg import a\n`,
    "pkg/c.py": `def f():\n    from pkg import d\n`,
    "pkg/d.py": `from pkg import c\n`,
  };
  const expected = [
    "IMPORTS pkg/__init__.py -> pkg/core.py",
    "IMPORTS pkg/__init__.py -> pkg/utils.py",
    "IMPORTS_SYMBOL pkg/__init__.py -> pkg/core.py#Engine",
    "IMPORTS pkg/core.py -> pkg/utils.py",
    "IMPORTS_SYMBOL pkg/core.py -> pkg/utils.py#slugify",
    "REFERENCES pkg/core.py#Engine.run -> pkg/utils.py#slugify",
    "IMPORTS_EXTERNAL pkg/utils.py -> ext:python:json",
    "IMPORTS_EXTERNAL pkg/utils.py -> ext:python:os",
    "IMPORTS pkg/sub/deep.py -> pkg/core.py",
    "IMPORTS pkg/sub/deep.py -> pkg/utils.py",
    "IMPORTS_SYMBOL pkg/sub/deep.py -> pkg/core.py#Engine",
    "UNRESOLVED pkg/sub/deep.py :: relative import resolves to the repository root :: ...",
    "IMPORTS app.py -> pkg/__init__.py",
    "IMPORTS app.py -> pkg/utils.py",
    "IMPORTS_SYMBOL app.py -> pkg/core.py#Engine",
    "IMPORTS_EXTERNAL app.py -> ext:python:yaml",
    "IMPORTS_EXTERNAL app.py -> ext:python:importlib",
    "UNRESOLVED app.py :: module not found inside repository package pkg :: pkg.missing",
    "UNRESOLVED app.py :: star import: uses of the imported names are not tracked :: pkg.utils",
    "UNRESOLVED app.py :: dynamic specifier is not a string literal :: dynamic import",
    "REFERENCES app.py#main -> pkg/core.py#Engine",
    "REFERENCES app.py#main -> pkg/utils.py#slugify",
    "REFERENCES app.py#main -> pkg/utils.py#uses",
    "IMPORTS pkg/a.py -> pkg/b.py",
    "IMPORTS pkg/b.py -> pkg/a.py",
    "IMPORTS pkg/c.py -> pkg/d.py",
    "IMPORTS pkg/d.py -> pkg/c.py",
  ].sort();
  const fxs: FixtureRepo[] = [];
  afterAll(() => fxs.forEach((f) => f.cleanup()));

  it("finds exactly the known relationships (precision and recall on the fixture)", async () => {
    const r = await graphOf(files);
    fxs.push(r.fx);
    const s = score(edgeSet(r.graph), expected);
    expect({ extra: s.extra, missing: s.missing }).toEqual({ extra: [], missing: [] });
  });

  it("detects the runtime cycle and ignores the lazy one", async () => {
    const r = await graphOf(files);
    fxs.push(r.fx);
    const cycles = r.graph.findCycles((e) => e.kind === "IMPORTS" && !e.meta?.typeOnly && !e.meta?.lazy, (n) => n.kind === "file");
    expect(cycles).toEqual([["file:pkg/a.py", "file:pkg/b.py"]]);
  });

  it("passes structural validation", async () => {
    const r = await graphOf(files);
    fxs.push(r.fx);
    expect(r.graph.validate()).toEqual([]);
  });

  it("does not link a shadowed name or a local variable to a module-level import", async () => {
    const r = await graphOf({
      "m.py": `from helpers import work\n\ndef f(work):\n    return work()\n\ndef g():\n    work = 1\n    return work\n\ndef h():\n    return work()\n`,
      "helpers.py": `def work(): pass\n`,
    });
    fxs.push(r.fx);
    const from = r.graph.edges.filter((e) => e.kind === "REFERENCES").map((e) => e.from);
    expect(from).toEqual(["sym:m.py#h"]);
  });
});

describe("workspace packages and unresolved handling", () => {
  it("resolves a workspace package by name as INFERRED and keeps external packages external", async () => {
    const r = await graphOf({
      "package.json": `{"name":"root","workspaces":["packages/*"]}`,
      "packages/core/package.json": `{"name":"@acme/core","main":"dist/index.js"}`,
      "packages/core/src/index.ts": `export const core = 1;\n`,
      "packages/web/src/app.ts": `import { core } from "@acme/core";\nimport react from "react";\nexport const x = core;\n`,
    });
    const imp = r.graph.edges.find((e) => e.kind === "IMPORTS" && e.from === "file:packages/web/src/app.ts");
    expect(imp).toMatchObject({ to: "file:packages/core/src/index.ts", confidence: "INFERRED", rule: "workspace-package-entry" });
    expect(r.graph.edges.some((e) => e.kind === "IMPORTS_EXTERNAL" && e.to === "ext:typescript:react")).toBe(true);
    r.fx.cleanup();
  });

  it("never drops an unparsable file's neighbours and reports missing targets", async () => {
    const r = await graphOf({
      "a.ts": `import { x } from "./broken";\nexport const y = x;\n`,
      "broken.ts": `export const x = ;;; ( {\n`,
    });
    expect(r.graph.nodes.has("file:a.ts")).toBe(true);
    expect(r.graph.edges.some((e) => e.kind === "IMPORTS" && e.to === "file:broken.ts")).toBe(true);
    r.fx.cleanup();
  });
});

describe("destructured require", () => {
  it("links the named symbols of a destructured require, not only the file", async () => {
    const { FixtureRepo } = await import("./fixture.js");
    const { GitRepo } = await import("../src/git.js");
    const { runImpact } = await import("../src/impact.js");
    const fx = new FixtureRepo();
    try {
      const b = fx.commit("b", {
        "src/m7.ts": `export function f7(x: number) { return x + 1; }\nexport function other() { return 0; }\n`,
        "src/a.ts": `const { f7: renamed } = require("./m7");\nexport function a(x: number) { return renamed(x); }\n`,
        "src/c.ts": `const { other } = require("./m7");\nexport function c() { return other(); }\n`,
      });
      const h = fx.commit("h", { "src/m7.ts": `export function f7(x: number) { return x + 99; }\nexport function other() { return 0; }\n` });
      const run = await runImpact(new GitRepo(fx.dir), b, h, { maxDepth: 5 });
      const files = new Set(run.report.impacts.map((i) => i.path));
      expect(files.has("src/a.ts")).toBe(true);
      expect(files.has("src/c.ts")).toBe(false);
    } finally {
      fx.cleanup();
    }
  });
});

describe("require bindings through a namespace-style variable", () => {
  it("propagates a change through `const m = require(...)` and `m.fn()`", async () => {
    const { FixtureRepo } = await import("./fixture.js");
    const { GitRepo } = await import("../src/git.js");
    const { runImpact } = await import("../src/impact.js");
    const fx = new FixtureRepo();
    try {
      const b = fx.commit("b", { "src/m7.ts": `export function f7(x: number) { return x + 1; }\n`, "src/a.ts": `const m = require("./m7");\nexport function a(x: number) { return m.f7(x); }\n`, "src/b.ts": `import * as ns from "./a";\nexport function b(x: number) { return ns.a(x); }\n` });
      const h = fx.commit("h", { "src/m7.ts": `export function f7(x: number) { return x + 99; }\n` });
      const run = await runImpact(new GitRepo(fx.dir), b, h, { maxDepth: 5 });
      const files = new Set(run.report.impacts.map((i) => i.path));
      expect(files.has("src/a.ts")).toBe(true);
      expect(files.has("src/b.ts")).toBe(true);
    } finally {
      fx.cleanup();
    }
  });
});

describe("imports bound inside function bodies", () => {
  it("propagates changes through await import() and nested require", async () => {
    const { FixtureRepo } = await import("./fixture.js");
    const { GitRepo } = await import("../src/git.js");
    const { runImpact } = await import("../src/impact.js");
    const fx = new FixtureRepo();
    try {
      const b = fx.commit("b", {
        "src/m7.ts": `export function f7(x: number) { return x + 1; }\nexport function other() { return 0; }\n`,
        "src/named.ts": `export async function named(x: number) { const { f7 } = await import("./m7"); return f7(x); }\n`,
        "src/ns.ts": `export async function ns(x: number) { const m = await import("./m7"); return m.f7(x); }\n`,
        "src/req.ts": `export function req(x: number) { const { f7 } = require("./m7"); return f7(x); }\n`,
        "src/unrelated.ts": `export async function u() { const { other } = await import("./m7"); return other(); }\n`,
      });
      const h = fx.commit("h", { "src/m7.ts": `export function f7(x: number) { return x + 99; }\nexport function other() { return 0; }\n` });
      const run = await runImpact(new GitRepo(fx.dir), b, h, { maxDepth: 5 });
      const files = new Set(run.report.impacts.map((i) => i.path));
      expect(files.has("src/named.ts")).toBe(true);
      expect(files.has("src/ns.ts")).toBe(true);
      expect(files.has("src/req.ts")).toBe(true);
      expect(files.has("src/unrelated.ts")).toBe(false);
    } finally {
      fx.cleanup();
    }
  });
});
