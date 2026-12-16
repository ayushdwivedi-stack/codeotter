// Running a review: triage, startOrPollReview, posting inline suggestions and comments, score().
import { APP_URL, attribution, REPO_RE } from "./config.ts";
import { PROVIDERS } from "./providers.ts";
import { store } from "./store.ts";
import { createPrComment, forgeOf, ghAsApp, ghAsync, isForgeRepo, parsePrUrl, prFetchSource, prUrlFor, readPr, repos, validPrUrl } from "./git.ts";
import { CHECKS_CONTEXT, checksFailed, checksFinished, checksStarted, keptOverrides, postCommitStatus, SHA_RE } from "./merge-checks.ts";
import type { CheckOverride, StatusState } from "./merge-checks.ts";
import { llmConfig, metered, newUsage, s1Config } from "./models.ts";
import { estimateCost, recordEvent, reviewEvent } from "./analytics.ts";
import { acceptedSuggestions, blastRadius, dynamicContextFiles, extendDiffContext, extractChangedSymbols, parseDiff, sliceOutsideDiffImpact } from "./diff.ts";
import { relatedImpact, usableRelated } from "./related.ts";
import { addRepoAccepted, extractHeadSha, fetchGitHistory, fetchLinkedIssues, getRepoAccepted, getRepoLearnings, effectiveRules, headFileTexts, headRulesRef, prGuide, postable, REVIEW_DEFAULTS, reviewConfig, shaMatch } from "./context.ts";
import { confirmFixedFindings, deriveSuggestionFromDetail, judge, S1_SCORES, scoreTriage, scoreWithSystemOne, verifyFindingsWithSystemOne } from "./engines.ts";
import { agentLog, readsFiles } from "./agent.ts";
import type { AgentEntry, AgentLog } from "./agent.ts";
import { fetchRepoFiles } from "./repo-files.ts";
import type { RepoFiles } from "./repo-files.ts";
import { formatReviewComment, formatScoresComment } from "./comments.ts";
import { findingPrompt, hunkAt, promptDetails } from "./fix.ts";
import { repoOf } from "./views.ts";
import { filterDiff } from "./repo-rules.ts";
import { analysisFailed, ANALYZER_IDS, changedLines, redactDeep, runAnalyzers } from "./analyzers.ts";
import type { Analysis, AnalyzerRun } from "./analyzers.ts";
import { runSandbox, sandboxConfig, sandboxPending } from "./sandbox.ts";
import type { SandboxRun } from "./sandbox.ts";
import { audit, AUTO, currentActor, orgOfRepo } from "./audit.ts";
import type { BlastRadius, DiffContextStats, OutsideImpact } from "./diff.ts";
import type { GitHistory, LinkedIssue, PullRequest, RulesFromHead } from "./context.ts";
import type { Finding, Gate, IncrementalCommit, IncrementalContext, Judgement, ScoreKey, Scores, Verdict, WalkthroughItem } from "./engines.ts";
import type { TriageResult as StoredTriage } from "./store.ts";

// A review as score() produces it and the store keeps it per PR URL; while it runs, the same shape with `pending`.
export type Blast = BlastRadius & { source?: "s1" | "llm" };
export interface ReviewBody {
  summary: string;
  verdict: Verdict;
  scores: Scores;
  findings: Finding[];
  walkthrough: WalkthroughItem[];
}
export interface IncrementalInfo { prevSha: string; headSha: string; newCommits: IncrementalCommit[]; resolvedFindings: Finding[]; }
export interface ReviewPending { scores: boolean; readyScores: Partial<Record<ScoreKey, number>>; gates: boolean; narrative: boolean; }
export interface ReviewRecord {
  pr: PullRequest;
  headSha?: string;
  incremental?: IncrementalInfo;
  acceptedFixes?: string[];
  blast: Blast;
  outsideDiffImpact?: OutsideImpact;
  dynamicContext?: DiffContextStats;
  review: ReviewBody;
  gates: Gate[];
  engines: { llm: string | null; s1: string | null };
  model: string;
  guide: string | null;
  rulesFromHead?: RulesFromHead | null; // set when a same-repository head's rule files differ from the base's (context.ts)
  learnings: string[];
  linkedIssues: LinkedIssue[];
  gitHistory: GitHistory;
  at: string;
  pending?: ReviewPending;
  commentError?: string;
  commentsPosted?: string[];
  analyzers?: AnalyzerRun[];
  overrides?: CheckOverride[]; // /override on failing custom checks, for the head commit they were given on (merge-checks.ts)
  sandbox?: SandboxRun;
  transcript?: AgentEntry[]; // what the review agent wrote and did (agent.ts); streamed by /api/review-stream while it runs
}
// Lists of reviews carry no transcripts: they are the bulk of a record and only the review page shows one.
export const withoutTranscript = <R extends { transcript?: AgentEntry[] }>({ transcript: _t, ...r }: R): Omit<R, "transcript"> => r;
export interface ActiveReview { state: ReviewRecord; log: AgentLog; error: string | null; promise: Promise<ReviewRecord> | null; done: boolean; }
export interface TriageConfig { auto: boolean; stopAt: number; }
interface TriageBase { url: string; repo: string; number: number; title: string; headSha: string; at: string; }
export interface TriageResult extends TriageBase { risk: number; blast: number; verdict: "attention" | "ok"; stopAt: number; model: string; seconds: number; }
export type TriageEntry = TriageResult | (TriageBase & { error: string });
// What posting inline suggestions needs: a pull request and its findings (stored or freshly normalised).
export interface InlineTarget { pr: Pick<PullRequest, "url" | "number"> & Partial<PullRequest>; review?: { findings?: Finding[] }; headSha?: string; gitHistory?: Pick<GitHistory, "prCommits">; guide?: string | null; }
// syncPrComments gets a full review, or only { pr } when it posts triage or tool comments.
export type CommentTarget = InlineTarget & Partial<Omit<ReviewRecord, "review" | "pr">> & { review?: Partial<ReviewBody> };
export interface InlineComment { path: string; line: number; startLine?: number; side: "RIGHT"; body: string; finding: Finding; }
export interface InlineResult { posted: number; mode: "none" | "inline_review" | "pr_comment_fallback" | "mixed"; comments: { path: string; line: number }[]; }

