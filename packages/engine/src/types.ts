/**
 * Shared fact and result types.
 *
 * NOTE: this file is a reconstruction. The original was lost in a repository upload and was rebuilt from how the other
 * modules, tests and docs use these types. See docs/RECONSTRUCTION.md.
 */

/** Bump when extraction output changes, so cached facts from older analysers are not reused. */
export const ANALYZER_VERSION = "0.5.3";

export type Language = "typescript" | "javascript" | "python" | "other";

/** Thrown when an analysis is aborted through its AbortSignal. Callers can match on the class. */
export class CancelledError extends Error {
  constructor(message = "analysis cancelled") {
    super(message);
    this.name = "CancelledError";
  }
}

/** The reason given to AbortController.abort, when it is an Error, so a deadline or memory stop says why. */
function abortMessage(signal: AbortSignal): string | undefined {
  return signal.reason instanceof Error && signal.reason.name !== "AbortError" ? signal.reason.message : undefined;
}

/** Cooperative cancellation check. Call between pipeline stages. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CancelledError(abortMessage(signal));
}

/** Race a promise against an abort signal. The underlying work is not stopped, only stopped being waited for. */
export function withAbort<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(new CancelledError(abortMessage(signal)));
  return Promise.race([p, new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new CancelledError()), { once: true }))]);
}

export type FileKind =
  | "source"
  | "test-candidate"
  | "vendored"
  | "generated"
  | "lockfile"
  | "manifest"
  | "config"
  | "schema"
  | "docs"
  | "asset"
  | "other";

export type SkipReason = "symlink" | "submodule" | "not-analysable" | "excluded-kind" | "too-large" | "binary";

export type SymbolKind = "function" | "method" | "class" | "interface" | "type" | "enum" | "variable" | "namespace";

export interface Diagnostic {
  line: number;
  message: string;
}

export interface ParamFact {
  name: string;
  kind: "positional" | "rest" | "kwonly" | "varkw";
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
  /** Unique within the file: the qualified name, with `#n` appended for repeated definitions. */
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
  isStatic?: boolean;
  decorators?: string[];
  /** Interface or type-literal members, or model columns for Python classes that look like SQLAlchemy models. */
  members?: MemberFact[];
  /** Hash of the normalised body, unaffected by whitespace, comments and optional semicolons. */
  bodyHash: string;
}

export interface ImportName {
  imported: string;
  local: string;
}

export interface ImportFact {
  specifier: string;
  kind: "static" | "require" | "dynamic" | "reexport" | "import" | "from";
  names: ImportName[];
  line: number;
  resolvable: boolean;
  /** Python relative import level (number of leading dots). */
  level?: number;
  typeOnly?: boolean;
  /** Inside a function body, so it only runs when the function is called. */
  nested?: boolean;
}

export interface ExportFact {
  name: string;
  kind: "declaration" | "named" | "default" | "reexport" | "star" | "all";
  localName?: string;
  from?: string;
  line: number;
}

export type RefUse = "read" | "call" | "new" | "type" | "extends" | "implements";

export interface RefFact {
  name: string;
  chain?: string[];
  line: number;
  use: RefUse;
}

export interface TestCallFact {
  name: string;
  kind: "suite" | "test";
  line: number;
  endLine: number;
  /** Index of the enclosing suite in the same list. */
  parent?: number;
  skipped?: boolean;
  dynamicName?: boolean;
}

export interface RouteCallFact {
  method: string;
  path: string;
  line: number;
  receiver: string;
}

export interface ParseResult {
  status: "ok" | "partial" | "failed";
  symbols: SymbolFact[];
  imports: ImportFact[];
  exports: ExportFact[];
  diagnostics: Diagnostic[];
  references?: RefFact[];
  shadowedReferences?: number;
  dynamicAll?: boolean;
  tests?: TestCallFact[];
  routes?: RouteCallFact[];
}

export interface FileRecord {
  path: string;
  blobSha: string;
  size: number;
  language: Language;
  kind: FileKind;
  status: "parsed" | "partial" | "failed" | "skipped";
  skipReason?: SkipReason;
  error?: string;
  facts?: ParseResult;
}

export interface Completeness {
  totalFiles: number;
  eligible: number;
  parsed: number;
  partial: number;
  failed: number;
  skipped: Record<string, number>;
  /** (parsed + partial) / eligible */
  ratio: number;
  /** parsed / eligible */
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

export type ChangeStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "typechange";

export interface Hunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

export interface SymbolChange {
  qualifiedName: string;
  kind: SymbolKind;
  change: "added" | "deleted" | "modified" | "signature_changed";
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
  symbolAnalysis: "done" | "partial" | "unavailable";
  symbolAnalysisNote?: string;
  symbolChanges: SymbolChange[];
}

export interface DiffAnalysis {
  analyzerVersion: string;
  base: { rev: string; commit: string };
  head: { rev: string; commit: string };
  files: ChangedFile[];
  summary: { files: number; byStatus: Record<string, number>; symbolChanges: number; unanalysed: number };
}
