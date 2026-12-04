import { afterAll, describe, expect, it } from "vitest";
import { assess } from "../src/assess.js";
import { GitRepo } from "../src/git.js";
import { FixtureRepo } from "./fixture.js";

const fxs: FixtureRepo[] = [];
afterAll(() => fxs.forEach((f) => f.cleanup()));

const BASE = {
  "package.json": JSON.stringify({ name: "x", dependencies: { lib: "^1.2.0", gone: "1.0.0", same: "2.0.0" } }),
  "src/api.ts": [
    `export function create(name: string, size: number): string { return name + size; }`,
    `export function opt(a: string): string { return a; }`,
    `export function order(a: string, b: number) { return a + b; }`,
    `export function typed(a: string) { return a; }`,
    `export function gone() { return 1; }`,
    `export function oldName(x: number) { return x * 2 + 1; }`,
    `export function body(x: number) { return x + 1; }`,
    `export interface Opts { a: string; b?: number; c: boolean }`,
    `function internal(a: string) { return a; }`,
    `export const keep = () => internal("x");`,
    ``,
  ].join("\n"),
  "src/use.ts": `import { create, opt, order, typed, gone, oldName, body, Opts } from "./api";\nexport function use(o: Opts) { return create("a", 1) + opt("b") + order("a", 1) + typed("t") + gone() + oldName(1) + body(1); }\n`,
  "tests/use.test.ts": `import { it } from "vitest";\nimport { use } from "../src/use";\nit("u", () => { use({ a: "x", c: true }); });\n`,
  "migrations/001.sql": `create table users (id int, email text);\n`,
  "src/auth/login.ts": `export function login() { return 1; }\n`,
};

async function run(change: Record<string, string | null>) {
  const fx = new FixtureRepo();
  fxs.push(fx);
  const base = fx.commit("base", BASE);
  const head = fx.commit("head", change);
  return assess(new GitRepo(fx.dir), base, head);
}
const rules = (a: Awaited<ReturnType<typeof run>>) => a.breaking.map((b) => `${b.rule}:${b.component.symbol ?? b.component.path}`).sort();

describe("breaking change detection", () => {
  it("applies named rules to exported signatures and ignores compatible edits", async () => {
    const src = BASE["src/api.ts"]
      .replace("create(name: string, size: number)", "create(name: string, size: number, mode: string)")
      .replace("opt(a: string)", "opt(a: string, extra?: number)")
      .replace("order(a: string, b: number)", "order(b: number, a: string)")
      .replace("typed(a: string)", "typed(a: number)")
      .replace(/export function gone[^\n]*\n/, "")
      .replace("oldName(x: number) { return x * 2 + 1; }", "newName(x: number) { return x * 2 + 1; }")
      .replace("return x + 1; }", "return x + 2; }")
      .replace("c: boolean }", "d: string }")
      .replace("internal(a: string)", "internal(a: string, z: number)");
    const a = await run({ "src/api.ts": src });
    expect(rules(a)).toEqual([
      "interface_member_removed:Opts",
      "interface_required_member_added:Opts",
      "param_reordered:order",
      "param_type_changed:typed",
      "removed_export:gone",
      "renamed_symbol:oldName",
      "required_param_added:create",
    ]);
    expect(rules(a).some((r) => r.includes("opt") || r.includes("body") || r.includes("internal"))).toBe(false);
    const create = a.breaking.find((b) => b.rule === "required_param_added")!;
    expect(create).toMatchObject({ severity: "high", dependants: { direct: 1 } });
    expect(create.evidence.map((e) => e.note).join(" ")).toContain("before:");
    expect(create.verification.length).toBeGreaterThan(0);
  });

  it("lowers severity when nothing in the repository uses the symbol", async () => {
    const a = await run({ "src/api.ts": BASE["src/api.ts"].replace("keep = ()", "keep = (x: number)") });
    expect(a.breaking.map((x) => `${x.rule}:${x.severity}`)).toEqual(["required_param_added:medium"]);
    expect(a.breaking[0]!.severityReason).toContain("lowered");
    const b = await run({ "src/api.ts": BASE["src/api.ts"].replace("export const keep", "const keep") });
    expect(b.breaking.map((x) => `${x.rule}:${x.severity}`)).toEqual(["unexported_symbol:medium"]);
    expect(b.breaking[0]!.severityReason).toContain("lowered");
  });

  it("detects dependency and schema changes", async () => {
    const a = await run({
      "package.json": JSON.stringify({ name: "x", dependencies: { lib: "^2.0.0", same: "2.0.0", added: "1.0.0" } }),
      "migrations/001.sql": `create table users (id int, email text);\nalter table users drop column email;\n`,
    });
    expect(rules(a)).toEqual(["dependency_major_bump:lib", "dependency_removed:gone", "schema_destructive:migrations/001.sql"]);
    expect(a.breaking[0]).toMatchObject({ rule: "schema_destructive", severity: "critical" });
    const b = await run({ "migrations/001.sql": `create table users (id int, email text, name text);\n` });
    expect(b.breaking.map((x) => x.rule)).toEqual(["schema_changed"]);
  });
});

