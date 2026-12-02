import { afterAll, describe, expect, it } from "vitest";
import { analyseSnapshot } from "../src/analyze.js";
import { buildGraph } from "../src/build-graph.js";
import type { DependencyGraph } from "../src/graph.js";
import { GitRepo } from "../src/git.js";
import { resolveTypes, resolveTypesIsolated, type TypeRef } from "../src/type-resolve.js";
import { FixtureRepo } from "./fixture.js";

const fxs: FixtureRepo[] = [];
afterAll(() => fxs.forEach((f) => f.cleanup()));

const NO_CONFIGS = new Map<string, string>();
const f = (path: string, text: string) => ({ path, text });
const strip = (id: string) => id.replace(/^(file|sym):/, "");
const describeRef = (r: TypeRef) => `${r.confidence} ${r.rule} ${r.fromPath}:${r.line} -> ${r.toPath}#${r.toQualifiedName}`;
const refsOf = (files: { path: string; text: string }[]) => resolveTypes(files, NO_CONFIGS).refs.map(describeRef).sort();

async function graphOf(files: Record<string, string>) {
  const fx = new FixtureRepo();
  fxs.push(fx);
  fx.commit("fixture", files);
  const repo = new GitRepo(fx.dir);
  const snap = await analyseSnapshot(repo, "HEAD");
  const built = await buildGraph(repo, snap);
  return built;
}
const typeRefs = (g: DependencyGraph) =>
  g.edges
    .filter((e) => e.kind === "REFERENCES" && e.rule.startsWith("type-") || e.kind === "REFERENCES" && ["possible-override", "interface-member-call", "union-type-member", "super-call", "super-constructor", "untyped-receiver-name-match"].includes(e.rule))
    .map((e) => `${e.confidence} ${e.rule} ${strip(e.from)} -> ${strip(e.to)}`)
    .sort();

