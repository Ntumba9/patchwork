#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { startServer } from "./server.js";
import { startWebhookServer, webhookConfigFromEnv } from "./github-server.js";
import { parseArgs } from "node:util";
import { GitRepo, CancelledError, analyseDiff, analyseImpact, analyseSnapshot, assess, parsePullRequestEvent, shouldAnalyse, renderComment, verifySignature, discoverTests, mapTests, selectTests, buildGraph, fileId, openSqliteCache } from "@patchwork/engine";

const USAGE = `patchwork <command> [options]

  scan  <repo> [--rev HEAD] [--json]          analyse a repository at a revision
  diff  <repo> --base <rev> --head <rev> [--json]   analyse a change between two revisions
  graph <repo> [--rev HEAD] [--json] [--cache file]          build the dependency graph: stats, cycles, unresolved imports
  impact <repo> --base <rev> --head <rev> [--depth 5] [--json] [--cache file] [--no-types] [--timeout-ms N] [--max-files N]   what a change affects, with the path that explains each item
  tests <repo> [--rev HEAD] [--json] [--cache file]   discover tests and map them to the code they use
  select <repo> --base <rev> --head <rev> [--depth 10] [--json] [--paths] [--cache file] [--no-types] [--fine-fixtures] [--fine-tests] [--timeout-ms N] [--max-files N]   tests to run for a change, with reasons and gaps
  serve <repo> [--port 7420] [--host 127.0.0.1] [--history file.json]   local developer interface
  github-serve   GitHub App webhook endpoint (env: PATCHWORK_GITHUB_APP_ID, PATCHWORK_GITHUB_INSTALLATION_ID, PATCHWORK_GITHUB_WEBHOOK_SECRET, PATCHWORK_GITHUB_REPO_DIR, key via PATCHWORK_GITHUB_PRIVATE_KEY or ..._PATH)
  pr-comment <repo> --event payload.json [--signature sha256=..  --secret-env VAR]   render the comment for a pull_request webhook payload (no network)
  assess <repo> --base <rev> --head <rev> [--depth 10] [--json] [--cache file] [--no-types] [--timeout-ms N] [--max-files N]   risk score, breaking changes, tests, impact in one report
  deps  <repo> <file> [--rev HEAD] [--reverse] [--depth 3]   files a file depends on, or with --reverse, files that depend on it
`;

process.stdout.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code !== "EPIPE") throw e;
  process.exit(0);
});

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h") {
    process.stdout.write(USAGE);
    return command ? 0 : 2;
  }
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { rev: { type: "string" }, base: { type: "string" }, head: { type: "string" }, json: { type: "boolean" }, reverse: { type: "boolean" }, cache: { type: "string" }, depth: { type: "string" }, paths: { type: "boolean" }, event: { type: "string" }, signature: { type: "string" }, "secret-env": { type: "string" }, port: { type: "string" }, host: { type: "string" }, history: { type: "string" }, "no-types": { type: "boolean" }, "timeout-ms": { type: "string" }, "max-files": { type: "string" }, "fine-fixtures": { type: "boolean" }, "fine-tests": { type: "boolean" } },
  });
  const dir = positionals[0];
  if (!dir && command !== "github-serve") {
    process.stderr.write("missing repository path\n" + USAGE);
    return 2;
  }
  const repo = dir ? new GitRepo(dir) : undefined;
  const cache = values.cache ? await openSqliteCache(values.cache) : undefined;
  const snapshotOptions = cache ? { cache } : {};
  try {
    return await run(command, repo, values, positionals, snapshotOptions);
  } catch (e) {
    if (e instanceof CancelledError) {
      process.stderr.write(`cancelled: ${e.message}\n`);
      return 3;
    }
    throw e;
  } finally {
    cache?.close();
    const degraded = cache?.degraded?.();
    if (degraded) process.stderr.write(`warning: ${degraded}; the run completed without caching
`);
  }
}

