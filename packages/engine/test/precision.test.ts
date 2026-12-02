import { afterAll, describe, expect, it } from "vitest";
import { analyseImpact, type ImpactReport } from "../src/impact.js";
import { GitRepo } from "../src/git.js";
import { FixtureRepo } from "./fixture.js";

const fxs: FixtureRepo[] = [];
afterAll(() => fxs.forEach((f) => f.cleanup()));

async function run(base: Record<string, string>, change: Record<string, string | null>, depth = 5): Promise<ImpactReport> {
  const fx = new FixtureRepo();
  fxs.push(fx);
  const b = fx.commit("base", base);
  const h = fx.commit("head", change);
  return analyseImpact(new GitRepo(fx.dir), b, h, { maxDepth: depth });
}
const node = (r: ImpactReport, n: string) => [...r.impacts, ...r.excluded].find((i) => i.node === n);

const CORE = `export function price(n: number): number { return n * 2; }\nexport function other(): number { return 1; }\n`;
const MOD = (s: string) => s.replace("n * 2", "n * 3");

describe("impact precision: imported but unused", () => {
  const base = {
    "src/core.ts": CORE,
    "src/user.ts": `import { price } from "./core";\nexport const u = () => price(1);\n`,
    "src/idle.ts": `import { price } from "./core";\nexport const i = 1;\n`,
  };
  it("does not count a file that imports the changed symbol and never uses it", async () => {
    const r = await run(base, { "src/core.ts": MOD(CORE) });
    expect(r.affectedFiles).toEqual(["src/user.ts"]);
    expect(r.nonImpactedFiles.map((f) => `${f.path}:${f.status}`)).toEqual(["src/idle.ts:import-only"]);
    const idle = node(r, "file:src/idle.ts")!;
    expect(idle).toMatchObject({ classification: "import_dependency", status: "import-only" });
    expect(idle.statusReason).toContain("no use of it was found");
  });
  it("still reports the import when the imported symbol is deleted, because the import fails", async () => {
    const r = await run(base, { "src/core.ts": `export function other(): number { return 1; }\n` });
    expect(r.affectedFiles).toContain("src/idle.ts");
    expect(node(r, "file:src/idle.ts")).toMatchObject({ classification: "import_dependency", status: "confirmed" });
  });
});

describe("impact classification and evidence", () => {
  const base = {
    "src/core.ts": CORE,
    "src/a.ts": `import { price } from "./core";\nexport function a() { return price(1); }\n`,
    "src/b.ts": `import { a } from "./a";\nexport function b() { return a(); }\n`,
  };
  it("labels direct and transitive references", async () => {
    const r = await run(base, { "src/core.ts": MOD(CORE) });
    expect(node(r, "sym:src/a.ts#a")).toMatchObject({ classification: "direct_reference", status: "confirmed", depth: 1 });
    expect(node(r, "sym:src/b.ts#b")).toMatchObject({ classification: "transitive_reference", status: "confirmed", depth: 2 });
  });
  it("gives every impact evidence with a source line and an explanation", async () => {
    const r = await run(base, { "src/core.ts": MOD(CORE) });
    for (const i of [...r.impacts, ...r.excluded]) {
      expect(i.evidence.length).toBe(i.chain.length);
      expect(i.evidence.every((e) => e.path.length > 0 && e.line >= 1 && e.note.length > 0)).toBe(true);
      expect(i.explanation.length).toBeGreaterThan(0);
      expect(i.statusReason.length).toBeGreaterThan(0);
    }
    expect(node(r, "sym:src/b.ts#b")!.explanation).toContain("calls");
  });
  it("keeps status and classification consistent", async () => {
    const r = await run(base, { "src/core.ts": MOD(CORE) });
    for (const i of [...r.impacts, ...r.excluded]) {
      expect(i.status === "uncertain").toBe(i.classification === "uncertain_dependency");
    }
    expect(Object.values(r.summary.byClassification).reduce((a, b) => a + b, 0)).toBe(r.impacts.length);
  });
});

