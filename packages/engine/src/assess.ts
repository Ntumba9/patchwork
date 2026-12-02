import type { FactsCache } from "./cache.js";
import { detectBreaking, type BreakingFinding } from "./breaking.js";
import type { GitRepo } from "./git.js";
import { runImpact, type ImpactReport } from "./impact.js";
import { scoreRisk, type RiskAssessment, type RiskOptions } from "./risk.js";
import { selectFromRun, type SelectionReport } from "./select.js";

export interface AssessOptions extends RiskOptions {
  maxDepth?: number;
  cache?: FactsCache;
  maxFileBytes?: number;
  /** Repositories with more tree entries than this are refused outright. Default 20000. */
  maxFiles?: number;
  /** "auto" resolves TypeScript instance calls with the type checker, "off" never does. Default "auto". */
  types?: "auto" | "off";
  /** Cooperative cancellation: checked between stages. Aborted runs throw CancelledError. */
  signal?: AbortSignal;
}

export interface Assessment {
  base: string;
  head: string;
  risk: RiskAssessment;
  breaking: BreakingFinding[];
  impact: ImpactReport;
  selection: SelectionReport;
  durationMs: number;
}

/** The whole pipeline for one change: impact, tests, breaking changes and risk, from a single analysis. */
export async function assess(repo: GitRepo, baseRev: string, headRev: string, options: AssessOptions = {}): Promise<Assessment> {
  const started = performance.now();
  const maxDepth = options.maxDepth ?? 10;
  const run = await runImpact(repo, baseRev, headRev, { maxDepth, ...(options.cache ? { cache: options.cache } : {}), ...(options.maxFileBytes ? { maxFileBytes: options.maxFileBytes } : {}), ...(options.maxFiles ? { maxFiles: options.maxFiles } : {}), ...(options.types ? { types: options.types } : {}), ...(options.signal ? { signal: options.signal } : {}) });
  const selection = selectFromRun(run, maxDepth);
  const breaking = await detectBreaking(repo, run);
  const risk = scoreRisk(run.report, selection, breaking, run.headGraph, options);
  return { base: run.report.base, head: run.report.head, risk, breaking, impact: run.report, selection, durationMs: Math.round(performance.now() - started) };
}