describe("breaking change lookups", () => {
  it("does not mix up an interface and a const that share a name, and ignores compatible member additions", async () => {
    const files = {
      "src/m.ts": `export interface Merge { a: string }
export const Merge: { make(): number } = { make() { return 1; } };
export interface Payload { value: string }
`,
      "src/u.ts": `import { Merge, Payload } from "./m";
export const u = (p: Payload) => Merge.make() + p.value.length;
`,
    };
    const fx = new FixtureRepo();
    fxs.push(fx);
    const base = fx.commit("base", files);
    const head = fx.commit("head", {
      "src/m.ts": files["src/m.ts"].replace("make() { return 1; }", "make() { return 2; }").replace("value: string }", "value: string; extra?: number }"),
    });
    const a = await assess(new GitRepo(fx.dir), base, head);
    expect(a.breaking).toEqual([]);
  });
});

describe("risk score", () => {
  it("is zero and LOW for a change that touches nothing", async () => {
    const a = await run({ "src/api.ts": BASE["src/api.ts"].replace("return x + 1;", "return   x + 1 ;") });
    expect(a.risk).toMatchObject({ score: 0, level: "LOW" });
  });

  it("sums named factors that can be reproduced from their detail", async () => {
    const a = await run({
      "src/api.ts": BASE["src/api.ts"].replace("create(name: string, size: number)", "create(name: string, size: number, mode: string)"),
      "src/auth/login.ts": `export function login() { return 2; }\n`,
    });
    const f = Object.fromEntries(a.risk.factors.map((x) => [x.name, x.points]));
    expect(f["public interface changes"]).toBe(15);
    expect(f["security-sensitive code"]).toBe(15);
    expect(f["test coverage"]).toBeGreaterThanOrEqual(4);
    expect(a.risk.score).toBe(Math.min(100, a.risk.factors.reduce((n, x) => n + x.points, 0)));
    expect(a.risk.factors.every((x) => x.points <= x.max && x.detail.length > 0)).toBe(true);
    expect(a.risk.caveat).toContain("not calibrated");
  });

  it("is deterministic", async () => {
    const change = { "src/api.ts": BASE["src/api.ts"].replace("return name + size", "return size + name") };
    const x = await run(change);
    const y = await run(change);
    expect(JSON.stringify(x.risk)).toBe(JSON.stringify(y.risk));
  });
});

describe("endpoint changes", () => {
  async function routes(base: Record<string, string>, head: Record<string, string>) {
    const fx = new FixtureRepo();
    fxs.push(fx);
    const b = fx.commit("base", base);
    const h = fx.commit("head", head);
    return assess(new GitRepo(fx.dir), b, h);
  }
  const EXPRESS = `import express from "express";\nconst app = express();\napp.get("/users", (req, res) => res.send("x"));\napp.post("/users", (req, res) => res.send("y"));\nconst cache = new Map();\ncache.get("/not-a-route");\n`;
  const FLASK = `from flask import Flask\napp = Flask(__name__)\n\n@app.route("/items", methods=["GET", "POST"])\ndef items():\n    return "x"\n\n@app.get("/health")\ndef health():\n    return "ok"\n`;

  it("flags removed Express routes and ignores look-alike calls", async () => {
    const a = await routes({ "server.js": EXPRESS }, { "server.js": EXPRESS.replace(/app\.post[^\n]*\n/, "").replace('cache.get("/not-a-route");', 'cache.get("/other");') });
    expect(a.breaking.map((b) => `${b.rule}:${b.component.symbol}`)).toEqual(["endpoint_removed:POST /users"]);
    expect(a.breaking[0]!.severity).toBe("high");
  });

  it("flags a changed Flask path and method, and leaves added routes alone", async () => {
    const a = await routes(
      { "app.py": FLASK },
      { "app.py": FLASK.replace('"/items"', '"/v2/items"').replace('@app.get("/health")', '@app.post("/health")') + `\n@app.get("/new")\ndef new():\n    return "n"\n` },
    );
    const got = a.breaking.map((b) => `${b.rule}:${b.component.symbol}`).sort();
    expect(got).toEqual(["endpoint_method_changed:GET /health", "endpoint_path_changed:GET /items", "endpoint_path_changed:POST /items"]);
  });

  it("does not treat a file without a framework import as having routes", async () => {
    const plain = `const app = { get(p: string, f: () => void) {} };\napp.get("/x", () => {});\n`;
    const a = await routes({ "x.ts": plain }, { "x.ts": "const z = 1;\n" });
    expect(a.breaking).toEqual([]);
  });
});