// Fast triage: System One answers two questions about the whole change (correctness risk, blast radius) and the result is
// published at once as a commit status (codeotter/triage) and an updatable PR comment, so a pipeline can stop or continue
// within minutes. The deep review (language model / CodeReviewer) stays on demand. Fails loudly: status "error".
const TRIAGE_CONTEXT = "codeotter/triage";
// The "Fail triage at risk" setting: its range and its default. bin/calibrate-triage.ts measures the same values.
export const TRIAGE_STOP = { min: 25, max: 100, step: 25, default: 75 };
export const triageConfig = async (): Promise<TriageConfig> => ({ auto: false, stopAt: TRIAGE_STOP.default, ...((await store.getSetting("triage")) || {}) });
const triageRuns = new Map<string, Promise<TriageResult>>();
const postTriageStatus = (repo: string, sha: string, state: StatusState, description: string, url: string): Promise<unknown> => postCommitStatus(repo, sha, TRIAGE_CONTEXT, state, description, url);
export function formatTriageComment(t: TriageResult): string {
  const level = S1_SCORES.correctness_risk[Math.min(4, Math.round(t.risk / 25))];
  return [
    "<!-- codeotter:triage -->",
    "### 🦦 CodeOtter triage",
    "",
    `**${t.verdict === "attention" ? "⚠️ Needs attention" : "✅ OK to continue"}**: correctness risk **${t.risk}/100** (${level}), blast radius ${t.blast}/100. Stops at risk ${t.stopAt}.`,
    "",
    `System One \`${t.model}\` · ${t.seconds}s · commit \`${t.headSha.slice(0, 7)}\` · [Full review](${APP_URL}/review?pr=${encodeURIComponent(t.url)})${attribution()}`,
  ].join("\n");
}
async function saveTriage<T extends TriageEntry>(entry: T): Promise<T> {
  const all: Record<string, StoredTriage> = (await store.getSetting("triageResults")) || {};
  all[entry.url] = entry;
  const keep = Object.values(all).sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 500);
  await store.setSetting("triageResults", Object.fromEntries(keep.map((x) => [x.url, x])));
  return entry;
}
export async function triagePr(ref: string, repoHint = ""): Promise<TriageResult> {
  const { urlGuess, spec } = await resolvePr(ref, repoHint);
  const running = triageRuns.get(urlGuess);
  if (running) return running;
  const run = (async () => {
    const started = Date.now();
    const pr = JSON.parse(await readPr(urlGuess, spec)) as PullRequest;
    const repo = repoOf(pr);
    const sha = SHA_RE.test(pr.headRefOid || "") ? pr.headRefOid || "" : "";
    const base = { url: pr.url, repo, number: pr.number, title: pr.title, headSha: sha };
    try {
      const [cfg, s1] = await Promise.all([triageConfig(), s1Config()]);
      if (!s1.enabled) throw new Error(s1.provider === "none" ? "No System One model configured: open Admin / Model provider" : `${s1.local?.label || s1.provider} is not ready: open Admin / Local models`);
      await postTriageStatus(repo, sha, "pending", `System One triage running (${s1.provider})`, pr.url);
      const diff = await readPr(urlGuess, spec, true);
      const { risk, blast } = await scoreTriage(pr, diff, s1);
      const entry: TriageResult = { ...base, risk, blast, verdict: risk >= cfg.stopAt ? "attention" : "ok", stopAt: cfg.stopAt, model: `${s1.provider}/${s1.model}`, seconds: Math.round((Date.now() - started) / 1000), at: new Date().toISOString() };
      await postTriageStatus(repo, sha, entry.verdict === "attention" ? "failure" : "success", `Risk ${risk}/100: ${entry.verdict === "attention" ? "needs attention" : "ok to continue"} (${entry.seconds}s)`, pr.url);
      if ((await reviewConfig(repo)).postScores) await syncPrComments({ pr }, repo, { triage: entry });
      return saveTriage(entry);
    } catch (e) {
      await postTriageStatus(repo, sha, "error", `Triage failed: ${(e as Error).message}`, pr.url).catch(() => {});
      await saveTriage({ ...base, error: (e as Error).message, at: new Date().toISOString() });
      throw e;
    }
  })().finally(() => triageRuns.delete(urlGuess));
  triageRuns.set(urlGuess, run);
  return run;
}

// The review result goes to codeotter/checks: a check run where the GitHub App is installed, else a commit status when
// custom checks ran (merge-checks.ts).
export const activeReviews = new Map<string, ActiveReview>();

export async function resolvePr(ref: string | number | null | undefined, repo = ""): Promise<{ urlGuess: string; spec: string[] }> {
  ref = decodeURIComponent(String(ref || "")).trim();
  if (!/^[1-9]\d*$/.test(ref) && !validPrUrl(ref)) throw new Error("Paste a pull request URL from GitHub or a connected git provider, or a number with a repository selected");
  if (repo && !REPO_RE.test(repo)) throw new Error(`Not an owner/name: ${repo}`);
  if (/^\d+$/.test(ref) && !repo) repo = (await repos())[0];
  if (/^\d+$/.test(ref) && !repo) throw new Error("Paste the full pull request URL, or add a repository first");
  const urlGuess = /^\d+$/.test(ref) ? prUrlFor(repo, Number(ref)) : ref;
  if (!validPrUrl(urlGuess) || (repo && parsePrUrl(urlGuess)?.repo !== repo)) throw new Error("PR and repository mismatch");
  const spec = /^\d+$/.test(ref) ? ["-R", repo, ref] : [ref];
  return { urlGuess, spec };
}

const hasValidScores = (s: unknown): s is Scores => !!s && typeof s === "object" && ["quality", "correctness_risk", "test_coverage", "readability", "pr_hygiene"].some((k) => Number((s as Record<string, unknown>)[k]) > 0);

