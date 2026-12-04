import { afterAll, describe, expect, it } from "vitest";
import { analyseImpact } from "../src/impact.js";
import { GitRepo } from "../src/git.js";
import { FixtureRepo } from "./fixture.js";

const fxs: FixtureRepo[] = [];
afterAll(() => fxs.forEach((f) => f.cleanup()));

const BASE = {
  "package.json": JSON.stringify({ name: "x", dependencies: { left: "1.0.0", right: "2.0.0" } }),
  "src/core.ts": `export function price(n: number): number { return n * 2; }\nexport function unused(): number { return 1; }\nexport class Cart {\n  total() { return price(1); }\n  static make() { return new Cart(); }\n}\nexport const LABEL = "a";\n`,
  "src/checkout.ts": `import { price } from "./core";\nexport function pay(n: number) { return price(n) + 1; }\n`,
  "src/report.ts": `import { pay } from "./checkout";\nexport function report() { return pay(2); }\n`,
  "src/other.ts": `import { unused } from "./core";\nexport const o = () => unused();\n`,
  "src/stars.ts": `export * from "./core";\n`,
  "src/main.ts": `import { report } from "./report";\nexport const run = () => report();\n`,
  "src/cart-user.ts": `import { Cart } from "./core";\nexport const c = Cart.make();\n`,
  "schema.sql": `create table a (id int);\n`,
  "app/base.py": `def helper():\n    return 1\n`,
  "app/use.py": `from app.base import helper\n\ndef go():\n    return helper()\n`,
  "app/__init__.py": ``,
  "app/star.py": `from app.base import *\n`,
};

async function scenario(change: Record<string, string | null>, depth = 5, options?: { types?: "auto" | "off" }) {
  const fx = new FixtureRepo();
  fxs.push(fx);
  const base = fx.commit("base", BASE);
  const head = fx.commit("head", change);
  return analyseImpact(new GitRepo(fx.dir), base, head, { maxDepth: depth, ...options });
}
const ids = (r: { impacts: { node: string }[] }) => r.impacts.map((i) => i.node.replace(/^(file|sym):/, ""));