describe("type-aware member resolution", () => {
  it("resolves a method call on an imported class instance", () => {
    const refs = refsOf([
      f("src/a.ts", `export class A {\n  m() { return 1; }\n}\n`),
      f("src/b.ts", `import { A } from "./a";\nexport function go() { const a = new A(); return a.m(); }\n`),
    ]);
    expect(refs).toContain("CONFIRMED type-resolved-method src/b.ts:2 -> src/a.ts#A.m");
  });

  it("resolves an inherited method to the class that declares it", () => {
    const refs = refsOf([
      f("src/a.ts", `export class A {\n  m() { return 1; }\n}\n`),
      f("src/b.ts", `import { A } from "./a";\nexport class B extends A {}\nexport function go() { return new B().m(); }\n`),
    ]);
    expect(refs).toContain("CONFIRMED type-resolved-method src/b.ts:3 -> src/a.ts#A.m");
  });

  it("marks overriding methods as possible dynamic-dispatch targets", () => {
    const refs = refsOf([
      f("src/a.ts", `export class A {\n  m() { return 1; }\n}\n`),
      f("src/b.ts", `import { A } from "./a";\nexport class B extends A {\n  m() { return 2; }\n}\n`),
      f("src/c.ts", `import { A } from "./a";\nexport function go(a: A) { return a.m(); }\n`),
    ]);
    expect(refs).toContain("CONFIRMED type-resolved-method src/c.ts:2 -> src/a.ts#A.m");
    expect(refs).toContain("INFERRED possible-override src/c.ts:2 -> src/b.ts#B.m");
  });

  it("attaches an interface member call to the interface and its implementers", () => {
    const refs = refsOf([
      f("src/shape.ts", `export interface Shape {\n  area(): number;\n}\n`),
      f("src/circle.ts", `import { Shape } from "./shape";\nexport class Circle implements Shape {\n  area() { return 3; }\n}\n`),
      f("src/main.ts", `import { Shape } from "./shape";\nexport function show(s: Shape) { return s.area(); }\n`),
    ]);
    expect(refs).toContain("CONFIRMED interface-member-call src/main.ts:2 -> src/shape.ts#Shape");
    expect(refs).toContain("INFERRED possible-override src/main.ts:2 -> src/circle.ts#Circle.area");
  });

  it("resolves explicit constructors through new and super", () => {
    const refs = refsOf([
      f("src/a.ts", `export class A {\n  constructor(readonly x: number) {}\n  m() { return this.x; }\n}\n`),
      f("src/b.ts", `import { A } from "./a";\nexport class B extends A {\n  constructor() { super(1); }\n}\nexport function go() { return new A(2).m(); }\n`),
    ]);
    expect(refs).toContain("CONFIRMED type-resolved-constructor src/b.ts:5 -> src/a.ts#A.constructor");
    expect(refs).toContain("CONFIRMED super-constructor src/b.ts:3 -> src/a.ts#A.constructor");
  });

  it("resolves super method calls", () => {
    const refs = refsOf([
      f("src/a.ts", `export class A {\n  m() { return 1; }\n}\n`),
      f("src/b.ts", `import { A } from "./a";\nexport class B extends A {\n  m() { return super.m() + 1; }\n}\n`),
    ]);
    expect(refs).toContain("CONFIRMED super-call src/b.ts:3 -> src/a.ts#A.m");
    expect(refs.some((r) => r.includes("possible-override") && r.includes("-> src/b.ts#B.m"))).toBe(false);
  });

  it("resolves calls on factory return values", () => {
    const refs = refsOf([
      f("src/a.ts", `export class A {\n  m() { return 1; }\n}\nexport function makeA(): A { return new A(); }\n`),
      f("src/b.ts", `import { makeA } from "./a";\nexport function go() { return makeA().m(); }\n`),
    ]);
    expect(refs).toContain("CONFIRMED type-resolved-method src/b.ts:2 -> src/a.ts#A.m");
  });

  it("keeps union receivers explicitly uncertain", () => {
    const refs = refsOf([
      f("src/a.ts", `export class A {\n  m() { return 1; }\n}\n`),
      f("src/b.ts", `export class B {\n  m() { return 2; }\n}\n`),
      f("src/c.ts", `import { A } from "./a";\nimport { B } from "./b";\nexport function go(x: A | B) { return x.m(); }\n`),
    ]);
    expect(refs).toContain("INFERRED union-type-member src/c.ts:3 -> src/a.ts#A.m");
    expect(refs).toContain("INFERRED union-type-member src/c.ts:3 -> src/b.ts#B.m");
    expect(refs.some((r) => r.startsWith("CONFIRMED") && r.includes("#A.m"))).toBe(false);
  });

  it("records calls on any-typed receivers as dynamic instead of resolving them", () => {
    const r = resolveTypes([f("src/a.ts", `export function go(x: any) { return x.save(); }\n`)], NO_CONFIGS);
    expect(r.refs).toEqual([]);
    expect(r.dynamicCalls).toEqual([{ fromPath: "src/a.ts", line: 1, name: "save" }]);
    expect(r.stats.untypedReceivers).toBe(1);
  });

  it("reports a wide dispatch instead of listing hundreds of overrides", () => {
    const files = [f("src/a.ts", `export class A {\n  m() { return 1; }\n}\n`), f("src/use.ts", `import { A } from "./a";\nexport function go(a: A) { return a.m(); }\n`)];
    for (let i = 0; i < 8; i++) files.push(f(`src/sub${i}.ts`, `import { A } from "./a";\nexport class S${i} extends A {\n  m() { return ${i}; }\n}\n`));
    const r = resolveTypes(files, NO_CONFIGS);
    expect(r.refs.filter((x) => x.rule === "possible-override")).toEqual([]);
    expect(r.wideDispatches).toEqual([{ fromPath: "src/use.ts", line: 2, name: "m", targets: 6 }]);
    expect(r.stats.wideDispatches).toBe(1);
    // the static target is still resolved and confirmed
    expect(refsOf(files)).toContain("CONFIRMED type-resolved-method src/use.ts:2 -> src/a.ts#A.m");
  });

  it("skips repositories over the file limit with a reason", () => {
    const r = resolveTypes([f("a.ts", `export const a = 1;\n`)], NO_CONFIGS, { maxFiles: 0 });
    expect(r.stats.enabled).toBe(false);
    expect(r.stats.note).toMatch(/exceed the type resolution limit/);
  });
});

describe("type resolution isolation", () => {
  it("survives a pathological hierarchy that exhausts the checker's heap", async () => {
    // 800 classes in an inheritance chain, each adding a uniquely named method: this crashed the host process
    // with an out-of-memory error before resolution was isolated.
    const files = [];
    for (let i = 0; i < 800; i++) {
      files.push({
        path: `src/m${i}.ts`,
        text: `${i > 0 ? `import { C${i - 1} } from "./m${i - 1}";\n` : ""}export class C${i} ${i > 0 ? `extends C${i - 1}` : ""} {\n  m${i}() {\n    ${i > 0 ? `const x = new C${i - 1}();\n    x.m${i - 1}();\n    ` : ""}return ${i};\n  }\n}\n`,
      });
    }
    const r = await resolveTypesIsolated(files, NO_CONFIGS, { maxMemoryMb: 128 });
    expect(r.stats.enabled).toBe(false);
    expect(r.stats.note).toMatch(/failed in isolation|exited/);
    // and the host process is alive to say so
  }, 90000);

  it("stops resolution that exceeds the time limit", async () => {
    const r = await resolveTypesIsolated([f("a.ts", `export const a = 1;\n`)], NO_CONFIGS, { maxDurationMs: 1 });
    expect(r.stats.enabled).toBe(false);
    expect(r.stats.note).toMatch(/time limit/);
  });
});

