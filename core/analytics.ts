// Review-run and suggestion events, and the Analytics report.
import { store } from "./store.ts";
import { mergedPrs, repoLabel } from "./git.ts";
import { duration } from "./review-next.ts";
import type { PullRequest } from "./forges.ts";
import { seesAll, visibleRepos } from "./access.ts";
import type { Viewer } from "./access.ts";
import type { Severity } from "./engines.ts";
import type { Usage } from "./models.ts";
import type { ReviewRecord } from "./review.ts";
import type { Cell, ReportSection, Tone } from "./views.ts";

export const SEVERITIES: readonly Severity[] = ["high", "medium", "low", "nit"];
export interface ReviewEvent {
  kind: "review";
  url: string;
  repo: string;
  at: string;
  durationMs: number;
  llm: string | null;
  s1: string | null;
  calls: number;
  input: number;
  output: number;
  cost: number | null;
  findings: Record<Severity, number>;
  gates: { id: string; label: string; pass: boolean }[];
  posted: number;
  accepted: number;
}
export interface OutcomeEvent { kind: "posted" | "dismissed"; url: string; repo: string; at: string; count: number }
export type AnalyticsEvent = ReviewEvent | OutcomeEvent;

export const PRICES: Record<string, [number, number]> = {
  "claude-fable-5-2": [8, 40],
  "claude-fable-5-1": [10, 50],
  "claude-fable-5": [10, 50],
  "claude-opus-5-5": [4, 20],
  "claude-opus-5": [5, 25],
  "claude-opus-4-8": [5, 25],
  "claude-opus-4-7": [5, 25],
  "claude-opus-4-6": [5, 25],
  "claude-sonnet-5-5": [2, 10],
  "claude-sonnet-5": [2, 10],
  "claude-sonnet-4-6": [3, 15],
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-haiku-4-5": [1, 5],
  "gpt-6.2-sol": [2, 10],
  "gpt-6.2-astra": [8, 40],
  "gpt-6-luna": [0.1, 0.5],
  "gpt-5": [1.25, 10],
  "gpt-5-mini": [0.25, 2],
  "gpt-4.1": [2, 8],
};
export const priceOf = (model: string): [number, number] | null => PRICES[model.split("/").pop() || ""] || null;

export interface EngineInfo { provider: string; model: string; local: boolean }
export function estimateCost(llm: EngineInfo | null, s1: EngineInfo | null, u: Usage): number | null {
  const s1Cost = !s1 || s1.local ? 0 : null;
  let llmCost: number | null = 0;
  if (llm && !llm.local && u.calls > 0) {
    const price = priceOf(llm.model);
    llmCost = u.cost !== null ? u.cost : price && u.input + u.output > 0 ? (u.input * price[0] + u.output * price[1]) / 1e6 : null;
  }
  return llmCost === null || s1Cost === null ? null : llmCost + s1Cost;
}

const emptyFindings = (): Record<Severity, number> => ({ high: 0, medium: 0, low: 0, nit: 0 });
export function reviewEvent(r: ReviewRecord, repo: string, durationMs: number, u: Usage, cost: number | null, posted: number): ReviewEvent {
  const findings = emptyFindings();
  for (const f of r.review.findings || []) if (!f.dismissed && SEVERITIES.includes(f.severity)) findings[f.severity]++;
  return {
    kind: "review", url: r.pr.url, repo, at: r.at, durationMs: Math.max(0, Math.round(durationMs)),
    llm: r.engines.llm, s1: r.engines.s1, calls: u.calls, input: u.input, output: u.output, cost,
    findings, gates: (r.gates || []).map((g) => ({ id: g.id, label: g.label, pass: !!g.pass })),
    posted, accepted: r.acceptedFixes?.length || 0,
  };
}
export const recordEvent = (e: AnalyticsEvent): Promise<void> => store.addEvent(e).catch((err: Error) => console.warn(`[analytics] ${err.message}`));
export const recordOutcome = (kind: OutcomeEvent["kind"], url: string, repo: string, count = 1) =>
  recordEvent({ kind, url, repo, at: new Date().toISOString(), count });

export const PERIODS = [7, 30, 90] as const;
export const periodOf = (v: unknown): number => PERIODS.find((p) => String(p) === String(v)) ?? 30;
const DAY = 864e5;
const SEV_TONE: Record<Severity, Tone> = { high: "bad", medium: "warn", low: "info", nit: "muted" };
const SEV_LABEL: Record<Severity, string> = { high: "High", medium: "Medium", low: "Low", nit: "Nit" };
const compact = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n.toLocaleString("en"));
const usd = (n: number) => (n === 0 ? "$0" : n < 0.01 ? "<$0.01" : `$${n.toFixed(2)}`);
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "–");
const secs = (ms: number) => (ms >= 60000 ? `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s` : `${Math.round(ms / 1000)}s`);
const sum = <T>(xs: readonly T[], f: (x: T) => number) => xs.reduce((n, x) => n + f(x), 0);
const dayKey = (t: number) => new Date(t).toISOString().slice(0, 10);
const dayLabel = (t: number) => new Date(t).toLocaleDateString("en", { day: "numeric", month: "short", timeZone: "UTC" });