export async function startOrPollReview(ref: string, force: boolean, repo?: string, part = "", publish = true): Promise<ReviewRecord> {
  const { urlGuess, spec } = await resolvePr(ref, repo);
  const existing = activeReviews.get(urlGuess);
  if (!force && existing) {
    if (existing.error) {
      activeReviews.delete(urlGuess);
      throw new Error(existing.error);
    }
    return existing.state;
  }
  // A forced re-review joins a run still in flight instead of starting a second one that would post twice.
  if (force && existing && !existing.done && !existing.error) return existing.state;
  // Stored records are written by score() below; the store keeps them as plain JSON.
  const stored = (((await store.get(urlGuess)) || (await store.reviews()).find((x) => x.pr?.url === urlGuess) || null) as ReviewRecord | null);
  // Merge any in-flight state with stored state so partial re-runs never lose live scores or narrative
  const cached: ReviewRecord | null = existing?.state
    ? {
        ...stored,
        ...existing.state,
        blast: existing.state.blast?.score ? existing.state.blast : (stored?.blast || existing.state.blast),
        gates: existing.state.gates?.length ? existing.state.gates : (stored?.gates || []),
        review: {
          ...(stored?.review || {}),
          ...(existing.state.review || {}),
          scores: hasValidScores(existing.state.review?.scores)
            ? existing.state.review.scores
            : (stored?.review?.scores || existing.state.review?.scores),
        },
      }
    : stored;

  // If not forced, return cached only if its scores are valid (auto-heal records whose scores were zeroed)
  if (!force && cached && hasValidScores(cached.review?.scores)) {
    const repoLearnings = await getRepoLearnings(repoOf(cached.pr));
    const headSha = extractHeadSha(cached.pr, cached.gitHistory) || cached.headSha;
    const normFindings = Array.isArray(cached.review?.findings)
      ? cached.review.findings.map((f) => deriveSuggestionFromDetail(f, ""))
      : [];
    return {
      ...cached,
      ...(headSha ? { headSha, pr: { ...cached.pr, headSha } } : {}),
      learnings: repoLearnings,
      review: { ...cached.review, findings: normFindings },
    };
  }
  if (!force && cached && !hasValidScores(cached.review?.scores)) {
    part = cached.review?.summary ? "scores" : "";
  }

  const [c, s1, rc] = await Promise.all([llmConfig(), s1Config(), reviewConfig(repoOf({ url: urlGuess }))]);
  const llmReady = c.local ? c.enabled : !!c.model && (!!c.apiKey || !!PROVIDERS[c.provider]?.noKey || /localhost|127\.0\.0\.1/.test(c.baseUrl));
  if (!llmReady && !s1.enabled) throw new Error("No model configured: open Settings / Model provider");
  if (llmReady && c.api === "codereviewer" && !s1.enabled) throw new Error(`${c.local!.label} writes review comments only. Configure a System One model for scores (Settings / Model provider; Laya runs on CPU next to it).`);

  const runScores = !part || part === "scores" || !cached || !hasValidScores(cached.review?.scores);
  const runLlm = !part || part === "llm" || !cached || !cached.review?.summary;
  // Use cached PR metadata immediately on Re-review if available, or fetch non-blockingly via ghAsync
  const pr: PullRequest = cached?.pr || JSON.parse(await readPr(urlGuess, spec));
  // .codeotter.json on the base branch, and in head mode merged with a same-repository head's (cached): its "checks"
  // replace Repository settings' before the run starts; a broken file fails the review below, where the rest applies.
  const early = await effectiveRules(repoOf(pr), rc, pr).catch(() => null);
  if (early?.checks) rc.checks = early.checks;
  // Custom checks are gates: System One answers them with the scores, else the language model in its review.
  const checks = customCount(rc.checks) ? rc.checks : [];
  const checksRun = !!checks.length && (s1.enabled ? runScores : !!llmReady && (runLlm || runScores));
  const initialHeadSha = extractHeadSha(pr, cached?.gitHistory) || cached?.headSha || "";
  if (initialHeadSha) pr.headSha = initialHeadSha;
  const initialLearnings = await getRepoLearnings(repoOf(pr));
  const prevBlast = cached?.blast;
  const blast: Blast = !runScores && prevBlast ? { ...prevBlast } : blastRadius(pr.files);
  const engines = { llm: llmReady ? `${c.provider}/${c.model}` : null, s1: s1.enabled ? `${s1.provider}/${s1.model}` : null };
  const modelLabel = [engines.llm, engines.s1].filter(Boolean).join(" + ");
  const prevReview: Partial<ReviewBody> = cached?.review || {};
  const initialScores: Scores = hasValidScores(prevReview.scores)
    ? { ...prevReview.scores }
    : { quality: 0, correctness_risk: 0, test_coverage: 0, readability: 0, pr_hygiene: 0 };
  const live: ReviewRecord & { pending: ReviewPending } = {
    pr,
    ...(initialHeadSha ? { headSha: initialHeadSha } : {}),
    ...(cached?.incremental ? { incremental: cached.incremental } : {}),
    ...(!runLlm && cached?.transcript ? { transcript: cached.transcript } : {}),
    blast: { ...blast },
    review: {
      summary: !runLlm ? (prevReview.summary || "") : "",
      verdict: !runLlm ? (prevReview.verdict || "comment") : "comment",
      scores: initialScores,
      findings: !runLlm ? (prevReview.findings || []) : [],
      walkthrough: !runLlm ? (prevReview.walkthrough || []) : [],
    },
    gates: !runScores && cached?.gates ? [...cached.gates] : [],
    engines,
    model: modelLabel,
    guide: cached?.guide || null,
    rulesFromHead: cached?.rulesFromHead || null,
    learnings: initialLearnings,
    linkedIssues: cached?.linkedIssues || [],
    gitHistory: cached?.gitHistory || { prCommits: Array.isArray(pr.commits) ? pr.commits.map((cm) => ({ sha: String(cm.oid || "").slice(0, 7), message: String(cm.messageHeadline || "").trim(), author: cm.authors?.[0]?.login || pr.author?.login || "" })) : [], baseCommits: [] },
    at: new Date().toISOString(),
    pending: {
      scores: runScores,
      readyScores: !runScores && hasValidScores(prevReview.scores) ? { ...prevReview.scores, blast_radius: blast.score } : {},
      gates: (runScores && !!s1.enabled) || (checksRun && !s1.enabled),
      narrative: runLlm && !!llmReady,
    },
  };
  const entry: ActiveReview = { log: agentLog(), state: live, error: null, promise: null, done: false };
  activeReviews.set(pr.url, entry);

  // Analytics: wall time and the language model's token usage of this run (models.ts counts the calls made inside).
  const started = Date.now();
  const usage = newUsage();
  entry.promise = metered(usage, async () => {
    let closeFiles = () => {};
    try {
      // Refresh PR metadata in background if we started from cached.pr
      if (cached?.pr) live.pr = JSON.parse(await readPr(urlGuess, spec));
      if (publish) await checksStarted(repoOf(live.pr), live.pr.headRefOid || "", live.pr.url, checksRun ? customCount(checks) : 0).catch((e) => console.warn(`[checks] ${(e as Error).message}`));
      const [rawDiff, guides, learnings, fileRules] = await Promise.all([
        readPr(urlGuess, spec, true),
        prGuide(repoOf(live.pr), live.pr, rc.rulesSource),
        getRepoLearnings(repoOf(pr)),
        effectiveRules(repoOf(live.pr), rc, live.pr),
      ]);
      const { guide } = guides;
      live.guide = guide?.file || null;
      live.learnings = learnings;
      // .codeotter.json wins over Repository settings for this review; excluded paths never reach a model
      const { configFile: _file, fromHead: configFromHead, ...rules } = fileRules;
      Object.assign(rc, rules);
      const headFiles = [...guides.fromHead, ...(configFromHead?.files || [])];
      live.rulesFromHead = headFiles.length ? { ref: headRulesRef(repoOf(live.pr), live.pr, rc.rulesSource), files: headFiles, ignored: configFromHead?.ignored || [] } : null;
      const filtered = filterDiff(rawDiff, rc).diff;
      let diff = filtered;
      if (rawDiff.trim() && !diff.trim()) throw new Error("Every changed file is excluded by the path filters");
      if (rc.contextLines > 0) {
        const parsed = parseDiff(diff);
        const sources = await headFileTexts(live.pr, dynamicContextFiles(parsed));
        const ext = extendDiffContext(diff, sources, { before: rc.contextLines, after: 1 });
        diff = ext.diff;
        live.dynamicContext = ext.stats;
      }
      // Static analyzers on the head of the changed files the path filters keep, as evidence for the language model;
      // never fail the review.
      const analyzerIds = runLlm && llmReady && c.api !== "codereviewer" ? ANALYZER_IDS.filter((id) => rc[id]) : [];
      const analysisTask: Promise<Analysis | null> = analyzerIds.length
        ? headFileTexts(live.pr, [...changedLines(filtered).keys()], 100).then((files) => runAnalyzers(files, filtered, analyzerIds)).catch((e: Error) => analysisFailed(analyzerIds, e.message))
        : Promise.resolve(null);
      // Sandbox run (Repository settings, off by default): the admin's test command on the head, evidence for both
      // engines. Started here, next to the context fetches; its own wall-clock limit bounds how long the engines wait.
      // Never fails the review: a failure is the run's status.
      const sbx = runLlm || runScores ? await sandboxConfig(repoOf(live.pr)) : null;
      const sandboxTask: Promise<SandboxRun | null> = sbx?.enabled
        ? (() => {
            const sha = String(live.pr.headRefOid || "");
            live.sandbox = sandboxPending(sbx, sha);
            return runSandbox({
              settings: sbx, sha, files: [...changedLines(filtered).keys()],
              source: () => prFetchSource(live.pr),
              llm: llmReady ? c : null, s1: s1.enabled ? s1 : null,
              onUpdate: (r) => { live.sandbox = { ...r }; },
            }).then((r) => (live.sandbox = r));
          })()
        : Promise.resolve(null);

      // The reviewed commit for the agent's read, grep and list, fetched next to the other context. Without it (no git, no
      // access) the agent reviews from the diff and the transcript says why.
      const sha = String(live.pr.headRefOid || "");
      const filesTask: Promise<{ files: RepoFiles | null; note: string }> = (runLlm || (runScores && !s1.enabled)) && llmReady && readsFiles(c)
        ? prFetchSource(live.pr).then((src) => fetchRepoFiles(src, sha, rc)).then((files) => ({ files, note: "" }), (e: Error) => ({ files: null, note: `Repository files unavailable: ${e.message}` }))
        : Promise.resolve({ files: null, note: "" });
      closeFiles = () => { void filesTask.then(({ files }) => files?.close()); };

      const outsideImpact = await sliceOutsideDiffImpact(repoOf(live.pr), diff, (live.pr.files || []).map((f) => f.path));
      // Related repositories (Repository settings): usages of the changed exported symbols, never failing the review
      const relatedList = rc.related.length ? usableRelated(repoOf(live.pr), rc.related, await repos()) : [];
      if (relatedList.length) {
        const exported = extractChangedSymbols(diff, true);
        Object.assign(outsideImpact, await relatedImpact(relatedList, exported.length ? exported : outsideImpact.symbols, live.pr.headRefOid || initialHeadSha)
          .catch((e: Error) => ({ related: relatedList.map((r) => ({ repo: r, status: "failed" as const, callers: 0, files: 0, error: e.message })), relatedCallers: [], relatedFormatted: "" })));
      }
      live.outsideDiffImpact = outsideImpact;
      const relCallers = outsideImpact.relatedCallers || [];
      const fb = blastRadius(live.pr.files, outsideImpact.outsideCallers, outsideImpact.uniqueFiles, { callers: relCallers.length, repos: new Set(relCallers.map((x) => x.repo)).size });
      const keepScore = !runScores || live.blast.source === "s1";
      live.blast = { ...fb, ...(keepScore ? { score: live.blast.score, source: live.blast.source || prevBlast?.source || "s1" } : {}) };
      const [gitHistory, linkedIssues] = await Promise.all([
        fetchGitHistory(repoOf(live.pr), live.pr),
        fetchLinkedIssues(repoOf(live.pr), live.pr),
      ]);
      const currentHeadSha = extractHeadSha(live.pr, gitHistory) || initialHeadSha;
      if (currentHeadSha) {
        live.pr.headSha = currentHeadSha;
        live.headSha = currentHeadSha;
      }
      live.gitHistory = {
        prCommits: gitHistory.prCommits.map(({ sha, message, author }) => ({ sha, message, ...(author ? { author } : {}) })),
        baseCommits: gitHistory.baseCommits,
      };
      live.linkedIssues = linkedIssues;

      // Incremental Commit-by-Commit Delta computation when a prior review exists
      const prevSaved = stored;
      const prevSha = String(
        prevSaved?.headSha ||
        prevSaved?.pr?.headSha ||
        prevSaved?.pr?.headRefOid ||
        prevSaved?.gitHistory?.prCommits?.at(-1)?.sha ||
        "",
      ).trim();
      const prevFindings = (prevSaved?.review?.findings || []).filter((f) => !f.dismissed);
      let incrementalCtx: IncrementalContext | null = null;
      if (prevSaved && (prevSha || prevFindings.length > 0)) {
        const prCommits = gitHistory.prCommits || [];
        const prevIdx = prevSha ? prCommits.findIndex((cm) => shaMatch(cm.sha, prevSha) || shaMatch(cm.fullSha, prevSha)) : -1;
        const hasNewSha = prevSha && currentHeadSha && !shaMatch(prevSha, currentHeadSha);
        const newCommits = hasNewSha
          ? (prevIdx >= 0 ? prCommits.slice(prevIdx + 1) : prCommits)
          : [];
        let deltaDiff = "";
        if (hasNewSha && newCommits.length > 0) {
          try {
            const cmp = isForgeRepo(repoOf(live.pr)) ? null : (JSON.parse(await ghAsync("api", `repos/${repoOf(live.pr)}/compare/${encodeURIComponent(prevSha)}...${encodeURIComponent(currentHeadSha)}`)) as { files?: ({ filename?: string; patch?: string } | null)[] });
            if (isForgeRepo(repoOf(live.pr))) deltaDiff = await forgeOf(repoOf(live.pr)).compare(repoOf(live.pr), prevSha, currentHeadSha);
            if (Array.isArray(cmp?.files)) {
              deltaDiff = cmp.files
                .filter((f): f is { filename: string; patch: string } => !!(f?.filename && f?.patch))
                .map((f) => `diff --git a/${f.filename} b/${f.filename}\n--- a/${f.filename}\n+++ b/${f.filename}\n${f.patch}`)
                .join("\n\n");
            }
          } catch {}
          deltaDiff = filterDiff(deltaDiff, rc).diff;
        }
        const shortPrev = (prevSha || currentHeadSha || "prev").slice(0, 7);
        const shortHead = (currentHeadSha || prevSha || "head").slice(0, 7);
        const promptParts = [
          `Incremental Review Delta: Reviewing new commits since ${shortPrev} -> ${shortHead} (${newCommits.length} new commit(s)).`,
          ...(newCommits.length
            ? [`New commits since ${shortPrev}:\n${newCommits.map((cm) => `- ${cm.sha} ${cm.message}`).join("\n")}`]
            : []),
          ...(prevFindings.length
            ? [
                `Prior review findings at commit ${shortPrev} (MANDATORY: verify whether each prior finding was fixed in the latest code/delta; do NOT re-report findings that have been resolved):\n` +
                  prevFindings.map((pf, idx) => `${idx + 1}. [${pf.severity}] ${pf.file}: ${pf.title}`).join("\n"),
              ]
            : []),
          ...(deltaDiff
            ? [`Incremental Commit Delta Diff (${shortPrev}...${shortHead}, focus on these changes first):\n${deltaDiff.slice(0, 24000)}`]
            : []),
        ];
        incrementalCtx = {
          prevSha: shortPrev,
          headSha: shortHead,
          newCommits: newCommits.map((cm) => ({ sha: cm.sha, message: cm.message, ...(cm.author ? { author: cm.author } : {}) })),
          prevFindings,
          deltaDiff,
          summaryText: `Incremental Review Delta: ${shortPrev} -> ${shortHead} (${newCommits.length} new commits, ${prevFindings.length} prior findings checked)`,
          promptBlock: promptParts.join("\n\n"),
        };
        live.incremental = {
          prevSha: incrementalCtx.prevSha,
          headSha: incrementalCtx.headSha,
          newCommits: incrementalCtx.newCommits,
          resolvedFindings: prevSaved?.incremental?.resolvedFindings || [],
        };
        // Learn from suggestions the author applied since the last review. A failed lookup only skips the learning.
        const withFix = prevFindings.filter((f) => f.suggestion && f.file);
        if (hasNewSha && withFix.length) {
          try {
            const paths = [...new Set(withFix.map((f) => f.file))];
            const [before, after] = await Promise.all([headFileTexts(live.pr, paths, 25, 400000, prevSha), headFileTexts(live.pr, paths)]);
            const accepted = acceptedSuggestions(withFix, before, after);
            if (accepted.length) {
              await addRepoAccepted(repoOf(live.pr), accepted);
              live.acceptedFixes = accepted;
            }
          } catch (e) {
            console.warn(`[accepted] ${(e as Error).message}`);
          }
        }
      }
      const acceptedFixes = await getRepoAccepted(repoOf(live.pr));

      const s1Task = runScores && s1.enabled
        ? sandboxTask.then((sandbox) => scoreWithSystemOne(live.pr, diff, s1, guide, ({ readyScores, gates, done }) => {
            live.pending.readyScores = { ...live.pending.readyScores, ...readyScores };
            if (readyScores.blast_radius !== undefined) {
              live.blast = { ...live.blast, score: readyScores.blast_radius, source: "s1" };
            }
            const { blast_radius, ...restScores } = live.pending.readyScores;
            live.review = { ...live.review, scores: { ...live.review.scores, ...restScores } };
            if (gates?.length) live.gates = gates;
            if (done) {
              live.pending.scores = false;
              live.pending.gates = false;
            }
          }, gitHistory, linkedIssues, learnings, incrementalCtx, outsideImpact, acceptedFixes, checks, sandbox))
        : Promise.resolve(null);

      const needLlmForScores = runScores && !s1.enabled;
      const llmTask = (runLlm || needLlmForScores) && llmReady
        ? Promise.all([analysisTask, sandboxTask, filesTask]).then(([analysis, sandbox, { files, note }]) => { if (analysis) live.analyzers = analysis.runs; return judge(live.pr, diff, c, rc, guide, !s1.enabled, gitHistory, (partial) => {
            if (runLlm) {
              live.review = { ...live.review, ...partial, scores: live.review.scores };
            }
          }, linkedIssues, learnings, incrementalCtx, outsideImpact, acceptedFixes, s1.enabled ? [] : checks, analysis?.results || [], sandbox, { files, note, log: entry.log, secrets: analysis?.secrets || [] }).then((j) => redactDeep(j, analysis?.secrets || [])); }).then(({ blastRadius: llmBlast, checks: llmChecks, ...nav }): Judgement => {
            if (llmChecks) {
              live.gates = llmChecks;
              live.pending.gates = false;
            }
            const scores = (!runScores || s1.enabled)
              ? (hasValidScores(live.review.scores) ? live.review.scores : initialScores)
              : nav.scores;
            if (runScores && !s1.enabled) live.blast = { ...live.blast, score: llmBlast!, source: "llm" }; // asked for scores: judge() returned blastRadius
            const merged = { ...nav, scores };
            live.review = runLlm ? merged : { ...live.review, scores };
            live.pending.narrative = false;
            if (!s1.enabled && runScores) {
              live.pending.scores = false;
              live.pending.readyScores = { ...scores, blast_radius: live.blast.score };
            }
            return merged;
          })
        : Promise.resolve(null);

      const [narrative, typed] = await Promise.all([llmTask, s1Task, sandboxTask]);
      let review: ReviewBody = runLlm && narrative ? narrative : live.review;
      if (runLlm && c.api === "codereviewer" && s1.enabled && review?.findings?.length) {
        const proposed = review.findings;
        live.pending.narrative = true;
        live.review = { ...live.review, findings: [] };
        const kept = (await verifyFindingsWithSystemOne(proposed, s1, (done, total, k) => {
          live.review = { ...live.review, summary: `System One checked ${done} of ${total} CodeReviewer comments; kept ${k}.` };
        })).slice(0, rc.maxFindings || REVIEW_DEFAULTS.maxFindings);
        live.pending.narrative = false;
        review = {
          ...review,
          summary: `${review.summary.replace(/ Found \d+ actionable observation\(s\)\./, "")} System One kept ${kept.length} of ${proposed.length} CodeReviewer comments.`,
          verdict: kept.length ? "comment" : "approve",
          findings: kept,
        };
      }
      if (typed) {
        const { blast_radius, ...scores } = typed.scores;
        live.blast.score = blast_radius;
        live.blast.source = "s1";
        if (!review?.summary && !runLlm) {
          review = { ...live.review, scores };
        } else if (!review?.summary) {
          const g = typed.gates;
          const bad = g.some((x) => x.id === "security" && !x.pass) || scores.quality < 40;
          review = { summary: "Scored by CodeOtter.", verdict: bad ? "request_changes" : scores.quality >= 70 && g.every((x) => x.pass) ? "approve" : "comment", scores, findings: [], walkthrough: [] };
        } else review = { ...review, scores };
      } else if (!hasValidScores(review?.scores) && hasValidScores(initialScores)) {
        review = { ...review, scores: initialScores };
      }
      // the code each finding points at, kept for the "Fix with AI" prompts
      if (review?.findings?.length) review = { ...review, findings: review.findings.map((f) => (f.hunk || !f.file ? f : { ...f, hunk: hunkAt(diff, f.file, f.line) || undefined })) };
      const finalGates = typed?.gates || (live.gates?.length ? live.gates : cached?.gates) || [];
      let finalIncremental = cached?.incremental;
      if (incrementalCtx) {
        const newFindingsList = review?.findings || [];
        const resolvedFindings = runLlm
          ? incrementalCtx.prevFindings.filter((pf) => {
              const pfFile = String(pf.file || "").toLowerCase();
              const pfTitle = String(pf.title || "").toLowerCase().slice(0, 32);
              const stillPresent = newFindingsList.some((nf) => {
                const nfFile = String(nf.file || "").toLowerCase();
                const nfTitle = String(nf.title || "").toLowerCase().slice(0, 32);
                return nfFile === pfFile && (nfTitle === pfTitle || (pfTitle.length >= 10 && nfTitle.includes(pfTitle.slice(0, 16))) || (nfTitle.length >= 10 && pfTitle.includes(nfTitle.slice(0, 16))));
              });
              return !stillPresent;
            })
          : (prevSaved?.incremental?.resolvedFindings || []);
        finalIncremental = {
          prevSha: incrementalCtx.prevSha,
          headSha: incrementalCtx.headSha,
          newCommits: incrementalCtx.newCommits,
          resolvedFindings,
        };
      }
      const result: ReviewRecord = {
        pr: live.pr,
        ...(currentHeadSha ? { headSha: currentHeadSha } : {}),
        ...(finalIncremental ? { incremental: finalIncremental } : {}),
        ...(live.acceptedFixes ? { acceptedFixes: live.acceptedFixes } : {}),
        blast: live.blast,
        outsideDiffImpact: live.outsideDiffImpact,
        review,
        gates: finalGates,
        engines,
        model: modelLabel,
        guide: guide?.file || null,
        rulesFromHead: live.rulesFromHead || null,
        learnings,
        linkedIssues: live.linkedIssues || [],
        gitHistory: live.gitHistory,
        at: new Date().toISOString(),
        ...(live.analyzers ? { analyzers: live.analyzers } : !runLlm && cached?.analyzers ? { analyzers: cached.analyzers } : {}),
        ...(live.sandbox ? { sandbox: live.sandbox } : !sbx && cached?.sandbox ? { sandbox: cached.sandbox } : {}),
        ...(entry.log.entries.length ? { transcript: [...entry.log.entries] } : !runLlm && cached?.transcript ? { transcript: cached.transcript } : {}),
      };
      // overrides given (possibly while this run was going) on the commit this result reviewed
      const overrides = keptOverrides(((await store.get(live.pr.url)) as ReviewRecord | null)?.overrides, live.pr.headRefOid || "");
      if (overrides) result.overrides = overrides;
      if (publish) {
        try {
          await checksFinished(repoOf(live.pr), result, checksRun);
        } catch (e) {
          result.commentError = `${CHECKS_CONTEXT}: ${(e as Error).message}`;
        }
      }
      // Inline comments a later push fixed: the re-review dropped them, and a model confirms the delta fixes each one.
      let fixed: Finding[] = [];
      const dropped = (finalIncremental?.resolvedFindings || []).filter((f) => f.file);
      if (publish && runLlm && rc.postInlineSuggestions && rc.resolveFixed && incrementalCtx?.deltaDiff && dropped.length) {
        try {
          fixed = await confirmFixedFindings(dropped, incrementalCtx.deltaDiff, s1, llmReady ? c : null);
        } catch (e) {
          result.commentError = `Checking fixed comments: ${(e as Error).message}`;
        }
      }
      await syncPrComments(result, repoOf(live.pr), {
        resolveFixed: fixed,
        postScores: !!(publish && runScores && rc.postScores && (typed || review?.scores)),
        postReview: !!(publish && runLlm && rc.postReview && review?.summary),
        postInlineSuggestions: !!(publish && runLlm && rc.postInlineSuggestions &&(review?.findings || []).some((f) => !f.dismissed && (f.suggestion || f.line))),
      });
      await store.put(result);
      const llmRan = llmReady && (runLlm || needLlmForScores);
      const posted = Number((result.commentsPosted || []).map((s) => /^inline suggestions \((\d+)\)$/.exec(s)?.[1]).find(Boolean) || 0);
      await recordEvent(reviewEvent(result, repoOf(live.pr), Date.now() - started, usage, estimateCost(
        llmRan ? { provider: c.provider, model: c.model, local: !!c.local } : null,
        runScores && s1.enabled ? { provider: s1.provider, model: s1.model, local: !!s1.local } : null,
        usage,
      ), posted));
      entry.state = result;
      entry.done = true;
      setTimeout(() => { if (activeReviews.get(live.pr.url) === entry) activeReviews.delete(live.pr.url); }, 30000).unref?.();
      return result;
    } catch (e) {
      entry.error = (e as Error).message;
      entry.done = true;
      if (publish) await checksFailed(repoOf(live.pr), live.pr.headRefOid || "", live.pr.url, entry.error, checksRun).catch((err: Error) => console.warn(`[checks] ${err.message}`));
      // The next poll reports the error; without a poller the entry (and its live state) would stay in memory for good.
      setTimeout(() => { if (activeReviews.get(live.pr.url) === entry) activeReviews.delete(live.pr.url); }, 120000).unref?.();
      throw e;
    } finally {
      closeFiles();
    }
  });
  // Async polling reads entry.error on the next request; keep background failures handled.
  entry.promise.catch(() => {});

  return live;
}