describe("SQLAlchemy model changes", () => {
  const MODEL = `from sqlalchemy import Column, Integer, String\nfrom sqlalchemy.orm import declarative_base\nBase = declarative_base()\n\nclass User(Base):\n    __tablename__ = "users"\n    id = Column(Integer, primary_key=True)\n    email = Column(String, nullable=False)\n    nick = Column(String, nullable=True)\n\n    def label(self):\n        return self.email\n`;
  async function model(change: string) {
    const fx = new FixtureRepo();
    fxs.push(fx);
    const b = fx.commit("base", { "models.py": MODEL });
    const h = fx.commit("head", { "models.py": change });
    return assess(new GitRepo(fx.dir), b, h);
  }
  const rules = (a: Awaited<ReturnType<typeof model>>) => a.breaking.map((x) => `${x.rule}:${x.severity}`).sort();
  it("flags removed, required-added and retyped columns and a renamed table", async () => {
    const a = await model(MODEL.replace("    nick = Column(String, nullable=True)\n", "    age = Column(Integer, nullable=False)\n").replace("email = Column(String, nullable=False)", "email = Column(Integer, nullable=False)").replace('"users"', '"people"'));
    expect(rules(a)).toEqual(["schema_model_column_changed:medium", "schema_model_column_removed:high", "schema_model_column_required_added:high", "schema_model_table_changed:critical"]);
    expect(a.risk.factors.find((f) => f.name === "database schema")!.points).toBe(10);
  });
  it("ignores a nullable column added and a method body edit", async () => {
    const a = await model(MODEL.replace("    def label", "    note = Column(String, nullable=True)\n\n    def label").replace("return self.email", "return self.email.lower()"));
    expect(a.breaking).toEqual([]);
  });
  it("does not treat an ordinary class with attributes as a model", async () => {
    const fx = new FixtureRepo();
    fxs.push(fx);
    const b = fx.commit("base", { "c.py": `class Config:\n    retries = 3\n    name = "x"\n` });
    const h = fx.commit("head", { "c.py": `class Config:\n    retries = 5\n` });
    expect((await assess(new GitRepo(fx.dir), b, h)).breaking).toEqual([]);
  });
});

describe("blast radius scaling", () => {
  async function radius(touched: number, total: number) {
    const fx = new FixtureRepo();
    fxs.push(fx);
    const files: Record<string, string> = { "src/core.ts": `export function core() { return 1; }\n` };
    for (let i = 0; i < total - 1; i++) files[`src/u${i}.ts`] = i < touched ? `import { core } from "./core";\nexport const u${i} = () => core();\n` : `export const u${i} = () => ${i};\n`;
    const b = fx.commit("b", files);
    const h = fx.commit("h", { "src/core.ts": `export function core() { return 2; }\n` });
    const a = await assess(new GitRepo(fx.dir), b, h);
    return a.risk.factors.find((f) => f.name === "blast radius")!.points;
  }
  it("separates a change reaching a few files from one reaching most, instead of saturating", async () => {
    const small = await radius(3, 41);
    const mid = await radius(20, 41);
    const all = await radius(40, 41);
    expect(small).toBeLessThan(mid);
    expect(mid).toBeLessThan(all);
    expect(all).toBe(25);
    expect(small).toBeLessThan(10);
  }, 60000);
});