export interface Totals { reviews: number; prs: number; findings: number; posted: number; accepted: number; dismissed: number; tokens: number; cost: number; unpriced: number; durationMs: number }
export function totals(events: AnalyticsEvent[]): Totals {
  const runs = events.filter((e): e is ReviewEvent => e.kind === "review");
  const outcomes = events.filter((e): e is OutcomeEvent => e.kind !== "review");
  return {
    reviews: runs.length,
    prs: new Set(runs.map((e) => e.url)).size,
    findings: sum(runs, (e) => sum(SEVERITIES, (s) => e.findings?.[s] || 0)),
    posted: sum(runs, (e) => e.posted || 0) + sum(outcomes.filter((e) => e.kind === "posted"), (e) => e.count || 0),
    accepted: sum(runs, (e) => e.accepted || 0),
    dismissed: sum(outcomes.filter((e) => e.kind === "dismissed"), (e) => e.count || 0),
    tokens: sum(runs, (e) => (e.input || 0) + (e.output || 0)),
    cost: sum(runs, (e) => e.cost || 0),
    unpriced: runs.filter((e) => e.cost === null).length,
    durationMs: runs.length ? Math.round(sum(runs, (e) => e.durationMs || 0) / runs.length) : 0,
  };
}

export interface ReviewTimes { merged: number; reviewed: number; firstReviewHours: number | null; mergeHours: number | null }
const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
export function reviewTimes(prs: Pick<PullRequest, "createdAt" | "mergedAt" | "firstReviewAt">[], since = 0): ReviewTimes {
  const hours = (a: string | undefined, b: string | undefined) => { const x = Date.parse(a || ""), y = Date.parse(b || ""); return Number.isFinite(x) && Number.isFinite(y) && y >= x ? (y - x) / 36e5 : NaN; };
  const merged = prs.filter((p) => Date.parse(p.mergedAt || "") >= since);
  const toMerge = merged.map((p) => hours(p.createdAt, p.mergedAt)).filter(Number.isFinite);
  const toReview = merged.map((p) => hours(p.createdAt, p.firstReviewAt)).filter(Number.isFinite);
  return { merged: merged.length, reviewed: toReview.length, firstReviewHours: median(toReview), mergeHours: median(toMerge) };
}
const MERGED_TTL = 10 * 60e3;
const mergedCache = new Map<string, { at: number; prs: Promise<PullRequest[]> }>();
function recentlyMerged(repo: string, now: number): Promise<PullRequest[]> {
  const hit = mergedCache.get(repo);
  if (hit && now - hit.at < MERGED_TTL) return hit.prs;
  const prs = mergedPrs(repo);
  mergedCache.set(repo, { at: now, prs });
  prs.catch(() => mergedCache.delete(repo));
  return prs;
}

