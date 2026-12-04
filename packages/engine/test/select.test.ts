import { afterAll, describe, expect, it } from "vitest";
import { buildGraph } from "../src/build-graph.js";
import { analyseSnapshot } from "../src/analyze.js";
import { GitRepo } from "../src/git.js";
import { extractTypeScript } from "../src/adapters/typescript.js";
import { selectTests } from "../src/select.js";
import { discoverTests, mapTests } from "../src/tests.js";
import { FixtureRepo } from "./fixture.js";

const fxs: FixtureRepo[] = [];
afterAll(() => fxs.forEach((f) => f.cleanup()));

describe("JS and TS test call extraction", () => {
  const calls = (src: string) => extractTypeScript("x.test.ts", src).tests ?? [];
  it("finds nested suites and tests with modifiers", () => {
    const t = calls(`
describe("a", () => {
  it("one", () => {});
  it.skip("two", () => {});
  describe.each([1, 2])("each %i", () => { test("inner", () => {}); });
  it.todo("later");
});
test.describe("pw", () => { test("p1", async () => {}); });
`);
    expect(t.map((x) => `${x.kind}:${x.name}:${x.parent ?? "-"}:${x.skipped ? "skip" : ""}`)).toEqual([
      "suite:a:-:",
      "test:one:0:",
      "test:two:0:skip",
      "suite:each %i:0:",
      "test:inner:3:",
      "test:later:0:skip",
      "suite:pw:-:",
      "test:p1:6:",
    ]);
  });
  it("finds tests whose title is computed, such as test(t.input.toString(), ...) in a loop (real-repo regression)", () => {
    const t = calls(`for (const c of cases) {\n  test(c.input.toString(), () => {});\n  it(format(c), () => {});\n  it(names[0], async () => {});\n}\n`);
    expect(t.map((x) => `${x.kind}:${x.name}`)).toEqual(["test:<dynamic>", "test:<dynamic>", "test:<dynamic>"]);
  });
  it("ignores helpers named test that take no callback", () => {
    expect(calls(`function check() { return test("x"); }\nconst r = it;\n`)).toEqual([]);
  });
});

describe("test discovery", () => {
  it("does not treat a test-like path without tests as a test file", async () => {
    const fx = new FixtureRepo();
    fxs.push(fx);
    fx.commit("c", {
      "src/a.ts": `export const a = 1;\n`,
      "tests/helper.ts": `export const h = 1;\n`,
      "tests/a.test.ts": `import { a } from "../src/a";\nimport { it } from "vitest";\nit("a", () => { a; });\n`,
      "tests/test_x.py": `def helper():\n    pass\n`,
      "tests/test_y.py": `import unittest\nclass Y(unittest.TestCase):\n    def test_one(self):\n        pass\n`,
      "tests/test_z.py": `class TestZ:\n    def test_a(self): pass\n    def helper(self): pass\n\ndef test_top(): pass\n`,
      "lib/t.ts": `import { it } from "vitest";\nit("x", () => {});\n`,
    });
    const repo = new GitRepo(fx.dir);
    const snap = await analyseSnapshot(repo, "HEAD");
    const d = discoverTests(snap);
    expect(d.files.map((f) => `${f.path}:${f.tests.map((t) => t.name).join("|")}:${f.framework}`)).toEqual([
      "lib/t.ts:x:vitest",
      "tests/a.test.ts:a:vitest",
      "tests/test_y.py:Y.test_one:unittest",
      "tests/test_z.py:TestZ.test_a|test_top:pytest (by convention)",
    ]);
    expect(d.supportFiles).toEqual(["tests/helper.ts", "tests/test_x.py"]);
    const { graph } = await buildGraph(repo, snap);
    const m = mapTests(graph, d);
    expect(m.mappings.find((x) => x.path === "tests/a.test.ts")!.files).toEqual(["src/a.ts"]);
    expect(m.unmapped).toEqual(["lib/t.ts", "tests/test_y.py", "tests/test_z.py"]);
  });
});

