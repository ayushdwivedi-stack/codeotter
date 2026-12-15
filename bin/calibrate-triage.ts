#!/usr/bin/env node
// Measures fast triage on past pull requests with known outcomes: scores each one with the product's own scoreTriage()
// (core/engines.ts) and prints precision and recall at every stop threshold as Markdown. Method: docs/ci-triage.mdx.
//
//   TRIAGE_S1_PROVIDER=jev TYPESAFE_API_KEY=... node bin/calibrate-triage.ts set.jsonl
//
// The System One model comes from the environment only, never from an installation: the script runs in a throwaway
// CODEOTTER_HOME and posts nothing. A pull request the model cannot score is listed as not scored; nothing stands in for it.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { PullRequest } from "../core/context.ts";
import type { S1Answers, S1Config } from "../core/models.ts";

export const LABELS = ["reverted", "incident", "clean"] as const;
export type Label = (typeof LABELS)[number];
// One line of the set: a pull request (`repo` + `pr`) or a diff file (`diff`, relative to the set, with `title` and `body`).
// `note`, `mergedAt` and other fields are for the person reviewing the labels.
export interface SetRow { repo: string; pr?: number; diff?: string; title?: string; body?: string; label: Label; note?: string; mergedAt?: string }
export interface Scored { id: string; label: Label; risk: number; blast: number }
export interface ThresholdRow { threshold: number; stopped: number; precision: number | null; precisionLow: number; recall: number; f1: number; stopRate: number; cleanStopped: number }
export const RULES = ["recall", "f1"] as const;
export interface Rule { rule: (typeof RULES)[number]; minPrecision: number }
export const DEFAULT_RULE: Rule = { rule: "recall", minPrecision: 0.6 };

const isBad = (s: { label: Label }) => s.label !== "clean";
export const rowId = (r: SetRow): string => (r.pr ? `${r.repo}#${r.pr}` : String(r.diff));

export function parseSet(text: string, repoOk: (repo: string) => boolean): SetRow[] {
  const rows: SetRow[] = [];
  const seen = new Set<string>();
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const bad = (why: string) => new Error(`Line ${i + 1}: ${why}`);
    let v: unknown;
    try { v = JSON.parse(line); } catch { throw bad("not JSON"); }
    if (!v || typeof v !== "object") throw bad("not an object");
    const r = v as Partial<Record<keyof SetRow, unknown>>;
    const label = LABELS.find((l) => l === r.label);
    if (!label) throw bad(`label must be ${LABELS.join(", ")}`);
    const hasPr = r.pr !== undefined;
    if (hasPr === (r.diff !== undefined)) throw bad("give either pr or diff");
    if (hasPr && (!Number.isInteger(r.pr) || Number(r.pr) < 1 || typeof r.repo !== "string" || !repoOk(r.repo))) throw bad("repo must be owner/name and pr a number");
    if (!hasPr && (typeof r.diff !== "string" || !r.diff)) throw bad("diff must be a file path");
    const text = (x: unknown) => (typeof x === "string" ? x : undefined);
    const row: SetRow = { repo: text(r.repo) || "", label, ...(hasPr ? { pr: Number(r.pr) } : { diff: String(r.diff) }), title: text(r.title), body: text(r.body), note: text(r.note), mergedAt: text(r.mergedAt) };
    if (seen.has(rowId(row))) throw bad(`${rowId(row)} is already in the set`);
    seen.add(rowId(row));
    rows.push(row);
  }
  return rows;
}