// <resolve-fixed>
// What identifies an inline comment CodeOtter posted for a finding: the hidden marker and the bold title, both in its body.
export function inlineAnchor(f: Finding): { line: number; marker: string; heading: string } {
  const line = Number(f.line) > 0 ? Math.round(Number(f.line)) : 1;
  return { line, marker: `<!-- codeotter:suggestion:${f.file}:${line} -->`, heading: `**${f.title || "Suggested fix"}**` };
}
// Resolve the inline comments CodeOtter posted for findings a later push fixed. GitHub: the review thread is resolved
// through GraphQL, or answered when this token may not resolve it, with the identity that posted it (the App bot where
// installed, ghAsApp); other git servers go through their adapter.
const THREADS_QUERY = "query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$cursor){pageInfo{hasNextPage endCursor}nodes{id isResolved viewerCanResolve viewerCanReply comments(first:1){nodes{body viewerDidAuthor}}}}}}}";
interface GhThread { id?: unknown; isResolved?: unknown; viewerCanResolve?: unknown; viewerCanReply?: unknown; comments?: { nodes?: ({ body?: unknown; viewerDidAuthor?: unknown } | null)[] } }
export async function resolveFixedComments(pr: Pick<PullRequest, "url" | "number">, repo: string, fixed: Finding[], sha: string): Promise<number> {
  const anchors = fixed.filter((f) => f.file).map((f) => inlineAnchor(deriveSuggestionFromDetail(f, "")));
  if (!anchors.length) return 0;
  const ours = (body: string) => anchors.some((a) => body.includes(a.marker) && body.includes(a.heading));
  const note = `✅ Resolved in \`${String(sha).slice(0, 7)}\``;
  if (isForgeRepo(repo)) return forgeOf(repo).resolveInline(repo, pr.number, ours, note);
  if (!REPO_RE.test(repo)) throw new Error("Invalid repository");
  const [owner, name] = repo.split("/");
  const threads: GhThread[] = [];
  for (let cursor = "", page = 0; page < 20; page++) {
    const raw: unknown = JSON.parse(await ghAsApp(repo, ["api", "graphql", "-f", `query=${THREADS_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${Number(pr.number)}`, ...(cursor ? ["-f", `cursor=${cursor}`] : [])]));
    const rt = (raw as { data?: { repository?: { pullRequest?: { reviewThreads?: { nodes?: unknown; pageInfo?: { hasNextPage?: unknown; endCursor?: unknown } } } } } } | null)?.data?.repository?.pullRequest?.reviewThreads;
    if (Array.isArray(rt?.nodes)) threads.push(...(rt.nodes as GhThread[]));
    if (rt?.pageInfo?.hasNextPage !== true || typeof rt.pageInfo.endCursor !== "string") break;
    cursor = rt.pageInfo.endCursor;
  }
  let done = 0;
  for (const t of threads) {
    const first = t?.comments?.nodes?.[0];
    if (!t || typeof t.id !== "string" || t.isResolved !== false || first?.viewerDidAuthor !== true || typeof first.body !== "string" || !ours(first.body)) continue;
    if (t.viewerCanResolve === true) {
      await ghAsApp(repo, ["api", "graphql", "-f", "query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}", "-f", `id=${t.id}`]);
    } else if (t.viewerCanReply === true) {
      await ghAsApp(repo, ["api", "graphql", "-f", "query=mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{id}}}", "-f", `id=${t.id}`, "-f", `body=${note}`]);
    } else continue;
    done++;
  }
  return done;
}
// </resolve-fixed>

