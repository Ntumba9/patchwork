import { fileId, symbolNodeId, type DependencyGraph } from "./graph.js";
import type { FileRecord, SnapshotAnalysis, SymbolFact } from "./types.js";

export interface DiscoveredTest {
  /** Qualified name: suite names joined with " > " for JS, `Class.test_x` or `test_x` for Python. */
  name: string;
  kind: "suite" | "test";
  line: number;
  endLine: number;
  skipped: boolean;
  /** Graph node of the test itself. Only Python tests are symbols, so only they have one. */
  node?: string;
}

export interface TestFile {
  path: string;
  language: "typescript" | "javascript" | "python";
  framework: string;
  tests: DiscoveredTest[];
  /** `test`: dependencies can be attributed to single tests. `file`: only to the whole file. */
  granularity: "test" | "file";
  /** Why the file counts as a test file. */
  reason: string;
}

export interface DiscoveryResult {
  files: TestFile[];
  /** Files under test-like paths that contained no tests: helpers, fixtures, conftest. */
  supportFiles: string[];
  stats: { testFiles: number; tests: number; suites: number; skipped: number; byFramework: Record<string, number> };
}

const JS_FRAMEWORKS: [RegExp, string][] = [
  [/^vitest$/, "vitest"],
  [/^@jest\/globals$|^jest$/, "jest"],
  [/^node:test$/, "node:test"],
  [/^mocha$/, "mocha"],
  [/^@playwright\/test$/, "playwright"],
  [/^@?jasmine/, "jasmine"],
];

function jsFramework(rec: FileRecord): string | undefined {
  for (const imp of rec.facts?.imports ?? []) for (const [re, name] of JS_FRAMEWORKS) if (re.test(imp.specifier)) return name;
  return undefined;
}

function isPythonTestClass(rec: FileRecord, cls: SymbolFact): boolean {
  if (/^Test/.test(cls.name)) return true;
  return (rec.facts?.imports ?? []).some((i) => i.specifier === "unittest" || i.specifier.startsWith("unittest."));
}

function pythonFramework(rec: FileRecord): string {
  return (rec.facts?.imports ?? []).some((i) => i.specifier === "pytest") ? "pytest" : (rec.facts?.imports ?? []).some((i) => i.specifier === "unittest") ? "unittest" : "pytest (by convention)";
}

/**
 * Finds test files and the tests inside them from parse facts. A JS or TS file is a test file when it has
 * describe/it/test calls and either sits at a test-like path or imports a known test framework. A Python file is a
 * test file when it sits at a test-like path and defines `test_*` functions or methods of `Test*` classes (or of any
 * class in a file that imports unittest). Nothing is guessed from file names alone: a test-like path with no tests is
 * listed as a support file.
 */