describe("python test discovery: parametrized and unittest", () => {
  it("lists a parametrized test once, as a node id pytest expands itself, and finds a unittest class without a Test prefix", async () => {
    const fx = new FixtureRepo();
    fxs.push(fx);
    fx.commit("c", {
      "src/a.py": `def f(x):\n    return x\n`,
      "tests/test_p.py": `import pytest\nfrom src.a import f\n@pytest.mark.parametrize("x", [1, 2, 3])\ndef test_x(x):\n    assert f(x)\nclass TestA:\n    @pytest.mark.parametrize("y", ["a", "b"])\n    def test_m(self, y):\n        assert f(y)\n`,
      "tests/test_u.py": `import unittest\nclass Checks(unittest.TestCase):\n    def test_u(self):\n        pass\n    def setUp(self):\n        pass\n`,
    });
    const snap = await analyseSnapshot(new GitRepo(fx.dir), "HEAD");
    const d = discoverTests(snap);
    expect(d.files.map((f) => `${f.path}:${f.tests.map((t) => t.name).join("|")}`)).toEqual(["tests/test_p.py:test_x|TestA.test_m", "tests/test_u.py:Checks.test_u"]);
  });
});

const BASE = {
  "package.json": JSON.stringify({ name: "x" }),
  "src/price.ts": `export function price(n: number) { return n * 2; }\nexport function tax(n: number) { return n / 10; }\n`,
  "src/cart.ts": `import { price } from "./price";\nexport function total(n: number) { return price(n) + 1; }\n`,
  "src/orphan.ts": `export function lonely() { return 1; }\n`,
  "src/klass.ts": `export class K {\n  run() { return 1; }\n}\n`,
  "tests/price.test.ts": `import { it, expect } from "vitest";\nimport { price } from "../src/price";\nit("price", () => { expect(price(1)).toBe(2); });\n`,
  "tests/cart.test.ts": `import { it, expect } from "vitest";\nimport { total } from "../src/cart";\nit("total", () => { expect(total(1)).toBe(3); });\n`,
  "tests/unrelated.test.ts": `import { it } from "vitest";\nimport { tax } from "../src/price";\nit("tax", () => { tax(1); });\n`,
  "tests/klass.test.ts": `import { it } from "vitest";\nimport { K } from "../src/klass";\nit("k", () => { new K().run(); });\n`,
  "py/lib.py": `def f():\n    return 1\n\ndef g():\n    return 2\n`,
  "py/tests/test_lib.py": `from py.lib import f, g\n\ndef test_f():\n    assert f() == 1\n\ndef test_g():\n    assert g() == 2\n`,
  "py/tests/conftest.py": `import pytest\n\n@pytest.fixture\ndef thing():\n    return 1\n`,
  "py/__init__.py": ``,
};

async function scenario(change: Record<string, string | null>, options?: { types?: "auto" | "off" }) {
  const fx = new FixtureRepo();
  fxs.push(fx);
  const base = fx.commit("base", BASE);
  const head = fx.commit("head", change);
  return selectTests(new GitRepo(fx.dir), base, head, options);
}

