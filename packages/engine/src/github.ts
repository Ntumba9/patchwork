import { createHmac, timingSafeEqual } from "node:crypto";
import type { Assessment } from "./assess.js";

/** Hidden marker so a bot can find and update its own comment instead of posting a new one. */
export const COMMENT_MARKER = "<!-- patchwork:report -->";

const ANALYSED_ACTIONS = new Set(["opened", "synchronize", "reopened", "ready_for_review"]);

export interface PullRequestChange {
  repo: string;
  number: number;
  title: string;
  action: string;
  baseSha: string;
  headSha: string;
  baseRef: string;
  headRef: string;
  /** True when the head branch lives in another repository. Analysis still works on the merge-base diff, but the head must be fetched from `headCloneUrl`. */
  fromFork: boolean;
  headCloneUrl: string | null;
  draft: boolean;
}

export type ParseOutcome = { ok: true; change: PullRequestChange } | { ok: false; reason: string };

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
const SHA = /^[0-9a-f]{40}$/;

/** Validate a `pull_request` webhook payload. Anything missing is reported, never defaulted. */
export function parsePullRequestEvent(payload: unknown): ParseOutcome {
  if (typeof payload !== "object" || payload === null) return { ok: false, reason: "payload is not an object" };
  const p = payload as Record<string, any>;
  const pr = p.pull_request;
  if (!pr || typeof pr !== "object") return { ok: false, reason: "no pull_request field (not a pull_request event)" };
  const action = str(p.action);
  if (!action) return { ok: false, reason: "missing action" };
  const baseSha = str(pr.base?.sha);
  const headSha = str(pr.head?.sha);
  if (!baseSha || !SHA.test(baseSha)) return { ok: false, reason: "missing or malformed base sha" };
  if (!headSha || !SHA.test(headSha)) return { ok: false, reason: "missing or malformed head sha" };
  const repo = str(p.repository?.full_name) ?? str(pr.base?.repo?.full_name);
  if (!repo) return { ok: false, reason: "missing repository name" };
  if (typeof p.number !== "number") return { ok: false, reason: "missing pull request number" };
  const headRepo = str(pr.head?.repo?.full_name);
  return {
    ok: true,
    change: {
      repo,
      number: p.number,
      title: str(pr.title) ?? "",
      action,
      baseSha,
      headSha,
      baseRef: str(pr.base?.ref) ?? "",
      headRef: str(pr.head?.ref) ?? "",
      // A deleted fork has no head repo; treat it as a fork so the caller does not assume the head is local.
      fromFork: headRepo === undefined || headRepo !== repo,
      headCloneUrl: str(pr.head?.repo?.clone_url) ?? null,
      draft: pr.draft === true,
    },
  };
}

/** Whether this event should trigger an analysis, with the reason when it should not. */
export function shouldAnalyse(change: PullRequestChange): { analyse: boolean; reason: string } {
  if (!ANALYSED_ACTIONS.has(change.action)) return { analyse: false, reason: `action "${change.action}" does not change the diff` };
  if (change.draft && change.action !== "ready_for_review") return { analyse: false, reason: "draft pull request" };
  return { analyse: true, reason: "diff may have changed" };
}

/** Check GitHub's `X-Hub-Signature-256` header against the raw request body. Constant-time compare. */
export function verifySignature(secret: string, rawBody: string | Buffer, header: string | undefined): boolean {
  if (!header || !header.startsWith("sha256=")) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(rawBody).digest("hex"), "utf8");
  const given = Buffer.from(header.slice("sha256=".length), "utf8");
  return expected.length === given.length && timingSafeEqual(expected, given);
}

const MAX_ROWS = 10;