export async function postInlineSuggestionsOnPr(r: InlineTarget, repo = repoOf(r.pr), { findingIdx = null, agentPrompts }: { findingIdx?: number | string | null; agentPrompts?: boolean } = {}): Promise<InlineResult> {
  if (!r?.pr?.number || !repo || !REPO_RE.test(repo)) throw new Error("Invalid PR or repository");
  // the repository's "Prompt for AI agents" setting unless the caller decides (/fix posts fixes, not findings)
  const withPrompts = agentPrompts ?? (await reviewConfig(repo)).agentPrompts;
  const allFindings = Array.isArray(r.review?.findings) ? r.review.findings : [];
  const candidates =
    findingIdx !== null && findingIdx !== undefined
      ? [allFindings[Number(findingIdx)]].filter(Boolean)
      : allFindings.filter((f) => !f?.dismissed && f?.file && (f?.suggestion || f?.line));
  if (!candidates.length) return { posted: 0, mode: "none", comments: [] };

  const rawHeadSha = String(
    r.pr?.headRefOid ||
      (r.headSha && r.headSha.length >= 40 ? r.headSha : "") ||
      (r.pr?.headSha && r.pr.headSha.length >= 40 ? r.pr.headSha : "") ||
      r.gitHistory?.prCommits?.at(-1)?.fullSha ||
      r.headSha ||
      r.pr?.headSha ||
      "",
  ).trim();

  const comments = candidates
    .map((rawF): InlineComment | null => {
      const f = deriveSuggestionFromDetail(rawF, "");
      if (!f.file) return null;
      const { line: targetLine, marker, heading } = inlineAnchor(f);
      const explanation = String(f.detail || "").split("\n\n@@")[0].trim();
      const bodyLines = [
        marker,
        `🦦 **CodeOtter [${String(f.severity || "low").toUpperCase()}]**${f.analyzer ? ` · ${f.analyzer}` : ""} — ${heading} (\`${f.file}:L${targetLine}\`)`,
        ...(explanation ? ["", explanation] : []),
        // Most git servers anchor a review comment on one line, so a multi-line fix is shown, not offered for commit
        // (GitHub and Azure DevOps take a line range).
        ...(f.suggestion
          ? [
              "",
              f.startLine && isForgeRepo(repo) && !forgeOf(repo).multiLineSuggestions ? `Replaces lines ${f.startLine}-${targetLine}:\n\`\`\`` : "```suggestion",
              String(f.suggestion).replace(/\r?\n$/, ""),
              "```",
            ]
          : []),
        ...(withPrompts ? ["", promptDetails(findingPrompt({ repo, pr: r.pr, guide: r.guide }, { ...f, hunk: rawF.hunk }))] : []),
      ];
      return {
        path: f.file,
        line: targetLine,
        ...(f.startLine && f.startLine < targetLine ? { startLine: f.startLine } : {}),
        side: "RIGHT",
        body: bodyLines.join("\n"),
        finding: f,
      };
    })
    .filter((c): c is InlineComment => !!c);

  if (!comments.length) return { posted: 0, mode: "none", comments: [] };

  if (isForgeRepo(repo)) {
    if (!validPrUrl(r.pr.url) || repoOf(r.pr) !== repo || Number(r.pr.url.split("/").at(-1)) !== Number(r.pr.number)) throw new Error("PR and repository mismatch");
    // A line outside the diff may be rejected (those come back here); auth/network failures throw before another write.
    const failed = await forgeOf(repo).inline(repo, r.pr.number, comments, rawHeadSha);
    if (failed.length) await createPrComment(r.pr.url, repo, r.pr.number, failed.map((c) => c.body).join("\n\n"));
    return { posted: comments.length, mode: !failed.length ? "inline_review" : failed.length === comments.length ? "pr_comment_fallback" : "mixed", comments: comments.map((c) => ({ path: c.path, line: c.line })) };
  }

  const buildReviewArgs = (batch: InlineComment[], includeCommitId: boolean): string[] => {
    const args = [
      "api",
      "--method",
      "POST",
      `repos/${repo}/pulls/${r.pr.number}/reviews`,
      "-f",
      "event=COMMENT",
      "-f",
      `body=🦦 **CodeOtter Inline Suggestion${batch.length === 1 ? "" : "s"}** (${batch.length} committable fix${batch.length === 1 ? "" : "es"})`,
    ];
    if (includeCommitId && rawHeadSha) {
      args.push("-f", `commit_id=${rawHeadSha}`);
    }
    for (const c of batch) {
      args.push(
        "-f",
        `comments[][path]=${c.path}`,
        "-F",
        `comments[][line]=${c.line}`,
        "-f",
        `comments[][side]=${c.side}`,
        ...(c.startLine ? ["-F", `comments[][start_line]=${c.startLine}`, "-f", `comments[][start_side]=${c.side}`] : []),
        "-f",
        `comments[][body]=${c.body}`,
      );
    }
    return args;
  };
  // One GitHub review per call; the error comes back instead of being thrown, and is logged to explain fallbacks.
  const postReview = async (batch: InlineComment[], pinned: boolean): Promise<unknown> => {
    try {
      await ghAsApp(repo, buildReviewArgs(batch, pinned));
      return null;
    } catch (e) {
      const where = batch.length === 1 ? `${batch[0].path}:${batch[0].line}` : `${batch.length} comments`;
      console.warn(`[inline] ${repo}#${r.pr.number} review (${where}${pinned ? ", pinned" : ""}) rejected: ${(e as Error)?.message || e}`);
      return e ?? new Error("failed");
    }
  };
  // GitHub answers 422 when it can't place a comment (a line outside the diff). Anything else (a rate limit, auth, a 5xx)
  // is not about placement, and more writes would only feed it.
  const unplaceable = (e: unknown) => /HTTP 422\b/.test(e instanceof Error ? e.message : String(e));
  const pin = rawHeadSha.length >= 7;

  // All in one review, pinned to the head commit when known and retried unpinned (the head may have moved). GitHub rejects
  // the whole review when any one comment can't be placed, so on a 422 each comment goes in its own review (one attempt,
  // about 1 s apart, GitHub's guidance for writes) and one unplaceable line doesn't push the rest out of line. Only the
  // comments still rejected go into a PR comment; a non-422 error stops the fan-out and sends the rest there too.
  let failed: InlineComment[] = [];
  let err = await postReview(comments, pin);
  if (err && pin && unplaceable(err)) err = await postReview(comments, false);
  if (err) {
    if (comments.length === 1 || !unplaceable(err)) failed = comments;
    else
      for (let i = 0; i < comments.length; i++) {
        if (i) await new Promise((res) => setTimeout(res, 1000));
        const e = await postReview([comments[i]], pin);
        if (!e) continue;
        failed.push(comments[i]);
        if (!unplaceable(e)) {
          failed.push(...comments.slice(i + 1));
          break;
        }
      }
  }
  if (failed.length) {
    // Fallback to a line-referenced PR comment if the target line isn't part of the GitHub diff hunk
    const fallbackBody = [
      `<!-- codeotter:suggestion-comment -->`,
      `### 🦦 CodeOtter — Inline Suggestion${failed.length === 1 ? "" : "s"}`,
      ...failed.flatMap((c) => [
        "",
        `#### \`${c.path}:L${c.line}\` — **${c.finding.title || "Suggested fix"}** (\`${String(c.finding.severity || "low").toUpperCase()}\`)`,
        ...(c.finding.detail ? [String(c.finding.detail).split("\n\n@@")[0].trim()] : []),
        ...(c.finding.suggestion
          ? [
              "```suggestion",
              String(c.finding.suggestion).replace(/\r?\n$/, ""),
              "```",
            ]
          : []),
      ]),
    ].join("\n");
    await ghAsApp(repo, "pr", "comment", r.pr.url, "--body", fallbackBody);
  }
  return {
    posted: comments.length,
    mode: !failed.length ? "inline_review" : failed.length === comments.length ? "pr_comment_fallback" : "mixed",
    comments: comments.map((c) => ({ path: c.path, line: c.line })),
  };
}