describe("impact precision: type-only references", () => {
  const typed = `export function make(n: number): number { return n; }\n`;
  const user = `import { make } from "./m";\nexport type T = ReturnType<typeof make>;\n`;
  it("excludes type-only users when the body changes and the return type is declared", async () => {
    const r = await run({ "src/m.ts": typed, "src/t.ts": user }, { "src/m.ts": typed.replace("return n;", "return n + 1;") });
    expect(node(r, "sym:src/t.ts#T")).toMatchObject({ status: "type-only" });
    expect(r.affectedFiles).not.toContain("src/t.ts");
  });
  it("keeps type-only users as uncertain when the type is inferred", async () => {
    const inferred = `export function make(n: number) { return n; }\n`;
    const r = await run({ "src/m.ts": inferred, "src/t.ts": user }, { "src/m.ts": inferred.replace("return n;", "return String(n);") });
    expect(node(r, "sym:src/t.ts#T")).toMatchObject({ classification: "uncertain_dependency", status: "uncertain" });
    expect(r.affectedFiles).toContain("src/t.ts");
    expect(r.uncertainFiles).toContain("src/t.ts");
  });
  it("counts type-only users when the signature changes", async () => {
    const r = await run({ "src/m.ts": typed, "src/t.ts": user }, { "src/m.ts": typed.replace("n: number", "n: string") });
    expect(node(r, "sym:src/t.ts#T")?.status).toBe("confirmed");
  });
});

describe("impact classification: structural, load-time and uncertain", () => {
  it("labels subclasses as structural dependencies", async () => {
    const base = { "src/base.ts": `export class Base {\n  x = 1;\n}\n`, "src/sub.ts": `import { Base } from "./base";\nexport class Sub extends Base {}\n` };
    const r = await run(base, { "src/base.ts": `export class Base {\n  x = 2;\n}\n` });
    expect(node(r, "sym:src/sub.ts#Sub")).toMatchObject({ classification: "structural_dependency", status: "confirmed" });
  });
  it("treats importers of changed top-level code as load-time dependants", async () => {
    const base = { "src/init.ts": `export const x = 1;\nconsole.log("a");\n`, "src/app.ts": `import { x } from "./init";\nexport const y = () => 1;\n` };
    const r = await run(base, { "src/init.ts": `export const x = 1;\nconsole.log("b");\n` });
    expect(node(r, "file:src/app.ts")).toMatchObject({ classification: "import_dependency", status: "confirmed" });
    expect(node(r, "file:src/app.ts")!.statusReason).toContain("top-level code");
  });
  it("does not treat a TYPE_CHECKING-only import as a load-time dependency", async () => {
    const base = {
      "pkg/__init__.py": "",
      "pkg/init.py": `X = 1\nprint("a")\n`,
      "pkg/app.py": `from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from pkg.init import X\n\ndef f(v: "X"):\n    return v\n`,
    };
    const r = await run(base, { "pkg/init.py": `X = 1\nprint("b")\n` });
    expect(node(r, "file:pkg/app.py")).toMatchObject({ status: "type-only" });
  });
  it("reports a star import of a changed module as uncertain instead of silently dropping it", async () => {
    const base = { "app/__init__.py": "", "app/base.py": `def helper():\n    return 1\n`, "app/star.py": `from app.base import *\n` };
    const r = await run(base, { "app/base.py": `def helper():\n    return 2\n` });
    expect(node(r, "file:app/star.py")).toMatchObject({ classification: "uncertain_dependency", status: "uncertain", confidence: "UNRESOLVED" });
    expect(r.uncertainFiles).toContain("app/star.py");
    expect(r.insufficient.some((x) => x.reason.includes("star import"))).toBe(true);
  });
  it("marks imports bound inside functions as uncertain", async () => {
    const base = { "src/m.ts": `export function f(x: number) { return x; }\n`, "src/lazy.ts": `export async function g(x: number) { const { f } = await import("./m"); return f(x); }\n` };
    const r = await run(base, { "src/m.ts": `export function f(x: number) { return x + 1; }\n` });
    expect(node(r, "file:src/lazy.ts")).toMatchObject({ classification: "uncertain_dependency", status: "uncertain" });
  });
});