async function run(command: string, repo: GitRepo | undefined, values: Record<string, string | boolean | undefined>, positionals: string[], snapshotOptions: { cache?: Awaited<ReturnType<typeof openSqliteCache>> }): Promise<number> {

  if (command === "github-serve") {
    const cfg = webhookConfigFromEnv();
    const w = await startWebhookServer({ ...cfg, log: (l) => process.stderr.write(`${l}\n`) });
    process.stdout.write(`github webhook endpoint listening on port ${w.port}\n`);
    return 0; // the server keeps the process alive
  }
  if (!repo) {
    process.stderr.write("missing repository path\n" + USAGE);
    return 2;
  }

  if (command === "scan") {
    const result = await analyseSnapshot(repo, String(values.rev ?? "HEAD"), snapshotOptions);
    if (values.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      return 0;
    }
    const c = result.completeness;
    const langs: Record<string, number> = {};
    let symbols = 0;
    for (const f of result.files) {
      if (f.facts) {
        langs[f.language] = (langs[f.language] ?? 0) + 1;
        symbols += f.facts.symbols.length;
      }
    }
    const lines = [
      `commit ${result.commit}`,
      `files ${c.totalFiles}, eligible ${c.eligible}: ${c.parsed} parsed, ${c.partial} partial, ${c.failed} failed`,
      `completeness ${(c.ratio * 100).toFixed(1)}% (clean ${(c.cleanRatio * 100).toFixed(1)}%)`,
      `skipped ${Object.entries(c.skipped).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`,
      `parsed by language ${Object.entries(langs).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}, ${symbols} symbols`,
      `took ${result.durationMs} ms${result.cache ? ` (cache: ${result.cache.hits} hits, ${result.cache.misses} parsed)` : ""}`,
    ];
    for (const f of result.files.filter((x) => x.status === "failed" || x.status === "partial")) {
      lines.push(`  ${f.status} ${f.path}: ${f.error ?? f.facts?.diagnostics[0]?.message ?? ""}`);
    }
    process.stdout.write(lines.join("\n") + "\n");
    return 0;
  }

  if (command === "diff") {
    if (!values.base || !values.head) {
      process.stderr.write("diff needs --base and --head\n");
      return 2;
    }
    const result = await analyseDiff(repo, String(values.base), String(values.head));
    if (values.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      return 0;
    }
    const lines = [`${result.base.commit.slice(0, 10)}..${result.head.commit.slice(0, 10)}: ${result.summary.files} files, ${result.summary.symbolChanges} symbol changes, ${result.summary.unanalysed} without symbol analysis`];
    for (const f of result.files) {
      lines.push(`${f.status.padEnd(9)} ${f.oldPath ? `${f.oldPath} -> ` : ""}${f.path} [${f.language}/${f.kind}]${f.symbolAnalysisNote ? ` (${f.symbolAnalysisNote})` : ""}`);
      for (const s of f.symbolChanges) lines.push(`    ${s.change.padEnd(17)} ${s.kind} ${s.qualifiedName}${s.exportedBefore || s.exportedAfter ? " (exported)" : ""}`);
    }
    process.stdout.write(lines.join("\n") + "\n");
    return 0;
  }

  if (command === "graph") {
    const snap = await analyseSnapshot(repo, String(values.rev ?? "HEAD"), snapshotOptions);
    const built = await buildGraph(repo, snap);
    const { graph } = built;
    const cycles = graph.findCycles((e) => e.kind === "IMPORTS" && !e.meta?.typeOnly && !e.meta?.lazy, (n) => n.kind === "file");
    const issues = graph.validate();
    if (values.json) {
      process.stdout.write(JSON.stringify({ commit: snap.commit, completeness: snap.completeness, stats: graph.stats(), build: built.stats, cycles, issues, nodes: [...graph.nodes.values()], edges: graph.edges }, null, 2) + "\n");
      return 0;
    }
    const st = graph.stats();
    const lines = [
      `commit ${snap.commit}`,
      `completeness ${(snap.completeness.ratio * 100).toFixed(1)}%`,
      `nodes ${Object.entries(st.nodes).map(([k, v]) => `${k}=${v}`).join(" ")}`,
      `edges ${Object.entries(st.edges).map(([k, v]) => `${k}=${v}`).join(" ")}`,
      `imports: ${built.stats.imports.total} total, ${built.stats.imports.toFile} to repo files, ${built.stats.imports.external} external, ${built.stats.imports.unresolved} unresolved`,
      `references: ${built.stats.references.resolved} resolved, ${built.stats.references.unresolved} unresolved, ${built.stats.references.shadowedSkipped} skipped as shadowed`,
      `type resolution: ${built.stats.typeResolution.enabled ? `${built.stats.typeResolution.confirmed} confirmed, ${built.stats.typeResolution.inferred} inferred, ${built.stats.typeResolution.untypedReceivers} untyped receiver(s), ${built.stats.typeResolution.durationMs} ms` : `off${built.stats.typeResolution.note ? ` (${built.stats.typeResolution.note})` : ""}`}`,
      `circular imports (runtime, non-lazy): ${cycles.length}`,
      `graph validation issues: ${issues.length}`,
      `graph built in ${built.durationMs} ms`,
    ];
    for (const c of cycles.slice(0, 10)) lines.push(`  cycle: ${c.map((id) => id.replace(/^file:/, "")).join(" <-> ")}`);
    const reasons = Object.entries(st.unresolvedByReason).sort((a, b) => b[1] - a[1]);
    if (reasons.length) lines.push("unresolved by reason:", ...reasons.map(([r, n]) => `  ${n}  ${r}`));
    for (const i of issues.slice(0, 10)) lines.push(`  issue ${i.code}: ${i.message}`);
    process.stdout.write(lines.join("\n") + "\n");
    return 0;
  }

  if (command === "impact") {
    if (!values.base || !values.head) {
      process.stderr.write("impact needs --base and --head\n");
      return 2;
    }
    const depth = values.depth === undefined ? 5 : Number(values.depth);
    if (!Number.isInteger(depth) || depth < 1) {
      process.stderr.write("--depth must be a positive integer\n");
      return 2;
    }
    const r = await analyseImpact(repo, String(values.base), String(values.head), { maxDepth: depth, ...snapshotOptions, ...(values["no-types"] ? { types: "off" as const } : {}), ...(values["timeout-ms"] ? { signal: AbortSignal.timeout(Number(values["timeout-ms"])) } : {}), ...(values["max-files"] ? { maxFiles: Number(values["max-files"]) } : {}) });
    if (values.json) {
      process.stdout.write(JSON.stringify(r, null, 2) + "\n");
      return 0;
    }
    const sm = r.summary;
    const lines = [
      `${r.base.slice(0, 10)}..${r.head.slice(0, 10)}: ${sm.changedFiles} files changed, ${sm.seeds} changed components`,
      `impact (depth ${r.maxDepth}): ${sm.direct} direct, ${sm.indirect} indirect, ${sm.potentiallyBreaking} potentially breaking, in ${sm.affectedFiles} files`,
      "",
      "changed:",
      ...r.seeds.map((x) => `  ${x.change.padEnd(17)} ${x.symbol ?? x.path}${x.symbol ? ` (${x.path})` : ""}${x.potentiallyBreaking ? "  [potentially breaking]" : ""}`),
    ];
    if (r.impacts.length) lines.push("", "affected:");
    for (const i of r.impacts) {
      lines.push(`  ${i.level.padEnd(8)} ${i.symbol ? `${i.symbol} (${i.path})` : i.path}  [${i.classification}, ${i.status}, ${i.confidence}${i.potentiallyBreaking ? ", potentially breaking" : ""}]  because ${i.because}`);
      lines.push(`      why: ${i.statusReason}`);
      for (const st of i.chain) lines.push(`      ${st.kind} ${st.from.replace(/^(file|sym):/, "")} -> ${st.to.replace(/^(file|sym):/, "")} @ ${st.evidence[0] ? `${st.evidence[0].path}:${st.evidence[0].line}` : "?"} (${st.rule})`);
    }
    if (r.excluded.length) lines.push("", "found but not counted as affected:", ...r.excluded.map((x) => `  ${x.symbol ? `${x.symbol} (${x.path})` : x.path}  [${x.classification}, ${x.status}]  ${x.statusReason}`));
    if (r.importChanges.length) lines.push("", "import changes:", ...r.importChanges.map((c) => `  ${c.path}: +${c.added.length} -${c.removed.length}${c.added.length ? " added " + c.added.join(", ") : ""}${c.removed.length ? " removed " + c.removed.join(", ") : ""}`));
    if (r.dependencyChanges.length) lines.push("", "dependency changes:", ...r.dependencyChanges.map((d) => `  ${d.kind} ${d.name} ${d.before ?? ""}${d.before && d.after ? " -> " : ""}${d.after ?? ""} (${d.path})`));
    if (r.insufficient.length) lines.push("", "insufficient information:", ...r.insufficient.map((x) => `  ${x.path ? x.path + ": " : ""}${x.reason}`));
    process.stdout.write(lines.join("\n") + "\n");
    return 0;
  }

  if (command === "tests") {
    const snap = await analyseSnapshot(repo, String(values.rev ?? "HEAD"), snapshotOptions);
    const { graph } = await buildGraph(repo, snap);
    const found = discoverTests(snap);
    const map = mapTests(graph, found);
    if (values.json) {
      process.stdout.write(JSON.stringify({ commit: snap.commit, stats: found.stats, files: found.files, supportFiles: found.supportFiles, mappings: map.mappings, unmapped: map.unmapped }, null, 2) + "\n");
      return 0;
    }
    const st = found.stats;
    const lines = [
      `commit ${snap.commit}`,
      `${st.testFiles} test files, ${st.tests} tests, ${st.suites} suites, ${st.skipped} skipped; ${found.supportFiles.length} support files`,
      `frameworks: ${Object.entries(st.byFramework).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`,
      `test files with no edge into repository code: ${map.unmapped.length}`,
    ];
    for (const m of map.mappings.slice(0, 40)) lines.push(`  ${m.path}: ${m.files.length} files, ${m.symbols.length} symbols${m.unmapped ? "  [unmapped]" : ""}`);
    if (map.mappings.length > 40) lines.push(`  ... ${map.mappings.length - 40} more (use --json)`);
    process.stdout.write(lines.join("\n") + "\n");
    return 0;
  }

  if (command === "select") {
    if (!values.base || !values.head) {
      process.stderr.write("select needs --base and --head\n");
      return 2;
    }
    const depth = values.depth === undefined ? 10 : Number(values.depth);
    if (!Number.isInteger(depth) || depth < 1) {
      process.stderr.write("--depth must be a positive integer\n");
      return 2;
    }
    const r = await selectTests(repo, String(values.base), String(values.head), { maxDepth: depth, ...snapshotOptions, ...(values["no-types"] ? { types: "off" as const } : {}), ...(values["fine-fixtures"] ? { fineFixtures: true } : {}), ...(values["fine-tests"] ? { fineTests: true } : {}), ...(values["timeout-ms"] ? { signal: AbortSignal.timeout(Number(values["timeout-ms"])) } : {}), ...(values["max-files"] ? { maxFiles: Number(values["max-files"]) } : {}) });
    if (values.paths) {
      process.stdout.write(r.selected.map((s) => s.path).join("\n") + (r.selected.length ? "\n" : ""));
      return 0;
    }
    if (values.json) {
      process.stdout.write(JSON.stringify(r, null, 2) + "\n");
      return 0;
    }
    const sm = r.summary;
    const lines = [
      `${r.base.slice(0, 10)}..${r.head.slice(0, 10)}: ${sm.seeds} changed components`,
      `selected ${sm.selectedFiles} of ${sm.testFiles} test files (${sm.selectedTests} of ${sm.totalTests} tests), ${(sm.fileReduction * 100).toFixed(1)}% of files skipped`,
      `recommendation: ${r.recommendation.mode === "full" ? "RUN THE FULL SUITE" : "targeted run is supported by the analysis"}`,
      ...r.recommendation.reasons.map((x) => `  - ${x}`),
      "",
      "selected:",
    ];
    for (const s of r.selected) {
      lines.push(`  ${s.path}  [${s.reason}, ${s.confidence}, depth ${s.depth}${s.allTests ? "" : `, ${s.tests.length} test(s)`}]  ${s.because}`);
      for (const st of s.chain.slice(0, 4)) lines.push(`      ${st.kind} ${st.from.replace(/^(file|sym):/, "")} -> ${st.to.replace(/^(file|sym):/, "")} @ ${st.evidence[0] ? `${st.evidence[0].path}:${st.evidence[0].line}` : "?"}`);
    }
    if (r.uncovered.length) lines.push("", "no test reaches:", ...r.uncovered.map((u) => `  ${u.role}: ${u.detail} (${u.path})`));
    if (r.additionalTesting.length) lines.push("", "recommended:", ...r.additionalTesting.map((x) => `  - ${x}`));
    if (r.notes.length) lines.push("", "notes:", ...r.notes.map((x) => `  - ${x}`));
    process.stdout.write(lines.join("\n") + "\n");
    return 0;
  }

  if (command === "serve") {
    const { port } = await startServer(repo, { port: values.port ? Number(values.port) : 7420, ...(values.host ? { host: String(values.host) } : {}), ...(values.history ? { historyFile: String(values.history) } : {}) });
    process.stdout.write(`PATCHWORK listening on http://${values.host ?? "127.0.0.1"}:${port}\n`);
    return new Promise<number>(() => undefined);
  }

  if (command === "pr-comment") {
    if (!values.event) {
      process.stderr.write("pr-comment needs --event <payload.json>\n");
      return 2;
    }
    const raw = (await import("node:fs")).readFileSync(String(values.event), "utf8");
    if (values["secret-env"]) {
      const secret = process.env[String(values["secret-env"])];
      if (!secret) {
        process.stderr.write(`environment variable ${values["secret-env"]} is not set\n`);
        return 2;
      }
      if (!verifySignature(secret, raw, values.signature ? String(values.signature) : undefined)) {
        process.stderr.write("signature check failed\n");
        return 3;
      }
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      process.stderr.write("event file is not valid JSON\n");
      return 2;
    }
    const parsed = parsePullRequestEvent(payload);
    if (!parsed.ok) {
      process.stderr.write(`rejected payload: ${parsed.reason}\n`);
      return 2;
    }
    const decision = shouldAnalyse(parsed.change);
    if (!decision.analyse) {
      process.stdout.write(`skipped: ${decision.reason}\n`);
      return 0;
    }
    const a = await assess(repo, parsed.change.baseSha, parsed.change.headSha, { ...snapshotOptions });
    process.stdout.write(renderComment(a, parsed.change));
    return 0;
  }

  if (command === "assess") {
    if (!values.base || !values.head) {
      process.stderr.write("assess needs --base and --head\n");
      return 2;
    }
    const depth = values.depth === undefined ? 10 : Number(values.depth);
    if (!Number.isInteger(depth) || depth < 1) {
      process.stderr.write("--depth must be a positive integer\n");
      return 2;
    }
    const a = await assess(repo, String(values.base), String(values.head), { maxDepth: depth, ...snapshotOptions, ...(values["no-types"] ? { types: "off" as const } : {}), ...(values["timeout-ms"] ? { signal: AbortSignal.timeout(Number(values["timeout-ms"])) } : {}), ...(values["max-files"] ? { maxFiles: Number(values["max-files"]) } : {}) });
    if (values.json) {
      process.stdout.write(JSON.stringify(a, null, 2) + "\n");
      return 0;
    }
    const lines = [`${a.base.slice(0, 10)}..${a.head.slice(0, 10)}`, `RISK ${a.risk.level} (${a.risk.score}/100)`, ...a.risk.factors.map((f) => `  ${String(f.points).padStart(2)}/${f.max}  ${f.name}: ${f.detail}`), `  note: ${a.risk.caveat}`, ""];
    lines.push(`breaking changes: ${a.breaking.length}`);
    for (const b of a.breaking) {
      lines.push(`  [${b.severity.toUpperCase()}] ${b.rule} ${b.component.symbol ?? b.component.path}: ${b.modification}`, `      severity: ${b.severityReason}`, `      dependants: ${b.dependants.direct} direct, ${b.dependants.indirect} indirect${b.dependants.files.length ? " (" + b.dependants.files.slice(0, 3).join(", ") + ")" : ""}`);
      for (const e of b.evidence.slice(0, 3)) lines.push(`      evidence: ${e.path}${e.line ? ":" + e.line : ""} ${e.note}`);
      for (const v of b.verification) lines.push(`      verify: ${v}`);
    }
    const s = a.selection;
    lines.push("", `tests: ${s.summary.selectedFiles} of ${s.summary.testFiles} files; recommendation ${s.recommendation.mode}`, ...s.recommendation.reasons.map((r) => `  - ${r}`));
    lines.push(`impact: ${a.impact.summary.direct} direct, ${a.impact.summary.indirect} indirect, ${a.impact.summary.insufficient} insufficient-information item(s)`);
    process.stdout.write(lines.join("\n") + "\n");
    return 0;
  }

  if (command === "deps") {
    const file = positionals[1];
    if (!file) {
      process.stderr.write("deps needs a file path\n");
      return 2;
    }
    const snap = await analyseSnapshot(repo, String(values.rev ?? "HEAD"), snapshotOptions);
    const { graph } = await buildGraph(repo, snap);
    if (!graph.nodes.has(fileId(file))) {
      process.stderr.write(`file not in graph: ${file}\n`);
      return 1;
    }
    const hits = graph.traverse([fileId(file)], {
      direction: values.reverse ? "in" : "out",
      maxDepth: Number(values.depth ?? 3),
      edgeFilter: (e) => e.kind === "IMPORTS",
    });
    const lines = [...hits.values()].sort((a, b) => a.depth - b.depth || a.id.localeCompare(b.id)).map((h) => `${h.depth}  ${h.id.replace(/^file:/, "")}  (${h.via.confidence}, ${h.via.rule}, ${h.via.evidence[0]?.path}:${h.via.evidence[0]?.line})`);
    process.stdout.write((lines.length ? lines.join("\n") : "none") + "\n");
    return 0;
  }

  process.stderr.write(`unknown command: ${command}\n${USAGE}`);
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  },
);