export async function syncPrComments(r: CommentTarget, repo = repoOf(r.pr), { postScores = false, postReview = false, postInlineSuggestions = false, resolveFixed = [], triage = null, extra = [] }: { postScores?: boolean; postReview?: boolean; postInlineSuggestions?: boolean; resolveFixed?: Finding[]; triage?: TriageResult | null; extra?: [string, string, string][] } = {}): Promise<string[]> {
  if (!postScores && !postReview && !postInlineSuggestions && !resolveFixed.length && !triage && !extra.length) return [];
  // on a git server, a marker comment counts only when this token wrote it (where the server can say who that is)
  const commentAuthor = isForgeRepo(repo) ? await forgeOf(repo).me(repo) : null;
  let existingComments: { id?: number | string; body?: unknown; user?: { id?: unknown } | null }[] = [];
  try {
    // --paginate --slurp: on a busy PR the marker comment may sit past the first 100, and a miss would post a duplicate.
    const raw = isForgeRepo(repo) ? JSON.stringify(await forgeOf(repo).comments(repo, r.pr.number)) : await ghAsync(["api", "--paginate", "--slurp", `repos/${repo}/issues/${r.pr.number}/comments?per_page=100`]).then((s) => JSON.stringify(JSON.parse(s).flat()));
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) existingComments = parsed as typeof existingComments;
  } catch (e) { if (isForgeRepo(repo)) throw e; }

  const upsert = async (marker: string, body: string, label: string): Promise<string> => {
    const existing = existingComments.find((c) => typeof c?.body === "string" && c.body.includes(marker) && (!commentAuthor || c.user?.id === commentAuthor.id));
    if (existing?.id) {
      if (isForgeRepo(repo)) {
        await forgeOf(repo).editComment(repo, r.pr.number, existing.id, body);
        return `${label} (updated)`;
      }
      // a marker comment the operator posted before the app existed: the bot may not edit it, the operator can
      const patch = ["api", "--method", "PATCH", `repos/${repo}/issues/comments/${existing.id}`, "-f", `body=${body}`];
      await ghAsApp(repo, patch).catch(() => ghAsync(patch));
      return `${label} (updated)`;
    }
    await createPrComment(r.pr.url, repo, r.pr.number, body);
    return label;
  };

  // Posted output carries only findings at or above the repository's minimum severity; the stored review keeps all.
  const minSeverity = postReview || postInlineSuggestions ? (await reviewConfig(repo)).minSeverity : "nit";
  const out: CommentTarget = minSeverity !== "nit" && Array.isArray(r.review?.findings) ? { ...r, review: { ...r.review, findings: postable(r.review.findings, minSeverity) } } : r;
  const posted: string[] = [];
  const agentPrompts = postReview || postInlineSuggestions ? (await reviewConfig(repo)).agentPrompts : false;
  if (triage) posted.push(await upsert("<!-- codeotter:triage -->", formatTriageComment(triage), "triage"));
  for (const [marker, body, label] of extra) posted.push(await upsert(marker, body, label));
  if (postScores) {
    try {
      posted.push(await upsert("<!-- codeotter:scores -->", formatScoresComment(r as ReviewRecord), "scores")); // postScores is only asked for a full review
    } catch (e) {
      r.commentError = (e as Error).message;
    }
  }
  if (postReview) {
    try {
      posted.push(await upsert("<!-- codeotter:review -->", formatReviewComment(out as ReviewRecord, { agentPrompts, repo }), "review")); // likewise postReview
    } catch (e) {
      r.commentError = [r.commentError, (e as Error).message].filter(Boolean).join("; ");
    }
  }
  if (postInlineSuggestions) {
    try {
      const inlineRes = await postInlineSuggestionsOnPr(out, repo, { agentPrompts });
      if (inlineRes.posted > 0) posted.push(`inline suggestions (${inlineRes.posted})`);
    } catch (e) {
      r.commentError = [r.commentError, (e as Error).message].filter(Boolean).join("; ");
    }
  }
  if (resolveFixed.length) {
    try {
      const n = await resolveFixedComments(r.pr, repo, resolveFixed, String(r.headSha || r.pr.headRefOid || r.pr.headSha || ""));
      if (n > 0) posted.push(`resolved fixed comments (${n})`);
    } catch (e) {
      r.commentError = [r.commentError, `Resolving fixed comments: ${(e as Error).message}`].filter(Boolean).join("; ");
    }
  }
  if (posted.length) r.commentsPosted = posted;
  // outside a request or a comment command, posting is the automation's
  if (posted.length) await audit(currentActor(AUTO), "review.post", r.pr.url, { posted }, orgOfRepo(repo));
  return posted;
}

const customCount = (checks: { mode: string }[]): number => checks.filter((ch) => ch.mode !== "off").length;

export async function score(ref: string, force: boolean, repo?: string): Promise<ReviewRecord> {
  const initial = await startOrPollReview(ref, force, repo);
  if (!initial.pending) return initial;
  const entry = activeReviews.get(initial.pr.url);
  return entry?.promise ? await entry.promise : initial;
}
