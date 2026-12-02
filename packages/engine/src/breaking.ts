import type { GitRepo } from "./git.js";
import { discoverRoutes, type Route } from "./routes.js";
import { dependantEdgeFilter, type ImpactRun, type ImpactSeed } from "./impact.js";
import type { FileRecord, MemberFact, ParamFact, SymbolFact } from "./types.js";

export type Severity = "low" | "medium" | "high" | "critical";

export type BreakingRule =
  | "removed_export"
  | "unexported_symbol"
  | "renamed_symbol"
  | "required_param_added"
  | "param_removed"
  | "param_reordered"
  | "param_now_required"
  | "param_type_changed"
  | "return_type_changed"
  | "interface_member_removed"
  | "interface_required_member_added"
  | "interface_member_changed"
  | "exported_signature_changed"
  | "schema_model_column_removed"
  | "schema_model_column_required_added"
  | "schema_model_column_changed"
  | "schema_model_table_changed"
  | "endpoint_removed"
  | "endpoint_path_changed"
  | "endpoint_method_changed"
  | "schema_destructive"
  | "schema_changed"
  | "dependency_major_bump"
  | "dependency_removed"
  | "dependency_changed";

export interface BreakingFinding {
  rule: BreakingRule;
  severity: Severity;
  /** Why the severity is what it is: the rule's base level and any adjustment for dependants. */
  severityReason: string;
  component: { path: string; symbol?: string; kind: string };
  modification: string;
  dependants: { direct: number; indirect: number; files: string[] };
  evidence: { path: string; line?: number; note: string }[];
  verification: string[];
}

const LEVELS: Severity[] = ["low", "medium", "high", "critical"];
const BASE: Record<BreakingRule, Severity> = {
  removed_export: "high",
  unexported_symbol: "high",
  renamed_symbol: "high",
  required_param_added: "high",
  param_removed: "high",
  param_reordered: "high",
  param_now_required: "high",
  param_type_changed: "medium",
  return_type_changed: "medium",
  interface_member_removed: "high",
  interface_required_member_added: "medium",
  interface_member_changed: "medium",
  exported_signature_changed: "medium",
  schema_model_column_removed: "high",
  schema_model_column_required_added: "high",
  schema_model_column_changed: "medium",
  schema_model_table_changed: "critical",
  endpoint_removed: "high",
  endpoint_path_changed: "high",
  endpoint_method_changed: "high",
  schema_destructive: "critical",
  schema_changed: "medium",
  dependency_major_bump: "medium",
  dependency_removed: "high",
  dependency_changed: "low",
};

const bump = (s: Severity, by: number): Severity => LEVELS[Math.max(0, Math.min(3, LEVELS.indexOf(s) + by))]!;

/** Looks a symbol up by its id, which is unique within a file. The qualified name is not: a TypeScript interface and a const can share one name. */
function symbolOf(rec: FileRecord | undefined, id: string): SymbolFact | undefined {
  return rec?.facts?.symbols.find((s) => s.id === id);
}

const idOf = (seed: ImpactSeed) => seed.node.slice(seed.node.indexOf("#") + 1);

function paramRules(before: SymbolFact, after: SymbolFact): { rule: BreakingRule; text: string }[] {
  const out: { rule: BreakingRule; text: string }[] = [];
  const b = (before.params ?? []).filter((p) => p.kind === "positional" || p.kind === "kwonly");
  const a = (after.params ?? []).filter((p) => p.kind === "positional" || p.kind === "kwonly");
  const aByName = new Map(a.map((p) => [p.name, p]));
  const bByName = new Map(b.map((p) => [p.name, p]));
  for (const p of b) if (!aByName.has(p.name)) out.push({ rule: "param_removed", text: `parameter ${p.name} was removed` });
  for (const p of a) if (!bByName.has(p.name) && !p.optional) out.push({ rule: "required_param_added", text: `required parameter ${p.name} was added` });
  for (const p of a) {
    const old = bByName.get(p.name);
    if (!old) continue;
    if (old.optional && !p.optional) out.push({ rule: "param_now_required", text: `parameter ${p.name} is now required` });
    if (old.type && p.type && old.type !== p.type) out.push({ rule: "param_type_changed", text: `parameter ${p.name} type ${old.type} -> ${p.type}` });
  }
  const common = (list: ParamFact[], other: Map<string, ParamFact>) => list.filter((p) => other.has(p.name) && p.kind === "positional").map((p) => p.name);
  const ob = common(b, aByName);
  const oa = common(a, bByName);
  if (ob.join(",") !== oa.join(",")) out.push({ rule: "param_reordered", text: `positional parameters reordered: (${ob.join(", ")}) -> (${oa.join(", ")})` });
  if (before.returnType && after.returnType && before.returnType !== after.returnType) out.push({ rule: "return_type_changed", text: `return type ${before.returnType} -> ${after.returnType}` });
  return out;
}