export function discoverTests(snapshot: SnapshotAnalysis): DiscoveryResult {
  const files: TestFile[] = [];
  const support: string[] = [];
  for (const rec of snapshot.files) {
    if (!rec.facts || rec.facts.status === "failed") continue;
    if (rec.language === "typescript" || rec.language === "javascript") {
      const calls = rec.facts.tests ?? [];
      const fw = jsFramework(rec);
      const pathLike = rec.kind === "test-candidate";
      if (calls.length > 0 && (pathLike || fw)) {
        const nameOf = (i: number): string => {
          const c = calls[i]!;
          return c.parent !== undefined ? `${nameOf(c.parent)} > ${c.name}` : c.name;
        };
        files.push({
          path: rec.path,
          language: rec.language,
          framework: fw ?? "unknown (globals)",
          granularity: "file",
          reason: fw ? `calls describe/it/test and imports ${fw}` : "calls describe/it/test at a test-like path",
          tests: calls.map((c, i) => ({ name: nameOf(i), kind: c.kind, line: c.line, endLine: c.endLine, skipped: Boolean(c.skipped) })),
        });
      } else if (pathLike) support.push(rec.path);
    } else if (rec.language === "python" && rec.kind === "test-candidate") {
      const syms = rec.facts.symbols;
      const tests: DiscoveredTest[] = [];
      for (const s of syms) {
        const top = !s.qualifiedName.includes(".");
        if (s.kind === "function" && top && s.name.startsWith("test")) {
          tests.push({ name: s.qualifiedName, kind: "test", line: s.startLine, endLine: s.endLine, skipped: skippedPy(s), node: symbolNodeId(rec.path, s.id) });
        } else if (s.kind === "method" && s.name.startsWith("test")) {
          const cls = syms.find((c) => c.kind === "class" && c.qualifiedName === s.qualifiedName.slice(0, s.qualifiedName.lastIndexOf(".")));
          if (cls && isPythonTestClass(rec, cls)) tests.push({ name: s.qualifiedName, kind: "test", line: s.startLine, endLine: s.endLine, skipped: skippedPy(s) || skippedPy(cls), node: symbolNodeId(rec.path, s.id) });
        }
      }
      if (tests.length > 0) files.push({ path: rec.path, language: "python", framework: pythonFramework(rec), granularity: "test", reason: "defines test functions at a test-like path", tests });
      else support.push(rec.path);
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  const byFramework: Record<string, number> = {};
  for (const f of files) byFramework[f.framework] = (byFramework[f.framework] ?? 0) + 1;
  const all = files.flatMap((f) => f.tests);
  return {
    files,
    supportFiles: support.sort(),
    stats: { testFiles: files.length, tests: all.filter((t) => t.kind === "test").length, suites: all.filter((t) => t.kind === "suite").length, skipped: all.filter((t) => t.skipped).length, byFramework },
  };
}

function skippedPy(s: SymbolFact): boolean {
  return (s.decorators ?? []).some((d) => /skip|xfail/.test(d));
}

export interface TestMapping {
  path: string;
  /** Repository files the test file imports or references, one hop. */
  files: string[];
  /** Repository symbols the test file references. */
  symbols: string[];
  /** Per test, the symbols its body references (Python only). */
  perTest: Record<string, string[]>;
  /** The test file has no edge into non-test repository code. */
  unmapped: boolean;
}

/**
 * Maps each test file to the production code it touches, using one hop of graph edges. Targets that are themselves test
 * files are ignored, so a test helper is not counted as application code.
 */
export function mapTests(graph: DependencyGraph, discovery: DiscoveryResult): { mappings: TestMapping[]; unmapped: string[] } {
  const testPaths = new Set(discovery.files.map((f) => f.path));
  const support = new Set(discovery.supportFiles);
  const isApp = (path: string) => !testPaths.has(path) && !support.has(path);
  const mappings: TestMapping[] = [];
  const byPath = new Map<string, string[]>();
  for (const n of graph.nodes.values()) if (n.path) (byPath.get(n.path) ?? byPath.set(n.path, []).get(n.path)!).push(n.id);
  for (const tf of discovery.files) {
    const files = new Set<string>();
    const symbols = new Set<string>();
    const perTest: Record<string, string[]> = {};
    for (const id of new Set([fileId(tf.path), ...(byPath.get(tf.path) ?? [])])) {
      for (const e of graph.outgoing(id)) {
        if (e.kind === "DEFINES" || e.kind === "IMPORTS_EXTERNAL" || e.kind === "UNRESOLVED") continue;
        const target = graph.nodes.get(e.to);
        if (!target || target.kind === "external" || target.kind === "unknown" || !target.path || !isApp(target.path)) continue;
        files.add(target.path);
        if (target.kind === "symbol") {
          symbols.add(target.id);
          const owner = tf.tests.find((t) => t.node === id);
          if (owner) (perTest[owner.name] ??= []).push(target.id);
        }
      }
    }
    mappings.push({ path: tf.path, files: [...files].sort(), symbols: [...symbols].sort(), perTest, unmapped: files.size === 0 });
  }
  return { mappings, unmapped: mappings.filter((m) => m.unmapped).map((m) => m.path) };
}
