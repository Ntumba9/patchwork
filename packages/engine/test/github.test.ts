import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { assess } from "../src/assess.js";
import { GitRepo } from "../src/git.js";
import { COMMENT_MARKER, parsePullRequestEvent, renderComment, shouldAnalyse, verifySignature } from "../src/github.js";
import { FixtureRepo } from "./fixture.js";

const fxs: FixtureRepo[] = [];
afterAll(() => fxs.forEach((f) => f.cleanup()));
const payload = () => JSON.parse(readFileSync(new URL("./fixtures/github/pull_request_opened.json", import.meta.url), "utf8"));

describe("pull request parsing", () => {
  it("extracts the diff range and flags a fork", () => {
    const r = parsePullRequestEvent(payload());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.change).toMatchObject({ repo: "acme/shop", number: 42, baseSha: "1".repeat(40), headSha: "2".repeat(40), fromFork: true, draft: false });
  });
  it("rejects malformed payloads with a reason", () => {
    expect(parsePullRequestEvent(null)).toEqual({ ok: false, reason: "payload is not an object" });
    expect(parsePullRequestEvent({ action: "opened" })).toMatchObject({ ok: false });
    const p = payload();
    p.pull_request.head.sha = "abc";
    expect(parsePullRequestEvent(p)).toEqual({ ok: false, reason: "missing or malformed head sha" });
  });
  it("only analyses actions that change the diff and skips drafts", () => {
    const c = (parsePullRequestEvent(payload()) as any).change;
    expect(shouldAnalyse(c).analyse).toBe(true);
    expect(shouldAnalyse({ ...c, action: "labeled" }).analyse).toBe(false);
    expect(shouldAnalyse({ ...c, draft: true }).analyse).toBe(false);
    expect(shouldAnalyse({ ...c, draft: true, action: "ready_for_review" }).analyse).toBe(true);
  });
});

describe("webhook signature", () => {
  const body = JSON.stringify(payload());
  const sig = "sha256=" + createHmac("sha256", "s3cret").update(body).digest("hex");
  it("accepts a valid signature", () => expect(verifySignature("s3cret", body, sig)).toBe(true));
  it("rejects wrong secret, tampered body, missing or short header", () => {
    expect(verifySignature("other", body, sig)).toBe(false);
    expect(verifySignature("s3cret", body + " ", sig)).toBe(false);
    expect(verifySignature("s3cret", body, undefined)).toBe(false);
    expect(verifySignature("s3cret", body, "sha256=abc")).toBe(false);
  });
});

describe("comment rendering", () => {
  it("renders risk, breaking changes, tests and the caveat from a real assessment", async () => {
    const fx = new FixtureRepo();
    fxs.push(fx);
    const b = fx.commit("base", { "src/a.ts": `export function f(x: number) { return x; }\n`, "src/u.ts": `import { f } from "./a";\nexport const g = () => f(1);\n`, "tests/u.test.ts": `import { it } from "vitest";\nimport { g } from "../src/u";\nit("g", () => { g(); });\n` });
    const h = fx.commit("head", { "src/a.ts": `export function f(x: number, y: number) { return x + y; }\n` });
    const a = await assess(new GitRepo(fx.dir), b, h);
    const md = renderComment(a);
    expect(md.startsWith(COMMENT_MARKER)).toBe(true);
    expect(md).toContain(`(${a.risk.score}/100)`);
    expect(md).toContain("Breaking changes (" + a.breaking.length + ")");
    expect(md).toContain(a.risk.caveat);
    expect(md).toContain("tests/u.test.ts");
    expect(md).not.toMatch(/\u2014/);
  });
});

describe("delivery ledger", () => {
  const c = (parsePullRequestEvent(payload()) as any).change;
  it("admits once and reports why a repeat is refused", async () => {
    const { DeliveryLedger } = await import("../src/github.js");
    const l = new DeliveryLedger();
    expect(l.admit("d1", c)).toBe("new");
    expect(l.admit("d1", c)).toBe("duplicate_delivery");
    expect(l.admit("d2", c)).toBe("duplicate_range");
    expect(l.admit("d3", { ...c, headSha: "3".repeat(40) })).toBe("new");
  });
  it("evicts the oldest entries past its limit", async () => {
    const { DeliveryLedger } = await import("../src/github.js");
    const l = new DeliveryLedger(2);
    for (let i = 0; i < 3; i++) l.admit(`d${i}`, { ...c, number: i });
    expect(l.admit("d0", { ...c, number: 0 })).toBe("new");
  });
});