// Lower end of the 95% Wilson interval of k successes in n: what the measured share still guarantees on a small set.
export function wilsonLow(k: number, n: number, z = 1.96): number {
  if (!n) return 0;
  const p = k / n;
  return Math.max(0, (p + (z * z) / (2 * n) - z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n));
}
// Triage stops at or above the threshold, so a positive is risk >= threshold; reverted and incident are the bad ones.
export function thresholdRows(scored: Scored[], thresholds: number[]): ThresholdRow[] {
  const bad = scored.filter(isBad).length;
  const clean = scored.length - bad;
  if (!bad || !clean) throw new Error("The set needs at least one scored bad (reverted or incident) and one scored clean pull request");
  return thresholds.map((threshold) => {
    const hit = scored.filter((s) => s.risk >= threshold);
    const tp = hit.filter(isBad).length;
    return {
      threshold, stopped: hit.length,
      precision: hit.length ? tp / hit.length : null, precisionLow: wilsonLow(tp, hit.length),
      recall: tp / bad, f1: (2 * tp) / (hit.length + bad),
      stopRate: hit.length / scored.length, cleanStopped: (hit.length - tp) / clean,
    };
  });
}
// The chance that a bad pull request scores above a clean one (ROC AUC, ties count half): 0.5 is no separation.
export function auc(scored: Scored[]): number {
  const bad = scored.filter(isBad);
  const clean = scored.filter((s) => !isBad(s));
  let wins = 0;
  for (const b of bad) for (const c of clean) wins += b.risk > c.risk ? 1 : b.risk === c.risk ? 0.5 : 0;
  return wins / (bad.length * clean.length);
}
// A threshold qualifies when its precision reaches the floor and, at 95% confidence, beats the share of bad pull requests
// in the set (what stopping at random would give). Among those: the highest recall (or F1), then precision, then the
// higher threshold. Null: the set supports no threshold.
export function recommend(rows: ThresholdRow[], badShare: number, { rule, minPrecision }: Rule): ThresholdRow | null {
  const ok = rows.filter((r) => r.precision !== null && r.precision >= minPrecision && r.precisionLow > badShare);
  return ok.sort((a, b) => b[rule] - a[rule] || (b.precision ?? 0) - (a.precision ?? 0) || b.threshold - a.threshold)[0] || null;
}

const pct = (n: number | null) => (n === null ? "n/a" : `${Math.round(n * 100)}%`);
export function report(scored: Scored[], rows: ThresholdRow[], settable: number[], rule: Rule, about: { model: string; current: number; failed: string[] }): string {
  const count = (l: Label) => scored.filter((s) => s.label === l).length;
  const badShare = scored.filter(isBad).length / scored.length;
  const best = recommend(rows.filter((r) => settable.includes(r.threshold)), badShare, rule);
  return [
    `**Model:** ${about.model}`,
    "",
    `**Set:** ${scored.length} pull requests scored (${LABELS.map((l) => `${count(l)} ${l}`).join(", ")})${about.failed.length ? `, ${about.failed.length} not scored` : ""}`,
    "",
    "| Stop at risk | Stopped | Precision | Recall | F1 | Stop rate | Clean PRs stopped |",
    "| ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows.map((r) => `| ${r.threshold} | ${r.stopped} | ${pct(r.precision)} | ${pct(r.recall)} | ${r.f1.toFixed(2)} | ${pct(r.stopRate)} | ${pct(r.cleanStopped)} |`),
    "",
    `Stopping at random would give ${pct(badShare)} precision. ROC AUC ${auc(scored).toFixed(2)} (0.50 is no separation).`,
    "",
    `**Rule:** highest ${rule.rule === "f1" ? "F1" : "recall"} among thresholds with at least ${pct(rule.minPrecision)} precision whose 95% lower bound beats random.`,
    "",
    best ? `**Recommended threshold: ${best.threshold}** (current default ${about.current})` : `**Recommended threshold: none.** No threshold passes the rule; keep the current default (${about.current}).`,
    ...(about.failed.length ? ["", "Not scored:", "", ...about.failed.map((f) => `- ${f}`)] : []),
  ].join("\n");
}

// core/ reads its home when it is first imported, so this runs before any import of it. The closed port keeps
// core/store.ts off a local PocketBase, which may be a live installation's.
export function throwawayHome(): string {
  const home = mkdtempSync(join(tmpdir(), "codeotter-calibrate-"));
  Object.assign(process.env, { CODEOTTER_HOME: home, PB_URL: "http://127.0.0.1:9", CODEOTTER_UPDATE_CHECK: "0" });
  return home;
}

