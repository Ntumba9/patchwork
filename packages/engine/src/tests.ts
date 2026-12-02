/**
 * Test discovery and test-to-code mapping.
 *
 * NOTE: reconstruction. The original file was lost in a repository upload and was rebuilt from its callers, its
 * tests and docs/ARCHITECTURE.md. See docs/RECONSTRUCTION.md.
 */
import { fileId, type DependencyGraph } from "./graph.js";
import type { FileRecord, Language, SnapshotAnalysis, SymbolFact } from "./types.js";

export interface DiscoveredTest {
  /** JavaScript: the test title. Python: the qualified name (`Class.test_x` or `test_x`). */
  name: string;
  /** JavaScript: enclosing suite titles joined with " > " followed by the title. Python: same as name. */
  fullName: string;
  line: number;
  endLine: number;
  skipped: boolean;
  /** Python only: the symbol id of the test function, which is a graph node. */
  symbol?: string;
}

export interface TestFile {
  path: string;
  language: Language;
  framework: string;
  tests: DiscoveredTest[];
  suites: number;
}

export interface DiscoveryResult {
  files: TestFile[];
  /** Test-like files that contain no tests (helpers, conftest.py). */
  supportFiles: string[];
  stats: { testFiles: number; tests: number; suites: number; skipped: number; byFramework: Record<string, number> };
}

export interface TestMapping {
  path: string;
  framework: string;
  /** Non-test repository files the test file reaches in one graph hop. */
  files: string[];
  /** Non-test repository symbols the test file reaches in one graph hop. */
  symbols: string[];
  /** Python only: the same, per test. */
  perTest: { name: string; symbol: string; files: string[]; symbols: string[] }[];
  /** True when the file has no edge into repository code. */
  unmapped: boolean;
}

export interface TestMappingResult {
  mappings: TestMapping[];
  unmapped: string[];
}

const JS_FRAMEWORKS: [RegExp, string][] = [
  [/^vitest$/, "vitest"],
  [/^@jest\/globals$|^jest$/, "jest"],
  [/^@playwright\/test$/, "playwright"],
  [/^node:test$/, "node:test"],
  [/^mocha$/, "mocha"],
  [/^@?jasmine/, "jasmine"],
  [/^ava$/, "ava"],
  [/^bun:test$/, "bun:test"],
];

function jsFramework(rec: FileRecord): string | undefined {
  for (const imp of rec.facts?.imports ?? []) for (const [re, name] of JS_FRAMEWORKS) if (re.test(imp.specifier)) return name;
  return undefined;
}

function pyImports(rec: FileRecord, name: string): boolean {
  return (rec.facts?.imports ?? []).some((i) => i.specifier === name || i.specifier.startsWith(`${name}.`));
}

function pythonTests(rec: FileRecord, unittest: boolean): DiscoveredTest[] {
  const symbols = rec.facts?.symbols ?? [];
  const classNames = new Set(symbols.filter((s) => s.kind === "class" && !s.qualifiedName.includes(".")).map((s) => s.name));
  const out: DiscoveredTest[] = [];
  for (const s of symbols as SymbolFact[]) {
    if (s.kind !== "method" && s.kind !== "function") continue;
    if (!s.name.startsWith("test")) continue;
    const parts = s.qualifiedName.split(".");
    if (parts.length === 1) out.push(toPy(s));
    else if (parts.length === 2 && s.kind === "method") {
      const cls = parts[0] as string;
      if (classNames.has(cls) && (cls.startsWith("Test") || unittest)) out.push(toPy(s));
    }
  }
  return out;
}

const toPy = (s: SymbolFact): DiscoveredTest => ({ name: s.qualifiedName, fullName: s.qualifiedName, line: s.startLine, endLine: s.endLine, skipped: (s.decorators ?? []).some((d) => /skip/.test(d)), symbol: s.id });

function jsTests(rec: FileRecord): { tests: DiscoveredTest[]; suites: number } {
  const calls = rec.facts?.tests ?? [];
  const tests: DiscoveredTest[] = [];
  let suites = 0;
  for (const [i, c] of calls.entries()) {
    if (c.kind === "suite") {
      suites++;
      continue;
    }
    const chain: string[] = [];
    let p = c.parent;
    while (p !== undefined && calls[p]) {
      chain.unshift(calls[p]!.name);
      p = calls[p]!.parent;
    }
    void i;
    tests.push({ name: c.name, fullName: [...chain, c.name].join(" > "), line: c.line, endLine: c.endLine, skipped: Boolean(c.skipped) });
  }
  return { tests, suites };
}

