export const ANALYZER_VERSION = "0.5.3";

export type Language = "typescript" | "javascript" | "python" | "other";

export type FileKind =
  | "source"
  | "test-candidate"
  | "config"
  | "manifest"
  | "lockfile"
  | "schema"
  | "docs"
  | "generated"
  | "vendored"
  | "asset"
  | "other";

export type SymbolKind =
  | "function"
  | "class"
  | "method"
  | "interface"
  | "type"
  | "enum"
  | "variable"
  | "namespace";

export interface ParamFact {
  name: string;
  kind: "positional" | "kwonly" | "rest" | "varkw";
  optional: boolean;
  hasDefault: boolean;
  type?: string;
}

export interface MemberFact {
  name: string;
  optional: boolean;
  readonly: boolean;
  type: string;
}

export interface SymbolFact {
  /** Stable within a file: `<qualifiedName>` or `<qualifiedName>#<n>` for repeated names. */
  id: string;
  name: string;
  qualifiedName: string;
  kind: SymbolKind;
  exported: boolean;
  startLine: number;
  endLine: number;
  signature?: string;
  params?: ParamFact[];
  returnType?: string;
  members?: MemberFact[];
  decorators?: string[];
  isStatic?: boolean;
  /** Hash of the normalised body, insensitive to whitespace and comments. */
  bodyHash: string;
}

export interface ImportName {
  imported: string;
  local: string;
}

export interface ImportFact {
  /** Module specifier as written. Empty for `from . import x` in Python. */
  specifier: string;
  kind: "static" | "dynamic" | "require" | "reexport" | "from" | "import";
  names: ImportName[];
  line: number;
  /** Python relative import level, 0 for absolute. */
  level?: number;
  typeOnly?: boolean;
  /** False when the specifier is not a string literal, so the target cannot be known statically. */
  resolvable: boolean;
  /** Import occurs inside a function or method body. */
  nested?: boolean;
}

export interface ExportFact {
  name: string;
  kind: "declaration" | "named" | "default" | "reexport" | "star" | "all";
  localName?: string;
  from?: string;
  line: number;
}

export type RefUse = "call" | "new" | "read" | "type" | "extends" | "implements";

/**
 * A use of a name that is bound at module level (an import or a top-level declaration).
 * References whose name is shadowed by a local binding are not recorded.
 */
export interface RefFact {
  name: string;
  /** Property names accessed directly after the name, e.g. `ns.sub.fn` gives ["sub", "fn"]. */
  chain?: string[];
  line: number;
  use: RefUse;
}

export interface Diagnostic {
  line: number;
  message: string;
}

/** A test or suite found by a call such as `describe("x", ...)` or `it("x", ...)`. TypeScript and JavaScript only. */
export interface TestCallFact {
  name: string;
  kind: "suite" | "test";
  line: number;
  endLine: number;
  /** Index of the enclosing suite in the same list. */
  parent?: number;
  skipped?: boolean;
  /** Name is not a string literal. */
  dynamicName?: boolean;
}

/** An HTTP route registered by a call such as `app.get("/x", handler)`. */
export interface RouteCallFact {
  method: string;
  path: string;
  line: number;
  /** Name of the object the route is registered on, for example `app` or `router`. */
  receiver: string;
}

export interface ParseResult {
  /** ok: clean parse. partial: syntax errors but facts recovered. failed: nothing usable. */
  status: "ok" | "partial" | "failed";
  symbols: SymbolFact[];
  imports: ImportFact[];
  exports: ExportFact[];
  diagnostics: Diagnostic[];
  references?: RefFact[];
  /** TypeScript and JavaScript: describe/it/test calls. Whether the file is a test file is decided in test discovery. */
  tests?: TestCallFact[];
  /** TypeScript and JavaScript: route registrations with a string literal path. */
  routes?: RouteCallFact[];
  /** Uses of tracked names that were skipped because a local binding shadows them. */
  shadowedReferences?: number;
  /** Python only: `__all__` is assigned in a way that cannot be read statically. */
  dynamicAll?: boolean;
}

export type SkipReason =
  | "symlink"
  | "submodule"
  | "too-large"
  | "binary"
  | "not-analysable"
  | "excluded-kind";

export type FileStatus = "parsed" | "partial" | "failed" | "skipped";

export interface FileRecord {
  path: string;
  blobSha: string;
  size: number;
  language: Language;
  kind: FileKind;
  status: FileStatus;
  skipReason?: SkipReason;
  error?: string;
  facts?: ParseResult;
}

export interface Completeness {
  totalFiles: number;
  /** Files with a supported language, kind source or test-candidate, within limits. */
  eligible: number;
  parsed: number;
  partial: number;
  failed: number;
  skipped: Record<string, number>;
  /** (parsed + partial) / eligible, 1 when nothing was eligible. */
  ratio: number;
  /** parsed / eligible. */
  cleanRatio: number;
}

export interface SnapshotAnalysis {
  analyzerVersion: string;
  commit: string;
  files: FileRecord[];
  completeness: Completeness;
  cache?: { hits: number; misses: number };
  durationMs: number;
}

export interface Hunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

export type ChangeStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "typechange";

export type SymbolChangeKind = "added" | "deleted" | "modified" | "signature_changed";

export interface SymbolChange {
  qualifiedName: string;
  kind: SymbolKind;
  change: SymbolChangeKind;
  exportedBefore: boolean;
  exportedAfter: boolean;
  before?: { startLine: number; endLine: number; signature?: string };
  after?: { startLine: number; endLine: number; signature?: string };
}

export interface ChangedFile {
  status: ChangeStatus;
  path: string;
  oldPath?: string;
  language: Language;
  kind: FileKind;
  baseBlob?: string;
  headBlob?: string;
  hunks: Hunk[];
  /** Why symbol-level comparison was not possible, when it was not. */
  symbolAnalysis: "done" | "partial" | "unavailable";
  symbolAnalysisNote?: string;
  symbolChanges: SymbolChange[];
}

export interface DiffAnalysis {
  analyzerVersion: string;
  base: { rev: string; commit: string };
  head: { rev: string; commit: string };
  files: ChangedFile[];
  summary: {
    files: number;
    byStatus: Record<string, number>;
    symbolChanges: number;
    unanalysed: number;
  };
}
