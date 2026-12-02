import { describe, expect, it } from "vitest";
import { classifyPath, detectLanguage } from "../src/classify.js";

describe("classifyPath", () => {
  it.each([
    ["src/a.ts", "source"],
    ["src/a.test.ts", "test-candidate"],
    ["tests/helper.py", "test-candidate"],
    ["pkg/test_models.py", "test-candidate"],
    ["pkg/conftest.py", "test-candidate"],
    ["node_modules/x/index.js", "vendored"],
    ["dist/app.js", "generated"],
    ["public/app.min.js", "generated"],
    ["package-lock.json", "lockfile"],
    ["package.json", "manifest"],
    ["requirements-dev.txt", "manifest"],
    ["tsconfig.build.json", "config"],
    ["jest.config.js", "config"],
    ["prisma/schema.prisma", "schema"],
    ["db/001.sql", "schema"],
    ["README.md", "docs"],
    ["logo.png", "asset"],
    ["Makefile", "other"],
  ])("%s -> %s", (path, kind) => {
    expect(classifyPath(path)).toBe(kind);
  });

  it("does not treat a source file named like a test directory entry as a test by name alone", () => {
    expect(classifyPath("src/latest.ts")).toBe("source");
    expect(classifyPath("src/contest.py")).toBe("source");
  });

  it("detects languages", () => {
    expect(detectLanguage("a.tsx")).toBe("typescript");
    expect(detectLanguage("a.mjs")).toBe("javascript");
    expect(detectLanguage("a.py")).toBe("python");
    expect(detectLanguage("a.rb")).toBe("other");
    expect(detectLanguage(".gitignore")).toBe("other");
  });
});