export async function analyticsData(org = "", days = 30, g: Viewer = { role: "owner" }, now = Date.now()) {
  days = periodOf(days);
  const admin = seesAll(g);
  const rs = (await visibleRepos(g)).filter((r) => !org || r.startsWith(`${org}/`));
  const inScope = (repo: string) => (admin && !org ? true : rs.includes(repo));
  const since = new Date(now - days * DAY);
  since.setUTCHours(0, 0, 0, 0);
  const events = (await store.events(since.toISOString())).filter((e) => inScope(e.repo));
  const runs = events.filter((e): e is ReviewEvent => e.kind === "review");
  const t = totals(events);

  const repoNames = [...new Set([...rs, ...events.map((e) => e.repo)])].filter(inScope).sort();
  const repoRows: Cell[][] = repoNames.map((repo) => {
    const x = totals(events.filter((e) => e.repo === repo));
    return [
      { text: repoLabel(repo), path: `/repo/${repo}` },
      x.reviews, x.prs, x.findings, x.posted, x.accepted, x.dismissed,
      compact(x.tokens),
      x.unpriced ? { text: `${usd(x.cost)} + ${x.unpriced} unpriced`, tone: "muted" } : usd(x.cost),
      x.reviews ? secs(x.durationMs) : "",
    ];
  });

  const timeRows: Cell[][] = await Promise.all(rs.map(async (repo): Promise<Cell[]> => {
    const name = { text: repoLabel(repo), path: `/repo/${repo}` };
    try {
      const x = reviewTimes(await recentlyMerged(repo, now), since.getTime());
      return [name, x.merged, x.firstReviewHours === null ? "" : { text: duration(x.firstReviewHours), mono: true, info: `Median of ${x.reviewed} with a dated first review` }, x.mergeHours === null ? "" : { text: duration(x.mergeHours), mono: true, info: `Median of ${x.merged}` }];
    } catch (e) {
      return [name, { text: "unavailable", tone: "muted", info: e instanceof Error ? e.message : String(e) }, "", ""];
    }
  }));

  const severityRows: Cell[][] = SEVERITIES.map((s) => {
    const n = sum(runs, (e) => e.findings?.[s] || 0);
    return [{ text: SEV_LABEL[s], tone: SEV_TONE[s] }, n, pct(n, t.findings)];
  });

  const gates = new Map<string, { label: string; checked: number; failed: number }>();
  for (const e of runs) for (const gt of e.gates || []) {
    const row = gates.get(gt.id) || { label: gt.label, checked: 0, failed: 0 };
    row.checked++;
    if (!gt.pass) row.failed++;
    gates.set(gt.id, row);
  }
  const gateRows: Cell[][] = [...gates.values()].sort((a, b) => b.failed - a.failed || a.label.localeCompare(b.label)).map((x) => [
    x.label, x.checked, x.failed ? { text: String(x.failed), tone: "bad" } : { text: "0", tone: "ok" }, pct(x.failed, x.checked),
  ]);

  const step = days > 30 ? 7 : 1;
  const start = since.getTime();
  const buckets = Array.from({ length: Math.ceil((days + 1) / step) }, (_, i) => ({ from: start + i * step * DAY, n: 0 }));
  for (const e of runs) {
    const i = Math.floor((Date.parse(e.at) - start) / (step * DAY));
    if (buckets[i]) buckets[i].n++;
  }
  const byDay = new Set(runs.map((e) => dayKey(Date.parse(e.at))));

  const sections: ReportSection[] = [
    { id: "totals", kind: "stats", items: [
      { label: "Reviews", value: t.reviews, unit: t.reviews === 1 ? "review" : "reviews", hint: `${t.prs} pull ${t.prs === 1 ? "request" : "requests"} · ${byDay.size} active ${byDay.size === 1 ? "day" : "days"}` },
      { label: "Findings", value: t.findings, unit: t.findings === 1 ? "finding" : "findings", hint: t.reviews ? `${(t.findings / t.reviews).toFixed(1)} per review` : "No reviews in this period" },
      { label: "Acceptance rate", value: pct(t.accepted, t.posted), hint: `${t.accepted} applied · ${t.posted} posted · ${t.dismissed} dismissed` },
      { label: "Tokens", value: compact(t.tokens), unit: "tokens", hint: t.reviews ? `${compact(Math.round(t.tokens / t.reviews))} per review` : "No reviews in this period" },
      { label: "Cost", value: usd(t.cost), unit: "estimated", hint: t.unpriced ? `${t.unpriced} ${t.unpriced === 1 ? "review" : "reviews"} with an unpriced hosted model` : "Local models count as $0" },
      { label: "Review time", value: t.reviews ? secs(t.durationMs) : "–", unit: t.reviews ? "average" : "", hint: t.reviews ? `${secs(Math.max(...runs.map((e) => e.durationMs || 0)))} longest` : "No reviews in this period" },
    ] },
    { id: "volume", kind: "bars", title: "Review volume", description: step === 7 ? "Reviews per week" : "Reviews per day", items: buckets.map((b) => ({ label: dayLabel(b.from), value: b.n })) },
    { id: "repos", kind: "table", title: "Repositories", columns: ["Repository", "Reviews", "PRs", "Findings", "Posted", "Applied", "Dismissed", "Tokens", "Cost", "Avg time"], rows: repoRows, empty: admin ? "No repository yet." : "No repository assigned to your account." },
    { id: "times", kind: "table", title: "Review times", columns: ["Repository", "Merged", "To first review", "To merge"], rows: timeRows, empty: admin ? "No repository yet." : "No repository assigned to your account." },
    { id: "severity", kind: "table", title: "Findings by severity", columns: ["Severity", "Findings", "Share"], rows: severityRows },
    { id: "gates", kind: "table", title: "Gate failures", columns: ["Gate", "Checked", "Failed", "Failure rate"], rows: gateRows, empty: "No gates checked in this period." },
  ];
  return { period: { value: days, options: PERIODS.map((p) => ({ value: p, label: `Last ${p} days` })) }, sections };
}