/**
 * Finds test files from their contents. A file counts as a test file only if tests were found in it and it either sits at
 * a test-like path or imports a known framework. A test-like path with no tests is a support file. File names alone never select anything.
 */
export function discoverTests(snapshot: SnapshotAnalysis): DiscoveryResult {
  const files: TestFile[] = [];
  const support: string[] = [];
  for (const rec of snapshot.files) {
    if (!rec.facts || rec.facts.status === "failed") continue;
    const testLike = rec.kind === "test-candidate";
    if (rec.language === "typescript" || rec.language === "javascript") {
      if (rec.kind !== "source" && !testLike) continue;
      const fw = jsFramework(rec);
      const { tests, suites } = jsTests(rec);
      if (tests.length > 0 && (testLike || fw)) files.push({ path: rec.path, language: rec.language, framework: fw ?? "unknown (by convention)", tests, suites });
      else if (testLike) support.push(rec.path);
    } else if (rec.language === "python") {
      if (!testLike) continue;
      const unittest = pyImports(rec, "unittest");
      const tests = pythonTests(rec, unittest);
      if (tests.length > 0) {
        const fw = unittest ? "unittest" : pyImports(rec, "pytest") ? "pytest" : "pytest (by convention)";
        files.push({ path: rec.path, language: "python", framework: fw, tests, suites: 0 });
      } else support.push(rec.path);
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  support.sort();
  const byFramework: Record<string, number> = {};
  for (const f of files) byFramework[f.framework] = (byFramework[f.framework] ?? 0) + 1;
  return {
    files,
    supportFiles: support,
    stats: {
      testFiles: files.length,
      tests: files.reduce((n, f) => n + f.tests.length, 0),
      suites: files.reduce((n, f) => n + f.suites, 0),
      skipped: files.reduce((n, f) => n + f.tests.filter((t) => t.skipped).length, 0),
      byFramework,
    },
  };
}

const MAP_EDGES = new Set(["IMPORTS", "IMPORTS_SYMBOL", "REFERENCES", "EXTENDS", "IMPLEMENTS"]);

function pathOf(id: string): string {
  const rest = id.replace(/^(file|sym):/, "");
  const i = rest.indexOf("#");
  return i === -1 ? rest : rest.slice(0, i);
}

/** One hop of graph edges from each test file (and, for Python, each test) to non-test repository code. */
export function mapTests(graph: DependencyGraph, discovery: DiscoveryResult): TestMappingResult {
  const testish = new Set([...discovery.files.map((f) => f.path), ...discovery.supportFiles]);
  const reach = (from: string, files: Set<string>, symbols: Set<string>) => {
    for (const e of graph.outgoing(from)) {
      if (!MAP_EDGES.has(e.kind) || e.to.startsWith("ext:") || e.to.startsWith("unk:")) continue;
      const p = pathOf(e.to);
      if (testish.has(p) || !graph.nodes.has(e.to)) continue;
      files.add(p);
      if (e.to.startsWith("sym:")) symbols.add(e.to.slice(4));
    }
  };
  const mappings: TestMapping[] = [];
  for (const f of discovery.files) {
    const files = new Set<string>();
    const symbols = new Set<string>();
    reach(fileId(f.path), files, symbols);
    const perTest: TestMapping["perTest"] = [];
    for (const t of f.tests) {
      if (!t.symbol) continue;
      const tf = new Set<string>();
      const ts = new Set<string>();
      reach(`sym:${f.path}#${t.symbol}`, tf, ts);
      for (const x of tf) files.add(x);
      for (const x of ts) symbols.add(x);
      perTest.push({ name: t.name, symbol: t.symbol, files: [...tf].sort(), symbols: [...ts].sort() });
    }
    mappings.push({ path: f.path, framework: f.framework, files: [...files].sort(), symbols: [...symbols].sort(), perTest, unmapped: files.size === 0 });
  }
  return { mappings, unmapped: mappings.filter((m) => m.unmapped).map((m) => m.path) };
}