export interface Change { pr: PullRequest; diff: string }
// `<cache>/changes` holds each pull request as read from its git server, `<cache>/answers.jsonl` the raw model answers keyed
// by everything that was sent, so a re-run pays only for what changed.
export async function scoreSet(rows: SetRow[], c: S1Config, cache: string, load: (r: SetRow) => Promise<Change>, log: (line: string) => void = () => {}): Promise<{ scored: Scored[]; failed: string[] }> {
  const { scoreTriage } = await import("../core/engines.ts");
  const { askSystemOne } = await import("../core/models.ts");
  mkdirSync(join(cache, "changes"), { recursive: true });
  const file = join(cache, "answers.jsonl");
  const answers = new Map<string, S1Answers>();
  for (const line of existsSync(file) ? readFileSync(file, "utf8").split("\n") : []) {
    // a run stopped mid-write leaves half a line: that pull request is asked again
    try { const e = JSON.parse(line) as { key: string; answers: S1Answers }; answers.set(e.key, e.answers); } catch {}
  }
  const scored: Scored[] = [];
  const failed: string[] = [];
  let inARow = 0;
  for (const [i, r] of rows.entries()) {
    const id = rowId(r);
    try {
      const saved = join(cache, "changes", `${createHash("sha256").update(id).digest("hex").slice(0, 16)}.json`);
      let change: Change;
      if (r.pr && existsSync(saved)) change = JSON.parse(readFileSync(saved, "utf8")) as Change;
      else {
        change = await load(r);
        if (r.pr) writeFileSync(saved, JSON.stringify(change));
      }
      let fresh: { key: string; answers: S1Answers } | null = null;
      const s = await scoreTriage(change.pr, change.diff, c, async (state, questions, cfg) => {
        const key = createHash("sha256").update(JSON.stringify([cfg.provider, cfg.baseUrl, cfg.model, state, questions])).digest("hex");
        const hit = answers.get(key);
        if (hit) return hit;
        fresh = { key, answers: await askSystemOne(state, questions, cfg) };
        return fresh.answers;
      });
      if (fresh) appendFileSync(file, `${JSON.stringify({ id, ...(fresh as { key: string; answers: S1Answers }) })}\n`);
      scored.push({ id, label: r.label, ...s });
      inARow = 0;
      log(`${i + 1}/${rows.length} ${id} ${r.label}: risk ${s.risk}, blast ${s.blast}${fresh ? "" : " (cached)"}`);
    } catch (e) {
      failed.push(`${id} (${r.label}): ${(e as Error).message}`);
      log(`${i + 1}/${rows.length} ${failed.at(-1)}`);
      if (++inARow === 5) throw new Error(`Stopped after 5 failures in a row; scored pull requests are cached, run again to continue. Last: ${(e as Error).message}`);
    }
  }
  return { scored, failed };
}

async function loadChange(r: SetRow, setDir: string): Promise<Change> {
  const { prUrlFor, readPr } = await import("../core/git.ts");
  if (r.pr) {
    const url = prUrlFor(r.repo, r.pr);
    return { pr: JSON.parse(await readPr(url, [url])) as PullRequest, diff: await readPr(url, [url], true) };
  }
  const { parseDiff } = await import("../core/diff.ts");
  const diff = readFileSync(resolve(setDir, String(r.diff)), "utf8");
  const files = parseDiff(diff).filter((f) => f.file).map((f) => {
    const lines = f.parts.flatMap((p) => (typeof p === "object" ? p.lines : []));
    return { path: f.file, additions: lines.filter((l) => l[0] === "+").length, deletions: lines.filter((l) => l[0] === "-").length };
  });
  const sum = (k: "additions" | "deletions") => files.reduce((n, f) => n + f[k], 0);
  return { pr: { url: "", number: 0, title: r.title || "", body: r.body || "", author: { login: "" }, baseRefName: "", headRefName: "", changedFiles: files.length, additions: sum("additions"), deletions: sum("deletions"), files }, diff };
}

const HELP = `node bin/calibrate-triage.ts <set.jsonl> [options]

  --cache <dir>            scores and pull requests kept between runs (default: <set>.cache)
  --rule recall|f1         what the recommended threshold maximises (default: ${DEFAULT_RULE.rule})
  --min-precision <0..1>   precision floor of the rule (default: ${DEFAULT_RULE.minPrecision})
  --step <n>               threshold step of the table (default: the setting's); only values the setting takes are recommended
  --download               download the local model first if it is missing (into PR_SCORER_DATA, else for this run only)

Environment: TRIAGE_S1_PROVIDER (an S1_PROVIDERS id in core/providers.ts, or a local model id from core/models.json),
TRIAGE_S1_MODEL, TRIAGE_S1_API_KEY (or the provider's own key variable), TRIAGE_S1_BASE_URL, TRIAGE_S1_CONTEXT_CHARS.
TRIAGE_S1_MAX_QUESTIONS=1 asks a local model one question per request, for a GPU too small to batch both.`;

