import { classifyPath, detectLanguage } from "./classify.js";
import { GitRepo, type RawChange } from "./git.js";
import { decodeSource, parseFiles, type ParseInput } from "./parse.js";
import { ANALYZER_VERSION, type ChangedFile, type DiffAnalysis, type ParseResult, type SymbolChange, type SymbolFact } from "./types.js";

export interface DiffOptions {
  maxFileBytes?: number;
  /** Per-file hunk extraction spawns one git process per changed file; beyond this many files hunks are omitted. */
  maxFilesWithHunks?: number;
}

/** Compares two symbol tables by qualified name, using body hashes so formatting and comments never count. */
export function compareSymbols(before: SymbolFact[], after: SymbolFact[]): SymbolChange[] {
  const keyed = (list: SymbolFact[]) => new Map(list.map((s) => [s.id, s]));
  const b = keyed(before);
  const a = keyed(after);
  const changes: SymbolChange[] = [];
  const span = (s: SymbolFact) => ({ startLine: s.startLine, endLine: s.endLine, ...(s.signature ? { signature: s.signature } : {}) });
  for (const [id, old] of b) {
    const now = a.get(id);
    if (!now) {
      changes.push({ qualifiedName: old.qualifiedName, kind: old.kind, change: "deleted", exportedBefore: old.exported, exportedAfter: false, before: span(old) });
    } else if (old.signature !== now.signature || old.exported !== now.exported) {
      changes.push({ qualifiedName: now.qualifiedName, kind: now.kind, change: old.signature !== now.signature ? "signature_changed" : "modified", exportedBefore: old.exported, exportedAfter: now.exported, before: span(old), after: span(now) });
    } else if (old.bodyHash !== now.bodyHash) {
      changes.push({ qualifiedName: now.qualifiedName, kind: now.kind, change: "modified", exportedBefore: old.exported, exportedAfter: now.exported, before: span(old), after: span(now) });
    }
  }
  for (const [id, now] of a) {
    if (!b.has(id)) changes.push({ qualifiedName: now.qualifiedName, kind: now.kind, change: "added", exportedBefore: false, exportedAfter: now.exported, after: span(now) });
  }
  return changes.sort((x, y) => x.qualifiedName.localeCompare(y.qualifiedName) || x.change.localeCompare(y.change));
}

/**
 * Analyses the difference between two revisions: changed files, hunks, and symbol-level changes
 * for files in a supported language. Files that cannot be compared are listed with the reason.
 */
export async function analyseDiff(repo: GitRepo, baseRev: string, headRev: string, options: DiffOptions = {}): Promise<DiffAnalysis> {
  const maxBytes = options.maxFileBytes ?? 1_000_000;
  const maxHunkFiles = options.maxFilesWithHunks ?? 2000;
  const [baseCommit, headCommit] = await Promise.all([repo.resolveCommit(baseRev), repo.resolveCommit(headRev)]);
  const raw = await repo.rawDiff(baseCommit, headCommit);

  const files: ChangedFile[] = [];
  for (const [i, change] of raw.entries()) {
    const language = detectLanguage(change.path);
    const kind = classifyPath(change.path);
    files.push({
      status: change.status,
      path: change.path,
      ...(change.oldPath ? { oldPath: change.oldPath } : {}),
      language,
      kind,
      ...(change.baseBlob ? { baseBlob: change.baseBlob } : {}),
      ...(change.headBlob ? { headBlob: change.headBlob } : {}),
      hunks: i < maxHunkFiles ? await repo.hunks(baseCommit, headCommit, change as RawChange) : [],
      symbolAnalysis: "unavailable",
      symbolChanges: [],
    });
  }

  const wanted = new Set<string>();
  const analysable = files.filter((f) => f.language !== "other" && (f.kind === "source" || f.kind === "test-candidate"));
  for (const f of analysable) {
    if (f.baseBlob) wanted.add(f.baseBlob);
    if (f.headBlob) wanted.add(f.headBlob);
  }
  const sizes = await repo.blobSizes([...wanted]);
  const readable = [...wanted].filter((s) => (sizes.get(s) ?? 0) <= maxBytes);
  const blobs = await repo.readBlobs(readable);

  const inputs: ParseInput[] = [];
  const decodedBinary = new Set<string>();
  for (const f of analysable) {
    for (const [side, sha, path] of [["base", f.baseBlob, f.oldPath ?? f.path], ["head", f.headBlob, f.path]] as const) {
      if (!sha) continue;
      const buf = blobs.get(sha);
      if (!buf) continue;
      const decoded = decodeSource(buf);
      if (decoded.binary) {
        decodedBinary.add(sha);
        continue;
      }
      inputs.push({ key: `${side}:${f.path}`, path, language: f.language, text: decoded.text });
    }
  }
  const parsed = await parseFiles(inputs);

  for (const f of files) {
    if (f.language === "other" || (f.kind !== "source" && f.kind !== "test-candidate")) {
      f.symbolAnalysisNote = f.language === "other" ? "language not supported" : `file kind ${f.kind} is not symbol-analysed`;
      continue;
    }
    const tooLarge = [f.baseBlob, f.headBlob].some((s) => s && (sizes.get(s) ?? 0) > maxBytes);
    if (tooLarge) {
      f.symbolAnalysisNote = "file exceeds size limit";
      continue;
    }
    const before = f.baseBlob ? parsed.get(`base:${f.path}`) : EMPTY;
    const after = f.headBlob ? parsed.get(`head:${f.path}`) : EMPTY;
    if (!before || !after) {
      f.symbolAnalysisNote = "file could not be read as text";
      continue;
    }
    if (before.status === "failed" || after.status === "failed") {
      f.symbolAnalysisNote = `parse failed on ${after.status === "failed" ? "head" : "base"}: ${(after.status === "failed" ? after : before).diagnostics[0]?.message ?? "unknown error"}`;
      continue;
    }
    f.symbolChanges = compareSymbols(before.symbols, after.symbols);
    f.symbolAnalysis = before.status === "partial" || after.status === "partial" ? "partial" : "done";
    if (f.symbolAnalysis === "partial") f.symbolAnalysisNote = "syntax errors present; recovered symbols may be incomplete";
  }

  const byStatus: Record<string, number> = {};
  for (const f of files) byStatus[f.status] = (byStatus[f.status] ?? 0) + 1;
  return {
    analyzerVersion: ANALYZER_VERSION,
    base: { rev: baseRev, commit: baseCommit },
    head: { rev: headRev, commit: headCommit },
    files,
    summary: {
      files: files.length,
      byStatus,
      symbolChanges: files.reduce((n, f) => n + f.symbolChanges.length, 0),
      unanalysed: files.filter((f) => f.symbolAnalysis === "unavailable").length,
    },
  };
}

const EMPTY: ParseResult = { status: "ok", symbols: [], imports: [], exports: [], diagnostics: [] };
