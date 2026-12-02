// Builds a small demonstration repository with three tagged changes: a safe edit, a breaking edit and a schema edit.
// Usage: node scripts/make-demo.mjs <target-dir>
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

if (!process.argv[2]) {
  process.stderr.write("usage: node scripts/make-demo.mjs <target-dir>\n");
  process.exit(2);
}
const target = resolve(process.argv[2]);
if (existsSync(target) && readdirSync(target).length > 0) {
  process.stderr.write(`refusing to write into a non-empty directory: ${target}\n`);
  process.exit(2);
}
mkdirSync(target, { recursive: true });
const ENV = { ...process.env, GIT_AUTHOR_NAME: "Demo", GIT_AUTHOR_EMAIL: "demo@example.invalid", GIT_COMMITTER_NAME: "Demo", GIT_COMMITTER_EMAIL: "demo@example.invalid", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (...a) => execFileSync("git", ["-C", target, ...a], { env: ENV, encoding: "utf8" }).trim();
const put = (files) => {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(target, p)), { recursive: true });
    writeFileSync(join(target, p), c);
  }
};
const commit = (message, tag) => {
  git("add", "-A");
  git("commit", "-q", "-m", message);
  git("tag", tag);
};

const SERVER = (route) => `import express from "express";
import { cartTotal } from "./cart";
import { formatReceipt } from "./receipt";

const app = express();

app.get("${route}", (req, res) => {
  res.send(formatReceipt(cartTotal(["a", "bb"], 10)));
});

app.get("/health", (_req, res) => {
  res.send("ok");
});

export default app;
`;

const PRICING = (unit, discountParams, discountBody) => `export function basePrice(sku: string): number {
${unit}}

export function applyDiscount(${discountParams}): number {
  return ${discountBody};
}
`;

const MODEL = (columns) => `from sqlalchemy import Column, Integer, String
from sqlalchemy.orm import declarative_base

Base = declarative_base()


class Customer(Base):
    __tablename__ = "customers"
    id = Column(Integer, primary_key=True)
${columns}`;

git("init", "-q", "-b", "main");
put({
  "package.json": JSON.stringify({ name: "shop-demo", private: true, dependencies: { express: "^4.19.0" } }, null, 2) + "\n",
  "src/pricing.ts": PRICING("  return sku.length * 100;\n", "price: number, percent: number", "Math.round(price * (1 - percent / 100))"),
  "src/cart.ts": `import { basePrice, applyDiscount } from "./pricing";

export function cartTotal(skus: string[], percent: number): number {
  return skus.reduce((sum, sku) => sum + applyDiscount(basePrice(sku), percent), 0);
}
`,
  "src/receipt.ts": `export function formatReceipt(total: number): string {
  return "Total: " + (total / 100).toFixed(2);
}
`,
  "src/server.ts": SERVER("/cart/total"),
  "tests/pricing.test.ts": `import { describe, expect, it } from "vitest";
import { applyDiscount, basePrice } from "../src/pricing";

describe("pricing", () => {
  it("prices by sku length", () => expect(basePrice("abc")).toBe(300));
  it("applies a discount", () => expect(applyDiscount(1000, 10)).toBe(900));
});
`,
  "tests/cart.test.ts": `import { describe, expect, it } from "vitest";
import { cartTotal } from "../src/cart";

describe("cart", () => {
  it("sums discounted prices", () => expect(cartTotal(["a"], 0)).toBe(100));
});
`,
  "tests/receipt.test.ts": `import { describe, expect, it } from "vitest";
import { formatReceipt } from "../src/receipt";

describe("receipt", () => {
  it("formats cents", () => expect(formatReceipt(1234)).toBe("Total: 12.34"));
});
`,
  "python/models.py": MODEL(`    email = Column(String, nullable=False)
    nickname = Column(String, nullable=True)
`),
  "python/service.py": `from models import Customer


def describe(customer: Customer) -> str:
    return customer.email
`,
  "python/tests/test_service.py": `from service import describe


class Fake:
    email = "a@example.invalid"


def test_describe():
    assert describe(Fake()) == "a@example.invalid"
`,
});
commit("Initial shop", "demo-base");

// 1. Safe: an internal rewrite with the same behaviour and signature.
put({ "src/pricing.ts": PRICING("  const unit = 100;\n  return sku.length * unit;\n", "price: number, percent: number", "Math.round(price * (1 - percent / 100))") });
commit("Name the unit price", "demo-safe");

// 2. Breaking: a required parameter added to an exported function.
put({ "src/pricing.ts": PRICING("  const unit = 100;\n  return sku.length * unit;\n", "price: number, percent: number, currency: string", "Math.round(price * (1 - percent / 100)) + currency.length * 0") });
commit("Require a currency when discounting", "demo-breaking");

// 3. Schema and endpoint: a column dropped, a required column added and a route renamed.
put({
  "python/models.py": MODEL(`    email = Column(String, nullable=False)
    country = Column(String, nullable=False)
`),
  "src/server.ts": SERVER("/basket/total"),
});
commit("Move to country, rename the cart route", "demo-schema");
process.stdout.write(`demo repository written to ${target}\nranges: demo-base..demo-safe, demo-safe..demo-breaking, demo-breaking..demo-schema\n`);