async function main(): Promise<void> {
  const { values: o, positionals } = parseArgs({ allowPositionals: true, options: { cache: { type: "string" }, rule: { type: "string" }, "min-precision": { type: "string" }, step: { type: "string" }, download: { type: "boolean" }, help: { type: "boolean" } } });
  const set = positionals[0];
  if (o.help || !set) { console.log(HELP); process.exitCode = o.help ? 0 : 1; return; }
  const rule: Rule = { rule: RULES.find((r) => r === (o.rule ?? DEFAULT_RULE.rule)) ?? fail(`--rule must be ${RULES.join(" or ")}`), minPrecision: Number(o["min-precision"] ?? DEFAULT_RULE.minPrecision) };
  if (!(rule.minPrecision >= 0 && rule.minPrecision <= 1)) fail("--min-precision must be between 0 and 1");
  const env = process.env;
  const provider = env.TRIAGE_S1_PROVIDER || fail("Set TRIAGE_S1_PROVIDER (see --help)");
  const home = throwawayHome();
  let stop = () => {};
  try {
    const { REPO_RE } = await import("../core/config.ts");
    const { modelReady, RUNTIMES, S1_PROVIDERS } = await import("../core/providers.ts");
    const { s1ConfigFrom } = await import("../core/models.ts");
    const { downloadModel, downloads, sidecars, stopSidecar } = await import("../core/local-models.ts");
    const { TRIAGE_STOP } = await import("../core/review.ts");
    const step = Number(o.step ?? TRIAGE_STOP.step);
    if (!(step >= 1 && step <= 100)) fail("--step must be between 1 and 100");
    const range = (from: number, to: number, by: number) => Array.from({ length: Math.floor((to - from) / by) + 1 }, (_, i) => from + i * by);
    const settable = range(TRIAGE_STOP.min, TRIAGE_STOP.max, TRIAGE_STOP.step);
    const thresholds = step === TRIAGE_STOP.step ? settable : [...new Set([...range(step, 100, step), ...settable])].sort((a, b) => a - b);
    const rows = parseSet(readFileSync(set, "utf8"), (r) => REPO_RE.test(r));

    const saved = { provider, model: env.TRIAGE_S1_MODEL, apiKey: env.TRIAGE_S1_API_KEY, baseUrl: env.TRIAGE_S1_BASE_URL, contextChars: Number(env.TRIAGE_S1_CONTEXT_CHARS) || undefined };
    if (!S1_PROVIDERS[provider]) fail(`Unknown TRIAGE_S1_PROVIDER ${provider}: use ${Object.keys(S1_PROVIDERS).join(", ")}`);
    const config = (): S1Config => {
      const x = s1ConfigFrom(saved);
      const max = Number(env.TRIAGE_S1_MAX_QUESTIONS);
      return x.local && max >= 1 ? { ...x, local: { ...x.local, maxQuestions: Math.floor(max) } } : x;
    };
    let c = config();
    if (c.local) {
      // a CodeOtter running on this machine serves its own model on the same port and would answer in our place
      if (await fetch(`http://127.0.0.1:${sidecars.s1.port}/health`, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false)) fail(`Port ${sidecars.s1.port} is in use: stop the running CodeOtter (or its local model) first`);
      stop = () => stopSidecar("s1");
      if (!modelReady(c.local) && o.download) {
        console.error(`Downloading ${c.local.label} (${c.local.sizeMB} MB)`);
        await downloadModel(c.local);
        const error = downloads.get(c.local.id)?.error;
        if (error) fail(`Download failed: ${error}`);
        c = config();
      }
    }
    if (!c.enabled) fail(c.local ? `${c.local.label} is not downloaded: add --download, or point PR_SCORER_DATA at a folder that has it` : `No key or URL for ${provider}: set TRIAGE_S1_API_KEY${S1_PROVIDERS[provider].keyEnv ? ` or ${S1_PROVIDERS[provider].keyEnv}` : " and TRIAGE_S1_BASE_URL"}`);

    const { scored, failed } = await scoreSet(rows, c, resolve(o.cache || `${set}.cache`), (r) => loadChange(r, dirname(set)), (line) => console.error(line));
    const runtime = c.local && RUNTIMES[c.local.runtime];
    const model = c.local && runtime ? `${c.local.label} (\`${c.local.repo}\`, \`${c.local.file}\`, ${c.local.runtime} ${runtime.version} on ${sidecars.s1.device || "cached answers"}), ${c.local.contextChars} characters of each change` : `${S1_PROVIDERS[provider].label} (\`${c.model}\`), ${c.contextChars || 12000} characters of each change`;
    console.log(report(scored, thresholdRows(scored, thresholds), settable, rule, { model, current: TRIAGE_STOP.default, failed }));
  } finally {
    stop();
    // Windows keeps a just-killed runtime's files locked for a moment
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}
function fail(message: string): never { throw new Error(message); }

if (resolve(process.argv[1] || "") === import.meta.filename) main().catch((e: Error) => { console.error(e.message); process.exitCode = 1; });