describe("test selection", () => {
  it("selects tests through direct and indirect dependency, not by file name", async () => {
    const r = await scenario({ "src/price.ts": BASE["src/price.ts"].replace("n * 2", "n * 3") });
    expect(r.selected.map((s) => `${s.path}:${s.reason}:${s.depth}`)).toEqual(["tests/price.test.ts:depends:1", "tests/cart.test.ts:depends:2"]);
    expect(r.recommendation.mode).toBe("targeted");
    const cart = r.selected.find((s) => s.path === "tests/cart.test.ts")!;
    expect(cart.chain.at(-1)).toMatchObject({ to: "sym:src/price.ts#price" });
    expect(r.summary).toMatchObject({ testFiles: 5, selectedFiles: 2, fileReduction: 0.6 });
  });

  it("selects only the Python tests that reach the changed function", async () => {
    const r = await scenario({ "py/lib.py": BASE["py/lib.py"].replace("return 2", "return 3") });
    const s = r.selected.find((x) => x.path === "py/tests/test_lib.py")!;
    expect(s).toMatchObject({ allTests: false, tests: ["test_g"], reason: "depends" });
    expect(r.selected.some((x) => x.path === "tests/price.test.ts")).toBe(false);
  });

  it("selects a changed test file as changed", async () => {
    const r = await scenario({ "tests/unrelated.test.ts": BASE["tests/unrelated.test.ts"].replace("tax(1)", "tax(2)") });
    expect(r.selected).toHaveLength(1);
    expect(r.selected[0]).toMatchObject({ path: "tests/unrelated.test.ts", reason: "changed", depth: 0 });
  });

  it("reports changed code that no test reaches", async () => {
    const r = await scenario({ "src/orphan.ts": `export function lonely() { return 2; }\n` });
    expect(r.selected).toEqual([]);
    expect(r.uncovered.map((u) => u.symbol)).toEqual(["lonely"]);
    expect(r.additionalTesting.join(" ")).toContain("lonely");
  });

  it("selects tests that import a file whose changed function no test reaches at symbol level (real-repo regression)", async () => {
    // Shape found in click: tests import the module and call through a dispatcher, so no edge reaches the changed helper.
    const fx = new FixtureRepo();
    fxs.push(fx);
    const files = {
      "pkg/__init__.py": "",
      "pkg/comp.py": "def _helper(x):\n    return x[0]\n\ndef public(x):\n    return _helper(x)\n",
      "pkg/other.py": "def unrelated():\n    return 1\n",
      "tests/test_comp.py": "import pkg.comp\nfrom pkg.comp import public\n\ndef test_one():\n    assert pkg.comp.__name__\n",
      "tests/test_other.py": "from pkg.other import unrelated\n\ndef test_other():\n    assert unrelated() == 1\n",
    };
    const base = fx.commit("base", files);
    const head = fx.commit("head", { ...files, "pkg/comp.py": files["pkg/comp.py"].replace("return x[0]", "return x[0] if x else None") });
    const r = await selectTests(new GitRepo(fx.dir), base, head);
    const paths = r.selected.map((s) => s.path);
    expect(paths).toContain("tests/test_comp.py");
    expect(paths).not.toContain("tests/test_other.py");
    for (const s of r.selected.filter((x) => x.path === "tests/test_comp.py" && x.reason === "by-file")) expect(s.confidence).toBe("INFERRED");
  });

  it("selects only tests that use a changed pytest fixture, directly, through another fixture, or through usefixtures", async () => {
    const fx = new FixtureRepo();
    fxs.push(fx);
    const files = {
      "pkg/__init__.py": "",
      "pkg/lib.py": "def f():\n    return 1\n",
      "t/conftest.py": "import pytest\n\n@pytest.fixture\ndef db():\n    return 1\n\n@pytest.fixture\ndef session(db):\n    return db\n\n@pytest.fixture\ndef other():\n    return 2\n",
      "t/test_x.py": "import pytest\n\ndef test_direct(db):\n    pass\n\ndef test_transitive(session):\n    pass\n\n@pytest.mark.usefixtures('db')\ndef test_marked():\n    pass\n\ndef test_unrelated(other):\n    pass\n\ndef test_plain():\n    pass\n",
      "u/conftest.py": "import pytest\n\n@pytest.fixture\ndef db():\n    return 9\n",
      "u/test_y.py": "def test_elsewhere(db):\n    pass\n",
    };
    const base = fx.commit("base", files);
    const head = fx.commit("head", { ...files, "t/conftest.py": files["t/conftest.py"].replace("def db():\n    return 1", "def db():\n    return 3") });
    const r = await selectTests(new GitRepo(fx.dir), base, head, { fineFixtures: true });
    const x = r.selected.find((s) => s.path === "t/test_x.py")!;
    expect(x.allTests).toBe(false);
    expect([...x.tests].sort()).toEqual(["test_direct", "test_marked", "test_transitive"]);
    expect(r.selected.some((s) => s.path === "u/test_y.py")).toBe(false);
  });

  it("by default a changed conftest fixture still selects every test beneath it", async () => {
    const fx = new FixtureRepo();
    fxs.push(fx);
    const files = {
      "t/conftest.py": "import pytest\n\n@pytest.fixture\ndef db():\n    return 1\n",
      "t/test_a.py": "def test_one(db):\n    pass\n\ndef test_two():\n    pass\n",
    };
    const base = fx.commit("base", files);
    const head = fx.commit("head", { ...files, "t/conftest.py": files["t/conftest.py"].replace("return 1", "return 2") });
    const r = await selectTests(new GitRepo(fx.dir), base, head);
    expect(r.selected.find((s) => s.path === "t/test_a.py")).toMatchObject({ allTests: true });
  });

  it("selects every test in scope for a changed autouse fixture", async () => {
    const fx = new FixtureRepo();
    fxs.push(fx);
    const files = {
      "t/conftest.py": "import pytest\n\n@pytest.fixture(autouse=True)\ndef setup():\n    return 1\n",
      "t/test_a.py": "def test_one():\n    pass\n\ndef test_two():\n    pass\n",
    };
    const base = fx.commit("base", files);
    const head = fx.commit("head", { ...files, "t/conftest.py": files["t/conftest.py"].replace("return 1", "return 2") });
    const r = await selectTests(new GitRepo(fx.dir), base, head, { fineFixtures: true });
    expect(r.selected.find((s) => s.path === "t/test_a.py")).toMatchObject({ allTests: true });
  });

  it("links tests that import a source directory when the tsconfig leaves moduleResolution unset (real-repo regression)", async () => {
    // Shape found in unjs/ufo: tsconfig has module ESNext only, so TypeScript falls back to classic resolution, which
    // cannot resolve "../src" to src/index.ts. Before the fallback, no test was linked to any code.
    const fx = new FixtureRepo();
    fxs.push(fx);
    const files = {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ESNext", module: "ESNext" }, include: ["src"] }),
      "src/index.ts": 'export * from "./util";\n',
      "src/util.ts": "export function dbl(n: number) { return n * 2; }\n",
      "test/util.test.ts": 'import { it, expect } from "vitest";\nimport { dbl } from "../src";\nit("dbl", () => { expect(dbl(2)).toBe(4); });\n',
    };
    const base = fx.commit("base", files);
    const head = fx.commit("head", { ...files, "src/util.ts": files["src/util.ts"].replace("n * 2", "n * 3") });
    const r = await selectTests(new GitRepo(fx.dir), base, head);
    expect(r.selected.map((x) => x.path)).toEqual(["test/util.test.ts"]);
  });

  it("selects tests that use a class when a changed helper reaches one of its getters (real-repo regression)", async () => {
    const fx = new FixtureRepo();
    fxs.push(fx);
    const files = {
      "src/q.ts": "export function str(o: Record<string, string>) { return Object.keys(o).join(\"&\"); }\n",
      "src/url.ts": 'import { str } from "./q";\nexport class U {\n  q: Record<string, string> = {};\n  get search() { return str(this.q); }\n}\n',
      "src/index.ts": 'export * from "./q";\nexport * from "./url";\n',
      "test/u.test.ts": 'import { it, expect } from "vitest";\nimport { U } from "../src/url";\nit("u", () => { const u = new U(); expect(u.search).toBe(""); });\n',
      "test/z.test.ts": 'import { it, expect } from "vitest";\nit("z", () => { expect(1).toBe(1); });\n',
    };
    const base = fx.commit("base", files);
    const head = fx.commit("head", { ...files, "src/q.ts": files["src/q.ts"].replace('"&"', '","') });
    const r = await selectTests(new GitRepo(fx.dir), base, head);
    const paths = r.selected.map((x) => x.path);
    expect(paths).toContain("test/u.test.ts");
    expect(paths).not.toContain("test/z.test.ts");
  });

  describe("per-test selection for JS and TS (opt-in)", () => {
    const lib = "export function a() { return 1; }\nexport function b() { return 2; }\n";
    const run = async (testSrc: string, fine: boolean) => {
      const fx = new FixtureRepo();
      fxs.push(fx);
      const files = { "src/lib.ts": lib, "tests/lib.test.ts": testSrc };
      const base = fx.commit("base", files);
      const head = fx.commit("head", { ...files, "src/lib.ts": lib.replace("return 1", "return 11") });
      const r = await selectTests(new GitRepo(fx.dir), base, head, { fineTests: fine });
      return r.selected.find((s) => s.path === "tests/lib.test.ts");
    };
    const plain = `import { it, expect } from "vitest";\nimport { a, b } from "../src/lib";\n\nit("uses a", () => {\n  expect(a()).toBe(1);\n});\n\nit("uses b", () => {\n  expect(b()).toBe(2);\n});\n`;

    it("is off by default: the whole file is selected", async () => {
      expect(await run(plain, false)).toMatchObject({ allTests: true, tests: ["uses a", "uses b"] });
    });
    it("selects only the test callbacks that use the changed function", async () => {
      expect(await run(plain, true)).toMatchObject({ allTests: false, tests: ["uses a"] });
    });
    it("keeps the whole file when the use is in shared setup", async () => {
      const src = `import { it, expect, beforeEach } from "vitest";\nimport { a, b } from "../src/lib";\n\nlet v = 0;\nbeforeEach(() => {\n  v = a();\n});\n\nit("uses v", () => {\n  expect(v).toBe(1);\n});\n\nit("uses b", () => {\n  expect(b()).toBe(2);\n});\n`;
      expect(await run(src, true)).toMatchObject({ allTests: true, tests: ["uses v", "uses b"] });
    });
    it("keeps the whole file when the use is at module level", async () => {
      const src = `import { it, expect } from "vitest";\nimport { a, b } from "../src/lib";\n\nconst x = a();\n\nit("one", () => {\n  expect(x).toBe(1);\n});\n\nit("uses b", () => {\n  expect(b()).toBe(2);\n});\n`;
      expect(await run(src, true)).toMatchObject({ allTests: true });
    });
  });

  it("selects by file when the graph cannot follow instance calls", async () => {
    const r = await scenario({ "src/klass.ts": `export class K {\n  run() { return 2; }\n}\n` }, { types: "off" });
    expect(r.selected.map((s) => s.path)).toEqual(["tests/klass.test.ts"]);
    expect(r.selected[0]).toMatchObject({ reason: "by-file" });
    expect(r.notes.join(" ")).toMatch(/instance method K\.run/);
  });

  it("follows instance calls through the type checker", async () => {
    const r = await scenario({ "src/klass.ts": `export class K {\n  run() { return 2; }\n}\n` });
    expect(r.selected.map((s) => s.path)).toEqual(["tests/klass.test.ts"]);
    expect(r.selected[0]).toMatchObject({ reason: "depends", confidence: "CONFIRMED" });
    expect(r.notes.join(" ")).not.toMatch(/instance method K\.run/);
  });

  it("recommends the full suite when the effect cannot be traced", async () => {
    const r = await scenario({ "package.json": JSON.stringify({ name: "x", dependencies: { left: "1.0.0" } }) });
    expect(r.recommendation.mode).toBe("full");
    expect(r.recommendation.reasons[0]).toContain("package.json");
    const lock = await scenario({ "tsconfig.json": `{"compilerOptions":{}}` });
    expect(lock.recommendation.mode).toBe("full");
  });

  it("selects every test under a changed conftest.py", async () => {
    const r = await scenario({ "py/tests/conftest.py": BASE["py/tests/conftest.py"].replace("return 1", "return 2") });
    expect(r.selected.map((s) => `${s.path}:${s.reason}`)).toContain("py/tests/test_lib.py:support-file");
  });

  it("selects nothing for a formatting-only change", async () => {
    const r = await scenario({ "src/price.ts": BASE["src/price.ts"].replace("return n * 2;", "return   n * 2 ;") });
    expect(r.selected).toEqual([]);
    expect(r.recommendation.mode).toBe("targeted");
    expect(r.notes.join(" ")).toContain("no component changed");
  });
});