/** Markdown comment for a pull request. Every number comes from the assessment; the risk caveat is always printed. */
export function renderComment(a: Assessment, change?: Pick<PullRequestChange, "baseSha" | "headSha">): string {
  const short = (s: string) => s.slice(0, 7);
  const sel = a.selection;
  const lines: string[] = [COMMENT_MARKER, "## PATCHWORK change assessment", ""];
  lines.push(`Risk: **${a.risk.level.toUpperCase()}** (${a.risk.score}/100). Range ${short(change?.baseSha ?? a.base)}..${short(change?.headSha ?? a.head)}.`, "");
  lines.push("| Factor | Points | Why |", "| --- | --- | --- |");
  for (const f of a.risk.factors) lines.push(`| ${f.name} | ${f.points}/${f.max} | ${f.detail.replace(/\|/g, "\\|")} |`);
  lines.push("", `_${a.risk.caveat}_`, "");
  lines.push(`### Breaking changes (${a.breaking.length})`, "");
  if (a.breaking.length === 0) lines.push("None detected by the implemented rules.", "");
  else {
    for (const b of a.breaking.slice(0, MAX_ROWS)) {
      const where = b.component.symbol ? `${b.component.path}#${b.component.symbol}` : b.component.path;
      lines.push(`- **${b.severity}** \`${b.rule}\` in \`${where}\`: ${b.modification} (${b.dependants.direct} direct, ${b.dependants.indirect} indirect dependants)`);
    }
    if (a.breaking.length > MAX_ROWS) lines.push(`- ...and ${a.breaking.length - MAX_ROWS} more. Run \`patchwork assess\` for the full list.`);
    lines.push("");
  }
  lines.push("### Tests", "");
  lines.push(`Selected ${sel.summary.selectedFiles} of ${sel.summary.testFiles} test files. Recommendation: ${sel.recommendation.mode === "full" ? "run the full suite" : "run the selected tests"}.`);
  for (const r of sel.recommendation.reasons) lines.push(`- ${r}`);
  for (const t of sel.selected.slice(0, MAX_ROWS)) lines.push(`- \`${t.path}\``);
  if (sel.selected.length > MAX_ROWS) lines.push(`- ...and ${sel.selected.length - MAX_ROWS} more.`);
  if (sel.uncovered.length) lines.push("", `${sel.uncovered.length} changed or affected components are reached by no test.`);
  if (sel.unmappedTestFiles.length) lines.push("", `${sel.unmappedTestFiles.length} test files could not be mapped to code and are not selected by analysis.`);
  lines.push("", `Analysis took ${a.durationMs} ms.`);
  return lines.join("\n") + "\n";
}

/** Key for one analysis: the same range on the same pull request is never analysed twice. */
export function analysisKey(c: Pick<PullRequestChange, "repo" | "number" | "baseSha" | "headSha">): string {
  return `${c.repo}#${c.number}@${c.baseSha}..${c.headSha}`;
}

/**
 * Remembers webhook deliveries and analysis keys. GitHub retries deliveries and sends `synchronize` more than
 * once for the same head, so both the delivery id and the range are checked. In memory only: a server restart
 * forgets, which can cause one repeat analysis but never a missed one. The server phase persists it in Postgres.
 */
export class DeliveryLedger {
  private readonly deliveries = new Set<string>();
  private readonly keys = new Set<string>();
  constructor(private readonly limit = 10_000) {}
  /**
   * Forget a delivery whose analysis failed, so GitHub's redelivery or the next push is analysed instead of being
   * dropped as a duplicate of work that never completed.
   */
  release(deliveryId: string | undefined, change: PullRequestChange): void {
    if (deliveryId) this.deliveries.delete(deliveryId);
    this.keys.delete(analysisKey(change));
  }
  /** Returns "new" and records it, or the reason it is a repeat. */
  admit(deliveryId: string | undefined, change: PullRequestChange): "new" | "duplicate_delivery" | "duplicate_range" {
    if (deliveryId && this.deliveries.has(deliveryId)) return "duplicate_delivery";
    const key = analysisKey(change);
    if (this.keys.has(key)) return "duplicate_range";
    if (deliveryId) this.deliveries.add(deliveryId);
    this.keys.add(key);
    for (const set of [this.deliveries, this.keys]) while (set.size > this.limit) set.delete(set.values().next().value as string);
    return "new";
  }
}