describe("type resolution in the dependency graph", () => {
  it("adds REFERENCES edges with evidence and reports stats", async () => {
    const { graph, stats } = await graphOf({
      "src/shape.ts": `export interface Shape {\n  area(): number;\n}\n`,
      "src/circle.ts": `import { Shape } from "./shape";\nexport class Circle implements Shape {\n  area() { return 3; }\n}\n`,
      "src/main.ts": `import { Shape } from "./shape";\nimport { Circle } from "./circle";\nexport function show(s: Shape) { return s.area(); }\nexport const c = new Circle();\n`,
    });
    expect(stats.typeResolution.enabled).toBe(true);
    expect(stats.typeResolution.calls).toBeGreaterThan(0);
    const refs = typeRefs(graph);
    expect(refs).toContain("CONFIRMED interface-member-call src/main.ts#show -> src/shape.ts#Shape");
    expect(refs).toContain("INFERRED possible-override src/main.ts#show -> src/circle.ts#Circle.area");
    expect(graph.typeResolution).toMatchObject({ enabled: true, dynamicCalls: [] });
    const edge = graph.edges.find((e) => e.rule === "interface-member-call")!;
    expect(edge.evidence[0]).toMatchObject({ path: "src/main.ts", line: 3 });
    expect(edge.meta?.uses).toEqual(["call"]);
  });

  it("links calls on any-typed values by name only when few methods share it", async () => {
    const { graph } = await graphOf({
      "src/store.ts": `export class Store {\n  save() { return 1; }\n}\n`,
      "src/handler.ts": `export function go(x: any) { return x.save(); }\nexport function stop(y: any) { return y.halt(); }\n`,
    });
    const refs = typeRefs(graph);
    expect(refs).toContain("INFERRED untyped-receiver-name-match src/handler.ts#go -> src/store.ts#Store.save");
    // halt has no same-named method in the repository, so it stays a recorded dynamic call with no edge.
    expect(refs.some((r) => r.includes("halt"))).toBe(false);
    expect(graph.typeResolution?.dynamicCalls).toEqual([
      { path: "src/handler.ts", line: 1, name: "save" },
      { path: "src/handler.ts", line: 2, name: "halt" },
    ]);
  });

  it("does not name-match when many methods share the name", async () => {
    const cls = (n: string) => `export class C${n} {\n  run() { return ${n}; }\n}\n`;
    const { graph } = await graphOf({
      "src/a.ts": cls(1),
      "src/b.ts": cls(2),
      "src/c.ts": cls(3),
      "src/d.ts": cls(4),
      "src/h.ts": `export function go(x: any) { return x.run(); }\n`,
    });
    expect(typeRefs(graph).some((r) => r.includes("untyped-receiver-name-match"))).toBe(false);
    expect(graph.typeResolution?.dynamicCalls).toEqual([{ path: "src/h.ts", line: 1, name: "run" }]);
  });

  it("surfaces wide dispatches on the graph so impact can stay honest", async () => {
    const files: Record<string, string> = {
      "src/a.ts": `export class A {\n  m() { return 1; }\n}\n`,
      "src/use.ts": `import { A } from "./a";\nexport function go(a: A) { return a.m(); }\n`,
    };
    for (let i = 0; i < 7; i++) files[`src/sub${i}.ts`] = `import { A } from "./a";\nexport class S${i} extends A {\n  m() { return ${i}; }\n}\n`;
    const { graph } = await graphOf(files);
    expect(graph.typeResolution?.wideDispatches).toEqual([{ path: "src/use.ts", line: 2, name: "m", targets: 6 }]);
  });

  it("can be turned off", async () => {
    const fx = new FixtureRepo();
    fxs.push(fx);
    fx.commit("fixture", { "src/a.ts": `export class A {\n  m() { return 1; }\n}\n` });
    const repo = new GitRepo(fx.dir);
    const snap = await analyseSnapshot(repo, "HEAD");
    const { graph, stats } = await buildGraph(repo, snap, { types: "off" });
    expect(stats.typeResolution.enabled).toBe(false);
    expect(graph.typeResolution).toBeUndefined();
  });
});
