import { describe, expect, it } from "vitest";
import { extractTypeScript } from "../src/adapters/typescript.js";
import { parseFiles } from "../src/parse.js";

const sym = (r: ReturnType<typeof extractTypeScript>, q: string) => r.symbols.find((s) => s.qualifiedName === q);

describe("TypeScript extraction", () => {
  it("extracts functions, classes, methods and marks exports", () => {
    const r = extractTypeScript(
      "a.ts",
      `export function add(a: number, b = 1, ...rest: number[]): number { return a + b; }
function hidden() {}
export class Repo<T> extends Base implements Store {
  static create(): Repo<unknown> { return new Repo(); }
  private secret() {}
  find(id?: string) { return id; }
  constructor(readonly name: string) { super(); }
  get size(): number { return 1; }
}
export const arrow = (x: number) => x * 2;
export const PI = 3.14;
export interface User { id: string; name?: string; readonly age: number }
export type Id = string | number;
export enum Color { Red, Green }
`,
    );
    expect(r.status).toBe("ok");
    const add = sym(r, "add")!;
    expect(add.exported).toBe(true);
    expect(add.params?.map((p) => [p.name, p.optional, p.hasDefault, p.kind])).toEqual([
      ["a", false, false, "positional"],
      ["b", true, true, "positional"],
      ["rest", true, false, "rest"],
    ]);
    expect(add.signature).toBe("add(a: number, b = 1, ...rest: number[]): number");
    expect(sym(r, "hidden")!.exported).toBe(false);
    expect(sym(r, "Repo")!.signature).toContain("extends Base");
    expect(sym(r, "Repo.create")!.isStatic).toBe(true);
    expect(sym(r, "Repo.secret")!.exported).toBe(false);
    expect(sym(r, "Repo.find")!.exported).toBe(true);
    expect(sym(r, "Repo.constructor")).toBeDefined();
    expect(sym(r, "Repo.get size")).toBeDefined();
    expect(sym(r, "arrow")!.kind).toBe("function");
    expect(sym(r, "PI")!.kind).toBe("variable");
    expect(sym(r, "User")!.members).toEqual([
      { name: "id", optional: false, readonly: false, type: "string" },
      { name: "name", optional: true, readonly: false, type: "string" },
      { name: "age", optional: false, readonly: true, type: "number" },
    ]);
    expect(sym(r, "Color")!.kind).toBe("enum");
    expect(r.exports.map((e) => e.name).sort()).toEqual(["Color", "Id", "PI", "Repo", "User", "add", "arrow"]);
  });

  it("records spans with 1-based lines", () => {
    const r = extractTypeScript("a.ts", `\n\nexport function f() {\n  return 1;\n}\n`);
    const f = sym(r, "f")!;
    expect([f.startLine, f.endLine]).toEqual([3, 5]);
  });

  it("extracts every import and re-export form", () => {
    const r = extractTypeScript(
      "a.ts",
      `import def, { a as b, c } from "./m";
import * as ns from "pkg";
import type { T } from "./types";
import "./side-effect";
export { x as y } from "./x";
export * from "./all";
export * as util from "./util";
import fs = require("fs");
`,
    );
    const byLine = r.imports.map((i) => [i.specifier, i.kind, i.names.map((n) => `${n.imported}:${n.local}`).join(","), Boolean(i.typeOnly)]);
    expect(byLine).toEqual([
      ["./m", "static", "default:def,a:b,c:c", false],
      ["pkg", "static", "*:ns", false],
      ["./types", "static", "T:T", true],
      ["./side-effect", "static", "", false],
      ["./x", "reexport", "x:y", false],
      ["./all", "reexport", "*:*", false],
      ["./util", "reexport", "*:util", false],
      ["fs", "require", "=:fs", false],
    ]);
    expect(r.exports.filter((e) => e.from).map((e) => [e.name, e.kind, e.from])).toEqual([
      ["y", "reexport", "./x"],
      ["*", "star", "./all"],
      ["util", "reexport", "./util"],
    ]);
  });

  it("flags non-literal dynamic imports and require as unresolvable, never drops them", () => {
    const r = extractTypeScript(
      "a.js",
      `const lazy = () => import("./lazy");
const name = "x";
const m = require("./cjs");
function load() { return require(name); }
const d = import(\`./\${name}\`);
`,
    );
    expect(r.imports.map((i) => [i.specifier, i.kind, i.resolvable, Boolean(i.nested)])).toEqual([
      ["./lazy", "dynamic", true, true],
      ["./cjs", "require", true, false],
      ["", "require", false, true],
      ["", "dynamic", false, false],
    ]);
  });

  it("marks local declarations exported via export lists and default", () => {
    const r = extractTypeScript("a.ts", `function f() {}\nclass K {}\nexport { f as g };\nexport default K;\n`);
    expect(sym(r, "f")!.exported).toBe(true);
    expect(sym(r, "K")!.exported).toBe(true);
    expect(r.exports.map((e) => [e.name, e.localName])).toEqual([["g", "f"], ["default", "K"]]);
  });

  it("merges overloads into one symbol carrying every overload signature", () => {
    const r = extractTypeScript("a.ts", `export function f(a: string): string;\nexport function f(a: number): number;\nexport function f(a: any): any { return a; }\n`);
    expect(r.symbols.filter((s) => s.name === "f")).toHaveLength(1);
    const f = sym(r, "f")!;
    expect(f.signature).toBe("f(a: string): string | f(a: number): number");
    expect([f.startLine, f.endLine]).toEqual([1, 3]);
  });

  it("ignores whitespace and comments in the body hash but not code", () => {
    const h = (src: string) => sym(extractTypeScript("a.ts", src), "f")!.bodyHash;
    expect(h("function f(){return 1}")).toBe(h("function f() {\n  // note\n  return 1; /* x */\n}"));
    expect(h("function f(){return 1}")).not.toBe(h("function f(){return 2}"));
  });

  it("recovers symbols around a syntax error and reports partial", () => {
    const r = extractTypeScript("a.ts", `export function good() { return 1; }\nexport function bad( { \nexport function after() {}\n`);
    expect(r.status).toBe("partial");
    expect(r.diagnostics.length).toBeGreaterThan(0);
    expect(sym(r, "good")).toBeDefined();
  });

  it("handles TSX and JSX", () => {
    const r = extractTypeScript("c.tsx", `export const C = ({ n }: { n: number }) => <div>{n}</div>;\n`);
    expect(r.status).toBe("ok");
    expect(sym(r, "C")!.kind).toBe("function");
  });

  it("does not hang or throw on empty and garbage input", async () => {
    expect(extractTypeScript("a.ts", "").status).toBe("ok");
    expect(() => extractTypeScript("a.ts", "}{)(\u0000\u0001 @@@ ###")).not.toThrow();
    const deep = "[".repeat(20000);
    const out = await parseFiles([{ key: "deep", path: "deep.ts", language: "typescript", text: deep }]);
    expect(["partial", "failed"]).toContain(out.get("deep")!.status);
  });
});
