import type { BreakingFinding, Severity } from "./breaking.js";
import type { DependencyGraph } from "./graph.js";
import type { ImpactReport } from "./impact.js";
import type { SelectionReport } from "./select.js";

export type RiskLevel = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export interface RiskFactor {
  name: string;
  points: number;
  max: number;
  /** The inputs and the arithmetic, so the number can be reproduced by hand. */
  detail: string;
}

export interface RiskAssessment {
  score: number;
  level: RiskLevel;
  factors: RiskFactor[];
  thresholds: { MEDIUM: number; HIGH: number; CRITICAL: number };
  /** The weights are expert heuristics. They have not been calibrated against outcomes. */
  caveat: string;
}

export interface RiskOptions {
  /** Case-insensitive path fragments that mark security-sensitive code. */
  sensitivePaths?: string[];
}

export const DEFAULT_SENSITIVE = ["auth", "crypt", "session", "token", "password", "secret", "permission", "security", "login", "oauth", "jwt", "rbac", "acl", "csrf", "sanitiz"];
export const THRESHOLDS = { MEDIUM: 25, HIGH: 50, CRITICAL: 75 };
const SEVERITY_POINTS: Record<Severity, number> = { low: 3, medium: 8, high: 15, critical: 20 };

const cap = (n: number, max: number) => Math.max(0, Math.min(max, Math.round(n)));

/**
 * Additive risk score from named factors. Each factor reports its points and the inputs behind them.
 * Historical failure data is not a factor: there is no data source for it yet.
 */