describe("impact analysis", () => {
  it("lists direct and indirect dependants of a modified function with explaining paths", async () => {
    const r = await scenario({ "src/core.ts": BASE["src/core.ts"].replace("n * 2", "n * 3") });
    expect(r.seeds.map((s) => `${s.change} ${s.symbol}`)).toEqual(["modified price"]);
    expect(ids(r)).toEqual(expect.arrayContaining(["src/checkout.ts", "src/checkout.ts#pay", "src/core.ts#Cart.total", "src/report.ts", "src/report.ts#report", "src/main.ts", "src/main.ts#run"]));
    expect(ids(r)).not.toContain("src/other.ts");
    expect(ids(r)).not.toContain("src/core.ts#unused");
    const pay = r.impacts.find((i) => i.node === "sym:src/checkout.ts#pay")!;
    expect(pay).toMatchObject({ level: "direct", depth: 1, confidence: "CONFIRMED", potentiallyBreaking: false });
    expect(pay.chain.at(-1)).toMatchObject({ kind: "REFERENCES", from: "sym:src/checkout.ts#pay", to: "sym:src/core.ts#price" });
    expect(pay.chain[0]!.evidence[0]).toMatchObject({ path: "src/checkout.ts" });
    const run = r.impacts.find((i) => i.node === "sym:src/main.ts#run")!;
    expect(run.level).toBe("indirect");
    expect(run.chain.map((s) => s.from.replace("sym:", ""))).toEqual(["src/main.ts#run", "src/report.ts#report", "src/checkout.ts#pay"]);
    expect(r.summary.potentiallyBreaking).toBe(0);
  });

  it("respects the traversal depth", async () => {
    const r = await scenario({ "src/core.ts": BASE["src/core.ts"].replace("n * 2", "n * 3") }, 1);
    expect(r.impacts.every((i) => i.depth === 1)).toBe(true);
    expect(ids(r)).not.toContain("src/main.ts#run");
  });

  it("flags dependants of a changed signature as potentially breaking", async () => {
    const r = await scenario({ "src/core.ts": BASE["src/core.ts"].replace("price(n: number)", "price(n: number, tax: number)") });
    expect(r.seeds[0]).toMatchObject({ change: "signature_changed", potentiallyBreaking: true });
    const pay = r.impacts.find((i) => i.node === "sym:src/checkout.ts#pay")!;
    expect(pay.potentiallyBreaking).toBe(true);
    expect(r.impacts.find((i) => i.node === "sym:src/main.ts#run")!.potentiallyBreaking).toBe(false);
  });

  it("finds users of a deleted function through the base graph", async () => {
    const r = await scenario({ "src/core.ts": BASE["src/core.ts"].replace(/export function price[^\n]*\n/, "").replace("return price(1)", "return 1") });
    expect(r.seeds.map((s) => `${s.change} ${s.symbol}`)).toContain("deleted price");
    expect(ids(r)).toContain("src/checkout.ts#pay");
    expect(r.impacts.find((i) => i.node === "sym:src/checkout.ts#pay")!.potentiallyBreaking).toBe(true);
  });

  it("does not report dependants for an added symbol", async () => {
    const r = await scenario({ "src/core.ts": BASE["src/core.ts"] + `export function fresh() { return 1; }\n` });
    expect(r.seeds.map((s) => `${s.change} ${s.symbol}`)).toEqual(["added fresh"]);
    expect(r.impacts).toEqual([]);
  });

  it("treats module level edits as a file level change reaching importers", async () => {
    const r = await scenario({ "src/core.ts": BASE["src/core.ts"].replace('"a"', '"b"') });
    expect(r.seeds.map((s) => `${s.change} ${s.symbol ?? s.path}`)).toContain("modified LABEL");
  });

  it("reports import and dependency changes", async () => {
    const r = await scenario({
      "src/checkout.ts": `import { price, unused } from "./core";\nexport function pay(n: number) { return price(n) + unused(); }\n`,
      "package.json": JSON.stringify({ name: "x", dependencies: { left: "1.1.0", added: "3.0.0" } }),
    });
    expect(r.importChanges).toEqual([{ path: "src/checkout.ts", added: ["./core:unused"], removed: [] }]);
    expect(r.dependencyChanges.map((d) => `${d.kind} ${d.name}`)).toEqual(["added added", "changed left", "removed right"]);
  });

  it("says what it cannot know", async () => {
    const r = await scenario({
      "app/base.py": `def helper():\n    return 2\n`,
      "schema.sql": `create table a (id int, b int);\n`,
      "src/core.ts": BASE["src/core.ts"].replace("total() { return price(1); }", "total() { return price(2); }"),
    });
    const reasons = r.insufficient.map((i) => `${i.path ?? ""} ${i.reason}`).join("\n");
    expect(reasons).toContain("schema.sql");
    expect(reasons).toMatch(/app\/star\.py.*star import of changed module app\/base\.py/);
    // Cart.total is TypeScript: the type checker tracks instance calls, so no instance-method caveat is reported.
    expect(reasons).not.toMatch(/instance method Cart\.total changed/);
    expect(ids(r)).toContain("app/use.py#go");
  });

  it("reports the instance-method caveat when type resolution is off", async () => {
    const r = await scenario({ "src/core.ts": BASE["src/core.ts"].replace("total() { return price(1); }", "total() { return price(2); }") }, 5, { types: "off" });
    const reasons = r.insufficient.map((i) => i.reason).join("\n");
    expect(reasons).toMatch(/instance method Cart\.total changed: type resolution did not run/);
  });

  it("ignores formatting-only changes", async () => {
    const r = await scenario({ "src/core.ts": BASE["src/core.ts"].replace("return n * 2;", "return   n * 2 ; /* note */") });
    expect(r.seeds).toEqual([]);
    expect(r.impacts).toEqual([]);
  });
});

describe("type-only dependants behind a value dependant of a typed change", () => {
  it("does not crash and reports the type-only dependant", async () => {
    const fx = new FixtureRepo();
    fxs.push(fx);
    const base = fx.commit("base", {
      "src/a.ts": `export function isC(o: unknown): boolean {\n  return !!(o && (o as any).effect);\n}\n`,
      "src/store.ts": `import { isC } from "./a";\nexport function useStore() {\n  return { ok: isC(1) };\n}\n`,
      "src/types.ts": `import { useStore } from "./store";\nexport type Store = ReturnType<typeof useStore>;\n`,
    });
    const head = fx.commit("head", { "src/a.ts": `export function isC(o: unknown): boolean {\n  return !!(o || (o as any).effect);\n}\n` });
    const report = await analyseImpact(new GitRepo(fx.dir), base, head, { maxDepth: 5 });
    expect(report.impacts.some((i) => i.path === "src/store.ts")).toBe(true);
    for (const i of report.impacts) expect(i.chain.length).toBeGreaterThan(0);
  });
});
