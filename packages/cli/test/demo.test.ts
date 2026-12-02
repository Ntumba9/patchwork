import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { GitRepo, assess } from "@patchwork/engine";

const dir = mkdtempSync(join(tmpdir(), "pw-demo-"));
const demo = join(dir, "shop");
execFileSync("node", [join(__dirname, "../../../scripts/make-demo.mjs"), demo], { encoding: "utf8" });
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const run = (a: string, b: string) => assess(new GitRepo(demo), a, b);

describe("demonstration repository", () => {
  it("scores the safe change low with no findings and a targeted test run", async () => {
    const r = await run("demo-base", "demo-safe");
    expect(r.breaking).toEqual([]);
    expect(r.risk.level).toBe("LOW");
    expect(r.selection.selected.map((s) => s.path).sort()).toEqual(["tests/cart.test.ts", "tests/pricing.test.ts"]);
  });
  it("reports the added required parameter", async () => {
    const r = await run("demo-safe", "demo-breaking");
    expect(r.breaking.map((b) => b.rule)).toEqual(["required_param_added"]);
  });
  it("reports the dropped column, the new required column and the removed route", async () => {
    const r = await run("demo-breaking", "demo-schema");
    expect(r.breaking.map((b) => b.rule).sort()).toEqual(["endpoint_removed", "schema_model_column_removed", "schema_model_column_required_added"]);
    expect(r.selection.selected.map((s) => s.path)).toEqual(["python/tests/test_service.py"]);
  });
  it("refuses to write into a non-empty directory", () => {
    expect(() => execFileSync("node", [join(__dirname, "../../../scripts/make-demo.mjs"), demo], { stdio: "pipe" })).toThrow();
  });
});