export function scoreRisk(impact: ImpactReport, selection: SelectionReport, breaking: BreakingFinding[], headGraph: DependencyGraph, options: RiskOptions = {}): RiskAssessment {
  const factors: RiskFactor[] = [];
  const sensitive = (options.sensitivePaths ?? DEFAULT_SENSITIVE).map((s) => s.toLowerCase());
  const isSensitive = (path: string) => sensitive.some((s) => path.toLowerCase().includes(s));

  // 1. Blast radius: share of the repository's analysed files that contain an impacted component, square-root scaled
  // so a change touching 1 percent of files scores 2.5 and one touching a quarter scores 12.5. It reaches the
  // maximum only when every file is affected, so large changes can still be told apart.
  const impacted = impact.impacts.length;
  let totalFiles = 0;
  for (const n of headGraph.nodes.values()) if (n.kind === "file") totalFiles++;
  const share = totalFiles > 0 ? Math.min(1, impact.affectedFiles.length / totalFiles) : 0;
  const radius = cap(25 * Math.sqrt(share), 25);
  factors.push({ name: "blast radius", points: radius, max: 25, detail: `${impacted} impacted components in ${impact.affectedFiles.length} of ${totalFiles} files (${(share * 100).toFixed(1)}%): round(25 * sqrt(${share.toFixed(3)})) = ${radius}` });

  // 2. Dependency depth.
  const maxDepth = impact.impacts.reduce((m, i) => Math.max(m, i.depth), 0);
  const depth = cap(2 * Math.max(0, maxDepth - 1), 10);
  factors.push({ name: "dependency depth", points: depth, max: 10, detail: `deepest dependant is ${maxDepth} hops away: 2 * (${maxDepth} - 1) = ${depth}, capped at 10` });

  // 3. Public interface modifications: worst finding plus a small amount per extra finding.
  const publicFindings = breaking.filter((b) => !b.rule.startsWith("schema") && !b.rule.startsWith("dependency"));
  const worst = publicFindings.reduce((m, b) => Math.max(m, SEVERITY_POINTS[b.severity]), 0);
  const extra = cap(Math.max(0, publicFindings.length - 1), 5);
  factors.push({ name: "public interface changes", points: worst + extra, max: 25, detail: `${publicFindings.length} breaking finding(s); worst is ${publicFindings[0]?.severity ?? "none"} = ${worst}, plus ${extra} for the others (1 each, capped at 5)` });

  // 4. Security-sensitive components.
  const changedSensitive = impact.seeds.filter((s) => isSensitive(s.path));
  const affectedSensitive = impact.affectedFiles.filter((p) => isSensitive(p) && !changedSensitive.some((s) => s.path === p));
  const sec = changedSensitive.length ? 15 : affectedSensitive.length ? 8 : 0;
  factors.push({ name: "security-sensitive code", points: sec, max: 15, detail: changedSensitive.length ? `changed code under a sensitive path: ${[...new Set(changedSensitive.map((s) => s.path))].slice(0, 3).join(", ")}` : affectedSensitive.length ? `affected code under a sensitive path: ${affectedSensitive.slice(0, 3).join(", ")}` : `no changed or affected path contains ${sensitive.slice(0, 5).join(", ")}...` });

  // 5. Schema.
  const schema = breaking.filter((b) => b.rule.startsWith("schema"));
  const schemaPoints = schema.some((b) => b.rule === "schema_destructive") ? 20 : schema.length ? 10 : 0;
  factors.push({ name: "database schema", points: schemaPoints, max: 20, detail: schema.length ? schema.map((b) => `${b.component.path}: ${b.rule}`).join("; ") : "no schema file changed" });

  // 6. Dependency changes.
  const depFindings = breaking.filter((b) => b.rule.startsWith("dependency"));
  const depPoints = cap(depFindings.reduce((n, b) => n + (b.severity === "high" ? 6 : b.severity === "medium" ? 4 : 1), 0), 10);
  factors.push({ name: "dependency changes", points: depPoints, max: 10, detail: depFindings.length ? depFindings.map((b) => `${b.component.symbol}: ${b.rule}`).join("; ") : "no dependency version or presence changed" });

  // 7. Test coverage of what changed.
  const uncoveredChanged = selection.uncovered.filter((u) => u.role === "changed").length;
  const uncoveredDirect = selection.uncovered.filter((u) => u.role === "direct-dependant").length;
  const cov = cap(4 * uncoveredChanged + Math.min(5, uncoveredDirect), 15);
  factors.push({ name: "test coverage", points: cov, max: 15, detail: `${uncoveredChanged} changed component(s) no test reaches (4 each) + ${Math.min(5, uncoveredDirect)} for ${uncoveredDirect} untested direct dependant(s) (1 each, max 5), capped at 15` });

  // 8. Dependency uncertainty: unresolved import edges on the changed and affected files, and analysis gaps.
  const files = new Set([...impact.affectedFiles, ...impact.seeds.map((s) => s.path)]);
  let total = 0;
  let unresolved = 0;
  for (const e of headGraph.edges) {
    if (e.kind !== "IMPORTS" && e.kind !== "UNRESOLVED") continue;
    const from = e.from.replace(/^(file|sym):/, "").split("#")[0]!;
    if (!files.has(from)) continue;
    total++;
    if (e.kind === "UNRESOLVED") unresolved++;
  }
  const ratio = total ? unresolved / total : 0;
  const gaps = impact.insufficient.length;
  const unc = cap(20 * ratio + Math.min(4, gaps) + (selection.recommendation.mode === "full" ? 2 : 0), 10);
  factors.push({ name: "dependency uncertainty", points: unc, max: 10, detail: `${unresolved} of ${total} import edges in affected files are unresolved (ratio ${(ratio * 100).toFixed(1)}%, 20 * ratio) + ${Math.min(4, gaps)} for ${gaps} insufficient-information item(s) (1 each, max 4)${selection.recommendation.mode === "full" ? " + 2 because a full test run is recommended" : ""}, capped at 10` });

  const score = Math.min(100, factors.reduce((n, f) => n + f.points, 0));
  const level: RiskLevel = score >= THRESHOLDS.CRITICAL ? "CRITICAL" : score >= THRESHOLDS.HIGH ? "HIGH" : score >= THRESHOLDS.MEDIUM ? "MEDIUM" : "LOW";
  return {
    score,
    level,
    factors,
    thresholds: THRESHOLDS,
    caveat: "Weights are expert heuristics, not calibrated against failure data. Historical failure information is not used.",
  };
}