/** SQLAlchemy model: members are columns, relationships and `__tablename__`. */
function modelRules(before: SymbolFact, after: SymbolFact): { rule: BreakingRule; text: string }[] {
  const out: { rule: BreakingRule; text: string }[] = [];
  const b = new Map((before.members ?? []).map((m) => [m.name, m]));
  const a = new Map((after.members ?? []).map((m) => [m.name, m]));
  for (const m of b.values()) if (!a.has(m.name)) out.push({ rule: m.name === "__tablename__" ? "schema_model_table_changed" : "schema_model_column_removed", text: `${m.name === "__tablename__" ? "table name" : "column " + m.name} was removed from the model` });
  for (const m of a.values()) {
    const old = b.get(m.name);
    if (!old) {
      const hasDefault = /default|primary_key|autoincrement|relationship\(/.test(m.type);
      if (!m.optional && !hasDefault && m.name !== "__tablename__") out.push({ rule: "schema_model_column_required_added", text: `non-nullable column ${m.name} was added without a default` });
    } else if (old.type !== m.type) {
      out.push({ rule: m.name === "__tablename__" ? "schema_model_table_changed" : "schema_model_column_changed", text: m.name === "__tablename__" ? `table name ${old.type} -> ${m.type}` : `column ${m.name}: ${old.type} -> ${m.type}` });
    }
  }
  return out;
}

function memberRules(before: SymbolFact, after: SymbolFact): { rule: BreakingRule; text: string }[] {
  if (before.kind === "class" || after.kind === "class") return modelRules(before, after);
  const out: { rule: BreakingRule; text: string }[] = [];
  const b = new Map((before.members ?? []).map((m) => [m.name, m]));
  const a = new Map((after.members ?? []).map((m) => [m.name, m]));
  for (const m of b.values()) if (!a.has(m.name)) out.push({ rule: "interface_member_removed", text: `member ${m.name} was removed` });
  for (const m of a.values()) {
    const old = b.get(m.name);
    if (!old) {
      if (!m.optional) out.push({ rule: "interface_required_member_added", text: `required member ${m.name} was added` });
      continue;
    }
    const changed = (x: MemberFact, y: MemberFact) => (x.type !== y.type ? `type ${x.type} -> ${y.type}` : x.optional && !y.optional ? "now required" : !x.readonly && y.readonly ? "now readonly" : "");
    const c = changed(old, m);
    if (c) out.push({ rule: "interface_member_changed", text: `member ${m.name}: ${c}` });
  }
  return out;
}

function semverMajor(v: string): number | undefined {
  const m = /(\d+)\.(\d+|x|\*)/.exec(v) ?? /^[^\d]*(\d+)$/.exec(v);
  return m ? Number(m[1]) : undefined;
}

const DESTRUCTIVE_SQL = /\b(drop\s+(table|column|index|constraint)|rename\s+(to|column|table)|alter\s+column\b.*\btype\b|set\s+not\s+null|add\s+column\b.*\bnot\s+null\b(?!.*default)|truncate)\b/i;

function changedLines(base: string, head: string) {
  const norm = (t: string) => t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const b = norm(base);
  const h = norm(head);
  const bs = new Set(b);
  const hs = new Set(h);
  return { added: h.filter((l) => !bs.has(l)), removed: b.filter((l) => !hs.has(l)) };
}

/**
 * Rule-based breaking change detection over an impact run. A modification is reported only when a named rule matches.
 * Body-only edits, new symbols and added optional parameters are not breaking and are not reported.
 */
export async function detectBreaking(repo: GitRepo, run: ImpactRun): Promise<BreakingFinding[]> {
  const { report, diff, baseSnap, headSnap } = run;
  const baseRecs = new Map(baseSnap.files.map((f) => [f.path, f]));
  const headRecs = new Map(headSnap.files.map((f) => [f.path, f]));
  // Dependants are found per seed. The impact list attributes each dependant to one seed only, which would undercount here.
  const dependantsOf = (seed: ImpactSeed): { path: string; level: "direct" | "indirect" }[] => {
    const graph = seed.graph === "base" ? run.baseGraph : run.headGraph;
    if (!graph.nodes.has(seed.node)) return [];
    const hits = graph.traverse([seed.node], { direction: "in", maxDepth: report.maxDepth, edgeFilter: dependantEdgeFilter(graph, seed.node.startsWith("sym:")) });
    const all = [...hits.values()].map((h) => ({ id: h.id, path: h.id.replace(/^(file|sym):/, "").split("#")[0]!, level: h.depth === 1 ? ("direct" as const) : ("indirect" as const) }));
    // a file that is only reached because a symbol in it uses the seed is the same dependant, counted once
    const withSymbols = new Set(all.filter((h) => h.id.startsWith("sym:")).map((h) => h.path));
    return all.filter((h) => h.id.startsWith("sym:") || !withSymbols.has(h.path));
  };
  const findings: BreakingFinding[] = [];

  const add = (rule: BreakingRule, seed: ImpactSeed | undefined, component: BreakingFinding["component"], modification: string, evidence: BreakingFinding["evidence"], extraVerify: string[] = []) => {
    const deps = seed ? dependantsOf(seed) : [];
    const direct = deps.filter((d) => d.level === "direct").length;
    const indirect = deps.length - direct;
    let severity = BASE[rule];
    let reason = `rule ${rule} is ${severity} by default`;
    if (seed && !rule.startsWith("schema") && !rule.startsWith("dependency")) {
      if (deps.length === 0) {
        severity = bump(severity, -1);
        reason += "; lowered one level because no dependant was found in this repository (external users are not visible)";
      } else if (rule === "exported_signature_changed") {
        reason += "; not raised for its dependants because the specific change is unknown";
      } else if (direct >= 10) {
        severity = bump(severity, 1);
        reason += `; raised one level because ${direct} components depend on it directly`;
      }
    }
    const files = [...new Set(deps.map((d) => d.path))].sort().slice(0, 10);
    const verification = [
      ...(direct + indirect > 0 ? [`Review or run tests for the ${direct} direct and ${indirect} indirect dependants listed in the impact report.`] : []),
      ...extraVerify,
    ];
    findings.push({ rule, severity, severityReason: reason, component, modification, dependants: { direct, indirect, files }, evidence, verification });
  };

  // Symbols.
  const deleted = report.seeds.filter((s) => s.change === "deleted" && s.symbol);
  const added = new Map<string, { path: string; sym: SymbolFact }>();
  for (const f of diff.files) {
    for (const c of f.symbolChanges) {
      if (c.change !== "added") continue;
      const sym = headRecs.get(f.path)?.facts?.symbols.find((x) => x.qualifiedName === c.qualifiedName && x.startLine === c.after?.startLine);
      if (sym) added.set(`${f.path}#${c.qualifiedName}`, { path: f.path, sym });
    }
  }
  const renamedTo = new Set<string>();
  for (const seed of deleted) {
    const oldPath = seed.path;
    const sym = symbolOf(baseRecs.get(oldPath), idOf(seed));
    if (!sym?.exported) continue;
    const match = [...added.entries()].find(([k, v]) => !renamedTo.has(k) && v.sym.kind === sym.kind && v.sym.bodyHash === sym.bodyHash && v.sym.name !== sym.name);
    const component = { path: oldPath, symbol: seed.symbol!, kind: sym.kind };
    const ev = [{ path: oldPath, line: sym.startLine, note: `declared here at base: ${sym.signature ?? sym.name}` }];
    if (match) {
      renamedTo.add(match[0]);
      add("renamed_symbol", seed, component, `${seed.symbol} was renamed to ${match[1].sym.qualifiedName} (${match[1].path})`, [...ev, { path: match[1].path, line: match[1].sym.startLine, note: "same normalised body under a new name" }], [`Update callers to use ${match[1].sym.qualifiedName}, or keep a deprecated alias.`]);
    } else {
      add("removed_export", seed, component, `exported ${sym.kind} ${seed.symbol} was removed`, ev, ["Confirm no external consumer imports it, or keep a deprecated alias for one release."]);
    }
  }

  for (const seed of report.seeds) {
    if (!seed.symbol || seed.change === "added" || seed.change === "deleted" || seed.change === "module_level") continue;
    const before = symbolOf(baseRecs.get(diff.files.find((f) => f.path === seed.path)?.oldPath ?? seed.path), idOf(seed));
    const after = symbolOf(headRecs.get(seed.path), idOf(seed));
    if (!before || !after || !before.exported || before.kind !== after.kind) continue;
    const component = { path: seed.path, symbol: seed.symbol, kind: after.kind };
    if (seed.change === "unexported") {
      add("unexported_symbol", seed, component, `${seed.symbol} is no longer exported`, [{ path: seed.path, line: after.startLine, note: "export removed" }]);
      continue;
    }
    if (seed.change !== "signature_changed" && !before.members && !after.members) continue;
    const details = [...paramRules(before, after), ...memberRules(before, after)];
    const ev = [
      { path: seed.path, line: before.startLine, note: `before: ${before.signature ?? before.name}` },
      { path: seed.path, line: after.startLine, note: `after: ${after.signature ?? after.name}` },
    ];
    if (details.length === 0 && (before.params !== undefined || after.params !== undefined || before.members !== undefined || after.members !== undefined)) continue; // only compatible additions (optional parameters or members) or type-parameter edits
    if (details.length === 0) {
      add("exported_signature_changed", seed, component, `exported ${after.kind} ${seed.symbol} changed shape; the specific change is not covered by a finer rule`, ev, ["Compare the two signatures and decide whether callers are affected."]);
    }
    for (const d of details) add(d.rule, seed, component, d.text, ev, ["Check each caller passes arguments that satisfy the new signature."]);
  }

  // Dependencies.
  for (const d of report.dependencyChanges) {
    const comp = { path: d.path, symbol: d.name, kind: "dependency" };
    if (d.kind === "removed") add("dependency_removed", undefined, comp, `dependency ${d.name} (${d.section}) was removed`, [{ path: d.path, note: `was ${d.before}` }], ["Search for remaining imports of the package."]);
    else if (d.kind === "changed") {
      const [from, to] = [semverMajor(d.before ?? ""), semverMajor(d.after ?? "")];
      if (from !== undefined && to !== undefined && to > from) add("dependency_major_bump", undefined, comp, `${d.name} ${d.before} -> ${d.after} is a major version bump`, [{ path: d.path, note: `${d.before} -> ${d.after}` }], ["Read the upstream changelog for breaking changes.", "Run the full test suite."]);
      else if (from !== undefined && to !== undefined && to < from) add("dependency_changed", undefined, comp, `${d.name} was downgraded ${d.before} -> ${d.after}`, [{ path: d.path, note: `${d.before} -> ${d.after}` }]);
      else add("dependency_changed", undefined, comp, `${d.name} ${d.before} -> ${d.after} (not a major bump, or not comparable)`, [{ path: d.path, note: `${d.before} -> ${d.after}` }]);
    }
  }

  // Endpoints: Express, Fastify, Flask and FastAPI routes in changed files.
  const changedPaths = new Set(diff.files.flatMap((f) => [f.path, ...(f.oldPath ? [f.oldPath] : [])]));
  const key = (r: Route) => `${r.method} ${r.path}`;
  const baseRoutes = discoverRoutes(baseSnap).filter((r) => changedPaths.has(r.file));
  const headRoutes = discoverRoutes(headSnap).filter((r) => changedPaths.has(r.file));
  const headKeys = new Set(headRoutes.map(key));
  const baseKeys = new Set(baseRoutes.map(key));
  const handled = new Set<Route>();
  for (const r of baseRoutes) {
    if (headKeys.has(key(r))) continue;
    const comp = { path: r.file, symbol: `${r.method} ${r.path}`, kind: "endpoint" };
    const ev = [{ path: r.file, line: r.line, note: `${r.framework} route ${key(r)} at base` }];
    const sameHandler = r.handler ? headRoutes.find((h) => h.handler === r.handler && h.file === r.file && !baseKeys.has(key(h)) && !handled.has(h)) : undefined;
    if (sameHandler) {
      handled.add(sameHandler);
      if (sameHandler.path !== r.path) add("endpoint_path_changed", undefined, comp, `${r.method} ${r.path} is now ${sameHandler.method} ${sameHandler.path}`, [...ev, { path: sameHandler.file, line: sameHandler.line, note: `now ${key(sameHandler)}` }], ["Update clients, proxies and API documentation to the new path, or keep the old path as an alias."]);
      else add("endpoint_method_changed", undefined, comp, `${r.path} no longer accepts ${r.method}; it now accepts ${sameHandler.method}`, [...ev, { path: sameHandler.file, line: sameHandler.line, note: `now ${key(sameHandler)}` }], ["Check clients that call this path with the old method."]);
      continue;
    }
    const added = headRoutes.filter((h) => h.file === r.file && !baseKeys.has(key(h))).map(key);
    add("endpoint_removed", undefined, comp, `endpoint ${key(r)} is no longer registered${added.length ? `; routes added in the same file: ${added.slice(0, 3).join(", ")} (it may have been renamed)` : ""}`, ev, ["Check that no client, test or documentation still calls this endpoint."]);
  }

  // Schema files: SQL and Prisma, by changed lines.
  const schemaFiles = diff.files.filter((f) => f.kind === "schema" && /\.(sql|prisma)$/i.test(f.path));
  const blobs = await repo.readBlobs(schemaFiles.flatMap((f) => [f.baseBlob, f.headBlob].filter((x): x is string => Boolean(x))));
  const text = (sha?: string) => (sha ? (blobs.get(sha)?.toString("utf8") ?? "") : "");
  for (const f of schemaFiles) {
    const { added: addedLines, removed } = changedLines(text(f.baseBlob), text(f.headBlob));
    const comp = { path: f.path, kind: "schema" };
    const prismaRemoved = /\.prisma$/i.test(f.path) ? removed.filter((l) => /^\w+\s+\w+/.test(l) && !/^(model|enum|generator|datasource|\/\/)/.test(l)) : [];
    const destructive = [...addedLines.filter((l) => DESTRUCTIVE_SQL.test(l)), ...prismaRemoved.map((l) => `removed: ${l}`)];
    if (f.status === "added") continue;
    if (destructive.length) add("schema_destructive", undefined, comp, `destructive or constraint-tightening schema change: ${destructive.slice(0, 3).join("; ")}`, destructive.slice(0, 5).map((l) => ({ path: f.path, note: l })), ["Run the migration against a copy of production data.", "Confirm application code no longer reads the removed or changed columns."]);
    else add("schema_changed", undefined, comp, "schema file changed; no destructive statement matched, effects on existing data were not analysed", [{ path: f.path, note: `${addedLines.length} lines added, ${removed.length} removed` }], ["Review the migration for data and compatibility effects."]);
  }

  const rank = (s: Severity) => LEVELS.indexOf(s);
  return findings.sort((a, b) => rank(b.severity) - rank(a.severity) || a.component.path.localeCompare(b.component.path) || a.rule.localeCompare(b.rule));
}
