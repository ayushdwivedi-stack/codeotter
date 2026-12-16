import { useEffect, useRef, useState } from "react";
import { ArrowDown, BookOpen, GitCommitHorizontal, Loader2, RotateCw, ShieldCheck, Sparkles } from "lucide-react";
import {
  Files,
  FolderItem,
  FolderTrigger,
  FolderContent,
  FileItem,
  SubFiles,
} from "@/components/animate-ui/components/radix/files";
import {
  Code as AnimateCode,
  CodeHeader,
} from "@/components/animate-ui/components/animate/code";
import { MarkdownView, MermaidDiagram } from "@/components/markdown";
import { PrTools } from "@/components/pr-tools";
import { AgentTranscript, transcriptText, useAgentStream, type AgentEntry } from "@/components/agent-transcript";
import { updateSeo } from "@/lib/seo";
import { Pill } from "./App";
import { Badge, DataTable } from "@/components/data-table";
import { type Finding, type Review, repoFromUrl, repoLabel, VERDICT, effort, effortTone, tone } from "./types";
import { ReviewSkeleton } from "@/components/skeletons";

const InlineCode = ({ children }: { children: React.ReactNode }) => <code className="rounded-[5px] bg-neutral-100 px-1.5 py-px font-mono text-[12.5px]">{children}</code>;
const H4 = ({ children }: { children: React.ReactNode }) => <h4 className="mt-5 mb-2 text-[15px] font-semibold first:mt-0">{children}</h4>;
const InlineLoader = ({ text }: { text: string }) => (
  <span className="inline-flex items-center gap-2 py-1 text-sm text-muted-foreground">
    <Loader2 className="size-3.5 animate-spin text-brand" />
    <span>{text}</span>
  </span>
);

// Small in-report tables (pre-merge checks) use the shared table.
const Md = ({ head, rows }: { head: string[]; rows: React.ReactNode[][] }) => (
  <div className="my-1.5">
    <DataTable columns={head.map((label, i) => ({ key: String(i), label }))} rows={rows.map((r, i) => ({ id: String(i), cells: Object.fromEntries(r.map((c, j) => [String(j), c])) }))} />
  </div>
);

const SANDBOX_BADGE: Record<NonNullable<Review["sandbox"]>["status"], { tone: "ok" | "bad" | "warn" | "muted" | "info"; text: string }> = {
  running: { tone: "info", text: "Running" },
  passed: { tone: "ok", text: "Passed" },
  failed: { tone: "bad", text: "Failed" },
  timeout: { tone: "warn", text: "Timed out" },
  error: { tone: "warn", text: "Did not run" },
  skipped: { tone: "muted", text: "Skipped" },
};
const secs = (ms: number) => `${Math.round(ms / 100) / 10} s`;
// The admin's test command on the PR head in Docker (core/sandbox.ts). The output is the PR code's own: shown as text.
export const SandboxSection = ({ run }: { run: NonNullable<Review["sandbox"]> }) => {
  const b = SANDBOX_BADGE[run.status];
  return (
    <details className="my-2.5" open={run.status === "failed"}><summary className="cursor-pointer text-sm font-semibold">Sandbox run <Badge tone={b.tone} className="ml-1.5">{b.text}</Badge></summary>
      <Md head={["Step", "Status", "Exit code", "Time"]} rows={[
        ...run.steps.map((st) => [
          <>{st.step}{st.network ? <Badge tone="muted" className="ml-1.5">network</Badge> : null}</>,
          <Badge key={st.step} tone={st.timedOut ? "warn" : st.exitCode === 0 ? "ok" : "bad"}>{st.timedOut ? "Timed out" : st.exitCode === 0 ? "Passed" : "Failed"}</Badge>,
          st.exitCode ?? "",
          secs(st.ms),
        ] as React.ReactNode[]),
        ...(run.status === "running" ? [["", <InlineLoader key="r" text="Running…" />, "", ""] as React.ReactNode[]] : []),
      ]} />
      {run.error ? <p className="my-1.5 text-sm text-muted-foreground">{run.error}</p> : null}
      <p className="my-1.5 text-sm text-muted-foreground">{run.image}{run.sha ? ` · ${run.sha.slice(0, 7)}` : ""}{run.targets.length ? ` · ${run.targets.join(", ")}` : ""}{run.chosenBy ? ` · picked by ${run.chosenBy}` : ""}{run.rejected ? ` · ${run.rejected} pick(s) outside the list dropped` : ""}</p>
      {run.failedTests.length ? <Md head={["Failed test"]} rows={run.failedTests.map((t) => [t])} /> : null}
      {run.output ? <pre className="my-1.5 max-h-64 overflow-auto whitespace-pre-wrap rounded border border-border bg-muted p-2 text-xs">{run.truncated ? "…\n" : ""}{run.output}</pre> : null}
    </details>
  );
};

export const Ring = ({ label, value: raw, invert, loading }: { label: string; value: number; invert?: boolean; loading?: boolean }) => {
  if (loading) {
    return (
      <div className="relative flex size-[78px] sm:size-[88px] flex-col items-center justify-center rounded-full border-[6px] border-neutral-200 bg-white">
        <Loader2 className="size-5 animate-spin text-brand mb-0.5" />
        <span className="relative text-[10px] sm:text-[11px] leading-none text-muted-foreground">{label}</span>
      </div>
    );
  }
  const value = Math.max(0, Math.min(100, Number(raw) || 0));
  const c = { ok: "#15803d", warn: "#b45309", bad: "#b91c1c" }[tone(value, invert)];
  return (
    <div className="relative flex size-[78px] sm:size-[88px] flex-col items-center justify-center rounded-full" style={{ background: `conic-gradient(${c} ${value}%, #e9e9e9 0)` }}>
      <span className="absolute inset-[6px] sm:inset-[7px] rounded-full bg-white" />
      <b className="relative text-lg sm:text-xl">{value}</b>
      <span className="relative text-[10px] sm:text-[11px] leading-none text-muted-foreground">{label}</span>
    </div>
  );
};

function sanitizeSummary(s: string) {
  return String(s || "")
    .replace(/^CodeReviewer\s*\([^)]+\)/i, "CodeOtter")
    .replace(/\s*Calibrated scores and merge gates are evaluated by the System One engine\./i, "")
    .trim();
}

const HOTSPOT_RULES: [string, RegExp][] = [
  ["migrations", /(^|\/)migrations\//i],
  ["auth / security", /auth|acl|permission|middleware|secret|token/i],
  ["payments / money", /payment|invoice|billing|stripe|fee/i],
  ["public API routes", /(^|\/)(api|routes)\//i],
  ["core domain", /\bcore\//],
  ["dependencies", /package\.json|pnpm-lock\.yaml|yarn\.lock|package-lock\.json|go\.sum|Cargo\.lock/],
  ["CI / deploy", /\.github\/|railway\.json|Dockerfile|docker-compose|\.gitlab-ci/],
];

function cleanMermaidText(s: string, max = 42) {
  const clean = String(s || "")
    .replace(/["[\]`<>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export function buildBlastMermaid(r: Review) {
  const { pr: p, blast: b, review: v } = r;
  const files = p.files?.length
    ? p.files
    : (v.walkthrough || []).map((w) => ({ path: w.file, additions: 0, deletions: 0 }));
  const walkMap = new Map<string, string>();
  for (const w of v.walkthrough || []) {
    if (w?.file && w?.change) walkMap.set(w.file, w.change);
  }

  const out: string[] = [
    "flowchart LR",
    "  classDef pr fill:#111c2d,stroke:#38bdf8,stroke-width:2px,color:#f8fafc",
    "  classDef cohort fill:#131b26,stroke:#64748b,stroke-width:1.5px,color:#f1f5f9",
    "  classDef file fill:#0b1017,stroke:#334155,stroke-width:1px,color:#e2e8f0",
    "  classDef hotspot fill:#291507,stroke:#f59e0b,stroke-width:2px,color:#fef3c7",
    "  classDef test fill:#072415,stroke:#22c55e,stroke-width:1.5px,color:#dcfce7",
  ];

  const prHead = cleanMermaidText(p.headRefName || "head", 20);
  const prBase = cleanMermaidText(p.baseRefName || "main", 18);
  out.push(
    `  PR["PR #${p.number}: ${prHead} -> ${prBase}<br/>${p.changedFiles} file(s) (+${p.additions} / -${p.deletions}) · Blast ${b.score}/100"]:::pr`,
  );

  const cohortMap = new Map<string, typeof files>();
  for (const f of files) {
    const parts = f.path.split("/");
    const key = parts.length > 1 ? parts.slice(0, Math.min(2, parts.length - 1)).join("/") : "(root)";
    cohortMap.set(key, [...(cohortMap.get(key) || []), f]);
  }

  const cohortEntries = [...cohortMap.entries()].slice(0, 6);
  const cohortNodeIds = new Map<string, string>();

  cohortEntries.forEach(([cohortKey, cFiles], cIdx) => {
    const cid = `C${cIdx}`;
    cohortNodeIds.set(cohortKey, cid);
    const add = cFiles.reduce((n, f) => n + (f.additions || 0), 0);
    const del = cFiles.reduce((n, f) => n + (f.deletions || 0), 0);
    out.push(`  ${cid}["${cleanMermaidText(cohortKey, 26)} (${cFiles.length})<br/>+${add} / -${del}"]:::cohort`);
    out.push(`  PR --> ${cid}`);
  });

  let fileCounter = 0;
  const maxFilesShown = 8;
  const hotspotLinks = new Map<string, Set<string>>();
  for (const h of b.hotspots || []) hotspotLinks.set(h, new Set());

  cohortEntries.forEach(([cohortKey, cFiles]) => {
    const cid = cohortNodeIds.get(cohortKey)!;
    for (const f of cFiles) {
      for (const [hName, re] of HOTSPOT_RULES) {
        if (re.test(f.path)) {
          if (!hotspotLinks.has(hName)) hotspotLinks.set(hName, new Set());
          hotspotLinks.get(hName)!.add(cid);
        }
      }
      if (fileCounter >= maxFilesShown) continue;
      const fid = `F${fileCounter++}`;
      const base = f.path.split("/").pop() || f.path;
      const isTest = /test|spec|__tests__/i.test(f.path);
      const wChange = walkMap.get(f.path);
      const summaryBit = wChange ? ` · ${cleanMermaidText(wChange, 22)}` : "";
      const role = isTest ? "test" : "file";
      const prefix = isTest ? "🧪 " : "";
      out.push(
        `  ${fid}["${prefix}${cleanMermaidText(base, 24)}<br/>+${f.additions} / -${f.deletions}${summaryBit}"]:::${role}`,
      );
      out.push(`  ${cid} --> ${fid}`);
    }
  });

  if (files.length > maxFilesShown) {
    const rem = files.length - maxFilesShown;
    out.push(`  FMORE["+${rem} more modified file(s)<br/>In ${cohortMap.size} cohort(s)"]:::file`);
    out.push(`  ${cohortNodeIds.values().next().value || "PR"} --> FMORE`);
  }

  let hIdx = 0;
  for (const [hName, fromIds] of hotspotLinks.entries()) {
    const hid = `H${hIdx++}`;
    out.push(`  ${hid}["⚠️ Hotspot: ${cleanMermaidText(hName, 24)}<br/>Blast radius impact"]:::hotspot`);
    if (fromIds.size) {
      for (const src of fromIds) out.push(`  ${src} -.-> ${hid}`);
    } else {
      out.push(`  PR -.-> ${hid}`);
    }
  }

  const testCount = b.testFiles ?? files.filter((f) => /test|spec|__tests__/i.test(f.path)).length;
  if (testCount > 0) {
    out.push(`  TVERIFY["🧪 ${testCount} Test File(s)<br/>Verifying cohort changes"]:::test`);
    const firstCohort = cohortNodeIds.values().next().value || "PR";
    out.push(`  ${firstCohort} --> TVERIFY`);
  } else {
    out.push(`  TNONE["⚠️ 0 Test Files<br/>No test coverage in diff"]:::hotspot`);
    out.push(`  PR -.-> TNONE`);
  }

  if (r.outsideDiffImpact?.callers?.length) {
    out.push("  classDef outside fill:#261205,stroke:#ea580c,stroke-width:1.5px,color:#ffedd5");
    const topCallers = r.outsideDiffImpact.callers.slice(0, 4);
    topCallers.forEach((c, idx) => {
      const ocid = `OC${idx}`;
      const baseFile = c.file.split("/").pop() || c.file;
      out.push(`  ${ocid}["🌐 Outside: ${cleanMermaidText(baseFile, 18)}:${c.line}<br/>calls ${cleanMermaidText(c.symbol, 16)}()"]:::outside`);
      const firstCohort = cohortNodeIds.values().next().value || "PR";
      out.push(`  ${firstCohort} -.->|calls ${cleanMermaidText(c.symbol, 14)}| ${ocid}`);
    });
  }

  // callers in related repositories: outside-repository nodes labelled with their repository
  const related = r.outsideDiffImpact?.relatedCallers ?? [];
  const hidden = r.outsideDiffImpact?.relatedHidden ?? 0;
  if (related.length || hidden) {
    out.push("  classDef related fill:#1e1033,stroke:#a855f7,stroke-width:1.5px,color:#f3e8ff");
    related.slice(0, 6).forEach((c, idx) => {
      const base = c.file.split("/").pop() || c.file;
      out.push(`  RC${idx}["🔗 ${cleanMermaidText(repoLabel(c.repo || ""), 26)}<br/>${cleanMermaidText(base, 18)}${c.line ? `:${c.line}` : ""} uses ${cleanMermaidText(c.symbol, 16)}"]:::related`);
      out.push(`  PR -.->|${cleanMermaidText(c.symbol, 14)}| RC${idx}`);
    });
    if (hidden) {
      out.push(`  RCH["🔗 ${hidden} usage(s) in repositories not assigned to you"]:::related`);
      out.push("  PR -.-> RCH");
    }
  }

  return out.join("\n");
}

const RELATED_TONE = { ok: "ok", unsupported: "muted", failed: "bad", timeout: "warn", skipped: "muted" } as const;
const RELATED_TEXT = { ok: "Searched", unsupported: "No code search", failed: "Failed", timeout: "Timed out", skipped: "Skipped" } as const;
// Related repositories searched for usages of the changed symbols: one row per repository, then the usages found.
// The server already dropped repositories this viewer cannot see; only their count arrives.
export function RelatedRepos({ o }: { o: Review["outsideDiffImpact"] }) {
  const repos = o?.related ?? [];
  const usages = o?.relatedCallers ?? [];
  const hidden = o?.relatedHidden ?? 0;
  if (!repos.length && !hidden) return null;
  return (
    <div className="mt-3 space-y-2">
      <div className="text-sm font-semibold">Related repositories</div>
      {repos.length ? (
        <DataTable
          columns={[{ key: "repo", label: "Repository" }, { key: "status", label: "Status" }, { key: "usages", label: "Usages", align: "right" }]}
          rows={repos.map((x) => ({ id: x.repo, cells: { repo: repoLabel(x.repo), status: <Badge tone={RELATED_TONE[x.status]} title={x.error}>{RELATED_TEXT[x.status]}</Badge>, usages: x.callers } }))}
        />
      ) : null}
      {usages.length ? (
        <DataTable
          columns={[{ key: "repo", label: "Repository" }, { key: "file", label: "File" }, { key: "symbol", label: "Symbol" }, { key: "snippet", label: "Usage" }]}
          rows={usages.map((c, i) => ({ id: String(i), cells: { repo: repoLabel(c.repo || ""), file: <code>{c.file}{c.line ? `:${c.line}` : ""}</code>, symbol: <code>{c.symbol}</code>, snippet: <code className="text-xs">{c.snippet}</code> } }))}
        />
      ) : null}
      {hidden ? <Badge tone="muted">{hidden} usage(s) in repositories not assigned to you</Badge> : null}
    </div>
  );
}

// A finding in full: the explanation, the code it points at and the suggested replacement.
function FindingBody({ f }: { f: Finding }) {
  const [text, ...hunk] = (f.detail || "").split("\n\n@@");
  return (
    <>
      {text.trim() && <MarkdownView content={text.trim()} variant="light" className="text-[13px] text-muted-foreground" />}
      {hunk.length ? (
        <details className="text-xs"><summary className="cursor-pointer text-muted-foreground">Code</summary>
          <pre className="mt-1 max-h-64 overflow-auto rounded border border-border bg-muted p-2">{`@@${hunk.join("\n\n@@")}`}</pre>
        </details>
      ) : null}
      {f.suggestion && <pre className="overflow-x-auto rounded border border-emerald-200 bg-emerald-50/70 px-2 py-1 font-mono text-[11.5px] text-emerald-900">{f.suggestion}</pre>}
    </>
  );
}

const NO_ENTRIES: AgentEntry[] = [];
export function ReviewPage({ forgeUrls = {}, org = "", pr, repo: repoHint, force, onDone }: { forgeUrls?: Record<string, string>; org?: string; pr: string; repo: string; force: string; onDone: () => void }) {
  const [r, setR] = useState<Review | null>(null);
  const [err, setErr] = useState("");
  const [descExpanded, setDescExpanded] = useState(false);
  const [rerunReq, setRerunReq] = useState<{ id: number; part: "scores" | "llm" | "all" } | null>(null);
  const [dismissingKey, setDismissingKey] = useState<string>("");
  const [learningNotice, setLearningNotice] = useState<string>("");
  const [copiedFixKey, setCopiedFixKey] = useState<string>("");
  const [postingSuggestionKey, setPostingSuggestionKey] = useState<string>("");
  const [fixPr, setFixPr] = useState<{ busy: boolean; url: string }>({ busy: false, url: "" });
  const [postedSuggestionKeys, setPostedSuggestionKeys] = useState<Record<string, boolean>>({});
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const running = !!r?.pending && !err;
  const streamed = useAgentStream(`/api/review-stream?org=${encodeURIComponent(org)}&pr=${encodeURIComponent(pr)}${repoHint ? `&repo=${encodeURIComponent(repoHint)}` : ""}`, running);
  const entries = !r?.pending && r?.transcript ? r.transcript : streamed.length ? streamed : (r?.transcript ?? NO_ENTRIES);
  const terminalScrollRef = useRef<HTMLDivElement>(null);
  const userScrolledUpRef = useRef(false);

  const scrollToBottom = (smooth = true) => {
    userScrolledUpRef.current = false;
    setShowScrollBottom(false);
    if (terminalScrollRef.current) {
      terminalScrollRef.current.scrollTo({
        top: terminalScrollRef.current.scrollHeight,
        behavior: smooth ? "smooth" : "auto",
      });
    }
  };

  const handleTerminalScroll = () => {
    const el = terminalScrollRef.current;
    if (!el) return;
    const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isUp = distanceToBottom > 48;
    userScrolledUpRef.current = isUp;
    setShowScrollBottom(isUp);
  };

  useEffect(() => {
    if (!userScrolledUpRef.current && terminalScrollRef.current) {
      terminalScrollRef.current.scrollTop = terminalScrollRef.current.scrollHeight;
    }
  }, [entries]);

  useEffect(() => {
    setR(null);
    setErr("");
    setDescExpanded(false);
    setRerunReq(null);
    setDismissingKey("");
    setLearningNotice("");
    setCopiedFixKey("");
    setPostingSuggestionKey("");
    setPostedSuggestionKeys({});
    setShowScrollBottom(false);
    userScrolledUpRef.current = false;
  }, [pr, repoHint, rerunReq]);
  // An organization change (reconciliation from the PR's owner) refetches the same review; keep what is on screen, drop only a stale error.
  useEffect(() => { setErr(""); }, [org]);

  // `force` is consumed once: the URL is cleaned after the forced request but the prop keeps its value until the next navigation,
  // and a later dependency change (e.g. org reconciliation) must not start a second model run.
  const forceRef = useRef(force);
  useEffect(() => { forceRef.current = force; }, [force]);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const plain = `/review?pr=${encodeURIComponent(pr)}${repoHint ? `&repo=${encodeURIComponent(repoHint)}` : ""}`;
    const poll = async (isFirst: boolean) => {
      try {
        const forced = isFirst && !!forceRef.current;
        if (forced) forceRef.current = "";
        const useForce = forced || (isFirst && !!rerunReq);
        const partParam = isFirst && rerunReq && rerunReq.part !== "all" ? `&part=${rerunReq.part}` : "";
        const res = await fetch(`/api/score?org=${encodeURIComponent(org)}&pr=${encodeURIComponent(pr)}${repoHint ? `&repo=${encodeURIComponent(repoHint)}` : ""}${useForce ? "&force=1" : ""}${partParam}&async=1`);
        const d = await res.json().catch(() => ({ error: `${res.status}` }));
        if (!res.ok || d.error) throw new Error(d.error || `${res.status}`);
        if (!alive) return;
        setR((prev) => {
          if (!prev) return d;
          const hasScores = (s?: Record<string, number>) => !!s && Object.values(s).some((v) => Number(v) > 0);
          if (!hasScores(d.review?.scores) && hasScores(prev.review?.scores)) {
            return {
              ...d,
              blast: d.blast?.score ? d.blast : prev.blast,
              gates: d.gates?.length ? d.gates : prev.gates,
              review: { ...d.review, scores: prev.review.scores },
            };
          }
          return d;
        });
        if (forced) history.replaceState(null, "", plain);
        if (d.pending) {
          timer = setTimeout(() => poll(false), 1000);
        } else {
          onDone();
        }
      } catch (e) {
        if (alive) setErr((e as Error).message);
      }
    };
    poll(true);
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [pr, repoHint, force, rerunReq, org]);

  useEffect(() => {
    if (!r) {
      const prNum = pr.split("/").pop() || pr;
      updateSeo({
        title: `PR #${prNum} Review · CodeOtter`,
        description: `Reviewing pull request #${prNum} on CodeOtter.`,
      });
      return;
    }
    const { pr: p, blast: b, review: v } = r;
    const repoName = repoLabel(repoFromUrl(p.url, forgeUrls));
    const [vl] = VERDICT[v.verdict] ?? VERDICT.comment;
    const cleanSum = sanitizeSummary(v.summary);
    updateSeo({
      title: `PR #${p.number}: ${p.title} (${repoName}) · CodeOtter`,
      description: `Verdict: ${vl} · Quality ${v.scores?.quality ?? 0}/100 · Blast Radius ${b.score}/100 · ${p.changedFiles} files (+${p.additions}/-${p.deletions})${cleanSum ? ` — ${cleanSum}` : ""}`,
      image: `${location.origin}/og.svg?pr=${encodeURIComponent(p.url)}`,
      type: "article",
    });
  }, [r, pr, forgeUrls]);

  if (err) return (
    <div className="space-y-5">
      <pre className="whitespace-pre-wrap rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800">{err}</pre>
      {entries.length ? <div className="rounded-[10px] border border-border bg-[#0d1117] p-5"><AgentTranscript entries={entries} running={false} /></div> : null}
    </div>
  );
  if (!r) return <ReviewSkeleton note="Loading pull request metadata…" />;

  const { pr: p, blast: b, review: v0, pending } = r;
  const v = { ...v0, findings: Array.isArray(v0.findings) ? v0.findings : [], walkthrough: Array.isArray(v0.walkthrough) ? v0.walkthrough.filter((w) => w && typeof w.file === "string") : [], scores: Object.assign({ quality: 0, correctness_risk: 0, test_coverage: 0, readability: 0, pr_hygiene: 0 }, v0.scores ?? {}) };
  const [vl, vt] = VERDICT[v.verdict] ?? VERDICT.comment;
  const e = effort(b.score, b.lines);
  const repo = repoFromUrl(p.url, forgeUrls);
  const walkthroughList = v.walkthrough.length
    ? v.walkthrough
    : pending?.narrative
      ? p.files.map((f) => ({ file: f.path, change: "" }))
      : [];
  const cohorts = new Map<string, typeof walkthroughList>();
  for (const w of walkthroughList) {
    const k = w.file.split("/").slice(0, 3).join("/");
    cohorts.set(k, [...(cohorts.get(k) ?? []), w]);
  }
  // A failed custom "block" check fails; any other failed check warns.
  const check = (ok: boolean, block = false) => <Badge tone={ok ? "ok" : block ? "bad" : "warn"}>{ok ? "Passed" : block ? "Failed" : "Warning"}</Badge>;
  const isScoreLoading = (key: string) => !!(pending?.scores && pending?.readyScores?.[key] === undefined);
  const prCommits = r.gitHistory?.prCommits ?? [];
  const bodyText = (p.body || "").trim();
  const isLongDesc = bodyText.length > 240 || bodyText.split("\n").length > 4;
  const activeFindings = v.findings.filter((f) => !f.dismissed);
  const activeLearnings = r.learnings ?? [];

  const handleDismissFinding = async (f: Finding, idx: number) => {
    const fKey = `${idx}:${f.file}:${f.title}`;
    setDismissingKey(fKey);
    setLearningNotice("");
    const rule = `[${f.file}] Ignore pattern: ${f.title || (f.detail || "").split("\n")[0].slice(0, 80)}`;
    try {
      const res = await fetch(`/api/learnings?org=${encodeURIComponent(org)}`,  {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          prUrl: p.url,
          repo,
          file: f.file,
          title: f.title,
          detail: f.detail,
          rule,
        }),
      });
      const d = await res.json().catch(() => ({ error: `${res.status}` }));
      if (!res.ok || d.error) throw new Error(d.error || `${res.status}`);
      setR((prev) => {
        if (!prev) return prev;
        const nextFindings = (prev.review.findings || []).map((item, i) =>
          i === idx || (item.file === f.file && item.title === f.title && !item.dismissed)
            ? { ...item, dismissed: true }
            : item,
        );
        return {
          ...prev,
          learnings: Array.isArray(d.learnings) ? d.learnings : [...(prev.learnings || []), rule],
          review: {
            ...prev.review,
            findings: nextFindings,
          },
        };
      });
      setLearningNotice(`Saved rule to ${repo}: ${rule}`);
    } catch (e) {
      setLearningNotice(`Could not save learning: ${(e as Error).message}`);
    } finally {
      setDismissingKey("");
    }
  };

  const handleCopySuggestion = (fKey: string, suggestion: string) => {
    try {
      navigator.clipboard?.writeText(suggestion);
      setCopiedFixKey(fKey);
      setTimeout(() => setCopiedFixKey((cur) => (cur === fKey ? "" : cur)), 1800);
    } catch {}
  };

  const handlePostSuggestion = async (f: Finding, idx: number) => {
    const fKey = `${idx}:${f.file}:${f.title}`;
    setPostingSuggestionKey(fKey);
    setLearningNotice("");
    try {
      const res = await fetch(`/api/review-suggestions?org=${encodeURIComponent(org)}`,  {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          prUrl: p.url,
          repo,
          findingIdx: idx,
          file: f.file,
          line: f.line,
          severity: f.severity,
          title: f.title,
          detail: f.detail,
          suggestion: f.suggestion,
        }),
      });
      const d = await res.json().catch(() => ({ error: `${res.status}` }));
      if (!res.ok || d.error) throw new Error(d.error || `${res.status}`);
      setPostedSuggestionKeys((prev) => ({ ...prev, [fKey]: true }));
      const lineTag = f.line ? `:L${f.line}` : "";
      setLearningNotice(`Posted inline committable suggestion for ${f.file}${lineTag} to PR #${p.number}.`);
    } catch (e) {
      setLearningNotice(`Could not post inline suggestion: ${(e as Error).message}`);
    } finally {
      setPostingSuggestionKey("");
    }
  };

  const handleOpenFixPr = async () => {
    setFixPr({ busy: true, url: "" });
    setLearningNotice("");
    try {
      const res = await fetch(`/api/fix-stacked?org=${encodeURIComponent(org)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prUrl: p.url }),
      });
      const d = await res.json().catch(() => ({ error: `${res.status}` }));
      if (!res.ok || d.error) throw new Error(d.error || `${res.status}`);
      setFixPr({ busy: false, url: String(d.url || "") });
      setLearningNotice(`${d.updated ? "Updated" : "Opened"} fix PR with ${d.applied} fix${d.applied === 1 ? "" : "es"}${d.skipped ? `, ${d.skipped} skipped` : ""}.`);
    } catch (e) {
      setFixPr({ busy: false, url: "" });
      setLearningNotice(`Could not open fix PR: ${(e as Error).message}`);
    }
  };

  const reviewedSha = (r.headSha || p.headSha || prCommits.at(-1)?.sha || "").slice(0, 7);

  return (
    <div className="space-y-5">
      <div>
        <h3 className="mb-2 text-lg font-semibold flex items-center gap-2 flex-wrap">
          <span>#{p.number} {p.title}</span>
          {pending?.narrative && pending?.scores ? (
            <Pill><span className="inline-flex items-center gap-1.5"><Loader2 className="size-3 animate-spin text-brand" /> Reviewing in progress…</span></Pill>
          ) : (
            <Pill tone={vt}>{vl}</Pill>
          )}
        </h3>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm text-muted-foreground">
          <span>{repoLabel(repo)} · {p.author.login} wants to merge <InlineCode>{p.headRefName}</InlineCode> into <InlineCode>{p.baseRefName}</InlineCode></span>
          <span>· {p.changedFiles} files changed <span className="text-green-700">+{p.additions}</span> <span className="text-red-700">-{p.deletions}</span></span>
          {r.incremental ? (
            <Badge tone="ok">
              <span>
                ⚡ Incremental delta: <code className="font-mono">{r.incremental.prevSha.slice(0, 7)}</code> → <code className="font-mono">{r.incremental.headSha.slice(0, 7)}</code> ({r.incremental.newCommits.length} new commit{r.incremental.newCommits.length === 1 ? "" : "s"}){r.incremental.resolvedFindings?.length ? ` · ✅ ${r.incremental.resolvedFindings.length} resolved` : ""}
              </span>
            </Badge>
          ) : reviewedSha ? (
            <Badge>commit <code className="font-mono">{reviewedSha}</code></Badge>
          ) : null}
          {r.guide && (
            <Badge tone="warn"><BookOpen className="size-3" /> Guidelines: {r.guide}</Badge>
          )}
          {!!r.rulesFromHead?.files.length && (
            <Badge tone="info" title={r.rulesFromHead.ignored.length ? `Ignored from head, base applies: ${r.rulesFromHead.ignored.join(", ")}` : undefined}>
              rules from head <code className="font-mono">{r.rulesFromHead.ref.slice(0, 7)}</code>: {r.rulesFromHead.files.join(", ")}
            </Badge>
          )}
          {activeLearnings.length > 0 && (
            <Badge tone="accent" title={activeLearnings.join("\n")}>🧠 {activeLearnings.length} team learning{activeLearnings.length === 1 ? "" : "s"} active</Badge>
          )}
          {prCommits.length > 0 && (
            <Badge><GitCommitHorizontal className="size-3" /> {prCommits.length} commit{prCommits.length === 1 ? "" : "s"} in PR</Badge>
          )}
          {(r.linkedIssues ?? []).map((iss) => (
            <a
              key={`${iss.repo || repo}#${iss.key || iss.number}`}
              href={iss.url}
              target="_blank"
              rel="noreferrer"
              title={`${iss.key || `#${iss.number}`} ${iss.title}${iss.body ? `\n\n${iss.body.slice(0, 300)}` : ""}`}
              className="hover:underline"
            >
              <Badge tone="info"><span>{iss.key || `#${iss.number}`}</span><span className="max-w-[220px] truncate">{iss.title}</span></Badge>
            </a>
          ))}
          <button
            type="button"
            disabled={!!(pending?.scores || pending?.narrative)}
            onClick={() => {
              userScrolledUpRef.current = false;
              setShowScrollBottom(false);
              setRerunReq({ id: Date.now(), part: "all" });
            }}
            title="Re-run incremental delta review against latest PR commits"
            className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-background px-2 text-xs font-medium shadow-xs hover:bg-accent disabled:opacity-50"
          >
            <RotateCw className={`size-3 ${pending?.scores || pending?.narrative ? "animate-spin text-brand" : ""}`} />
            <span>Re-run delta review</span>
          </button>
        </div>

        {bodyText && (
          <div className="mt-3 rounded-[10px] border border-border bg-neutral-50/60 px-4 py-3 text-sm">
            <div className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Description</div>
            <div className={!descExpanded && isLongDesc ? "relative max-h-24 overflow-hidden" : ""}>
              <MarkdownView content={bodyText} variant="light" />
              {!descExpanded && isLongDesc && (
                <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-[#fafafa] to-transparent" />
              )}
            </div>
            {isLongDesc && (
              <button
                type="button"
                onClick={() => setDescExpanded((x) => !x)}
                className="mt-1.5 inline-flex items-center gap-1 text-xs font-semibold text-brand hover:underline"
              >
                {descExpanded ? "Show less" : "Read more"}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Changes File Tree (Animate UI Radix Files) */}
      <div>
        <H4>Changes ({p.changedFiles} {p.changedFiles === 1 ? "file" : "files"})</H4>
        <div className="my-1.5 rounded-[10px] border border-border bg-white">
          <Files defaultOpen={[]}>
            {[...cohorts].map(([k, ws]) => (
              <FolderItem key={k} value={k}>
                <FolderTrigger className="font-semibold text-neutral-800">
                  {k} <span className="ml-1.5 text-xs font-normal text-muted-foreground">({ws.length} {ws.length === 1 ? "file" : "files"})</span>
                </FolderTrigger>
                <FolderContent>
                  <SubFiles>
                    {ws.map((w) => {
                      const pf = p.files.find((f) => f.path === w.file);
                      const gitStatus = pf ? (pf.deletions === 0 && pf.additions > 0 ? "untracked" : pf.additions === 0 && pf.deletions > 0 ? "deleted" : "modified") : "modified";
                      return (
                        <FileItem key={w.file} gitStatus={gitStatus} className="flex flex-wrap items-center justify-between gap-2">
                          <span className="min-w-0 break-all font-mono text-[13px] text-neutral-900 sm:break-normal">
                            {w.file.split("/").pop()}
                            {pf && (
                              <span className="ml-2 font-sans text-xs">
                                <span className="text-green-700">+{pf.additions}</span> <span className="text-red-700">-{pf.deletions}</span>
                              </span>
                            )}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            {pending?.narrative && !v.walkthrough.length ? <InlineLoader text="Summarizing…" /> : w.change}
                          </span>
                        </FileItem>
                      );
                    })}
                  </SubFiles>
                </FolderContent>
              </FolderItem>
            ))}
          </Files>
        </div>
      </div>

      {(sanitizeSummary(v.summary) || pending?.narrative) && (
        <div>
          <H4>Summary</H4>
          {sanitizeSummary(v.summary) ? <MarkdownView content={sanitizeSummary(v.summary)} variant="light" /> : <InlineLoader text="Reviewing…" />}
          {r.incremental?.resolvedFindings?.length ? (
            <ul className="mt-2 space-y-1 text-sm text-muted-foreground">
              {r.incremental.resolvedFindings.map((f, i) => <li key={i}><Badge tone="ok">Resolved</Badge> <InlineCode>{f.file}</InlineCode> {f.title}</li>)}
            </ul>
          ) : null}
        </div>
      )}

      {/* Actionable Findings & Learnings Interactive Bar */}
      {(v.findings.length > 0 || activeLearnings.length > 0) && (
        <div className="rounded-[10px] border border-border bg-white overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-[#efefef] px-4 py-2.5 text-sm">
            <div className="flex items-center gap-2">
              <span aria-hidden="true">🧠</span>
              <b className="font-semibold text-neutral-900">Actionable Findings & Team Learnings</b>
              <Badge>{activeFindings.length} active finding{activeFindings.length === 1 ? "" : "s"}</Badge>
              {activeLearnings.length > 0 && (
                <Badge tone="accent">{activeLearnings.length} persistent rule{activeLearnings.length === 1 ? "" : "s"}</Badge>
              )}
            </div>
            <div className="flex items-center gap-3">
              <button
                type="button"
                disabled={!r.agentPrompts?.all}
                onClick={() => handleCopySuggestion("prompt:all", r.agentPrompts!.all)}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-neutral-800 hover:bg-accent disabled:opacity-50"
              >
                <span>{copiedFixKey === "prompt:all" ? "✓ Copied prompt" : "Copy prompt for all"}</span>
              </button>
              <button
                type="button"
                disabled={fixPr.busy || !activeFindings.some((f) => f.suggestion && f.line && f.severity !== "nit")}
                onClick={handleOpenFixPr}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-neutral-800 hover:bg-accent disabled:opacity-50"
              >
                {fixPr.busy && <Loader2 className="size-3 animate-spin" />}
                <span>Open fix PR</span>
              </button>
              {fixPr.url && fixPr.url.startsWith("https://") && (
                <a href={fixPr.url} target="_blank" rel="noreferrer" className="text-xs font-medium text-brand hover:underline">Fix PR →</a>
              )}
              <a href="/settings/repos" className="text-xs font-medium text-brand hover:underline">
                Manage rules in Settings →
              </a>
            </div>
          </div>

          {learningNotice && (
            <div className="border-b border-purple-200 bg-purple-50/70 px-4 py-2 text-xs text-purple-900">
              {learningNotice}
            </div>
          )}

          {activeFindings.length > 0 ? (
            <ul className="divide-y divide-border">
              {v.findings.map((f, idx) => {
                if (f.dismissed) return null;
                const fKey = `${idx}:${f.file}:${f.title}`;
                const busy = dismissingKey === fKey;
                const postingSug = postingSuggestionKey === fKey;
                const postedSug = !!postedSuggestionKeys[fKey];
                const copiedFix = copiedFixKey === fKey;
                const fixPrompt = r.agentPrompts?.findings?.[idx] || "";
                const sevTone = f.severity === "high" ? "bad" : f.severity === "medium" ? "warn" : f.severity === "low" ? "info" : "muted";
                return (
                  <li key={fKey} className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 px-4 py-2.5 text-sm">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge tone={sevTone} className="uppercase">{f.severity}</Badge>
                        <InlineCode>{f.file}</InlineCode>
                        {f.line ? (
                          <Badge tone="ok" mono>L{f.line}</Badge>
                        ) : null}
                        {f.analyzer ? <Badge tone="accent" mono>{f.analyzer}</Badge> : null}
                        {typeof f.confidence === "number" ? (
                          <Badge mono title="Self-check score">{Math.round(f.confidence * 10)}/10</Badge>
                        ) : null}
                        <span className="font-medium text-neutral-900">{f.title}</span>
                      </div>
                      <FindingBody f={f} />
                    </div>
                    <div className="shrink-0 flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={!fixPrompt}
                        onClick={() => handleCopySuggestion(`prompt:${fKey}`, fixPrompt)}
                        className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-neutral-800 hover:bg-accent disabled:opacity-50"
                      >
                        <span>{copiedFixKey === `prompt:${fKey}` ? "✓ Copied prompt" : "Copy fix prompt"}</span>
                      </button>
                      {f.suggestion && (
                        <button
                          type="button"
                          onClick={() => handleCopySuggestion(fKey, f.suggestion!)}
                          className="inline-flex items-center gap-1 rounded-md border border-emerald-300 bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-900 hover:bg-emerald-100"
                        >
                          <span>{copiedFix ? "✓ Copied fix" : "Copy fix"}</span>
                        </button>
                      )}
                      {(f.suggestion || f.file) && (
                        <button
                          type="button"
                          disabled={postingSug || postedSug}
                          onClick={() => handlePostSuggestion(f, idx)}
                          className="inline-flex items-center gap-1 rounded-md border border-sky-300 bg-sky-50 px-2.5 py-1 text-xs font-medium text-sky-900 hover:bg-sky-100 disabled:opacity-60"
                        >
                          {postingSug ? (
                            <>
                              <Loader2 className="size-3 animate-spin text-sky-700" />
                              <span>Posting to PR…</span>
                            </>
                          ) : postedSug ? (
                            <span>✓ Posted to PR</span>
                          ) : (
                            <span>Post inline suggestion</span>
                          )}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleDismissFinding(f, idx)}
                        className="inline-flex items-center gap-1.5 rounded-md border border-border bg-neutral-50 px-2.5 py-1 text-xs font-medium text-neutral-800 hover:bg-purple-50 hover:border-purple-300 hover:text-purple-900 disabled:opacity-50"
                      >
                        {busy ? (
                          <>
                            <Loader2 className="size-3 animate-spin text-brand" />
                            <span>Saving rule…</span>
                          </>
                        ) : (
                          <>
                            <span>Dismiss & remember rule</span>
                          </>
                        )}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="px-4 py-2.5 text-xs text-muted-foreground">
              All findings in this review have been addressed or dismissed as persistent team learnings.
            </div>
          )}

          {activeLearnings.length > 0 && (
            <details className="border-t border-border bg-neutral-50/60 px-4 py-2 text-xs">
              <summary className="cursor-pointer font-medium text-neutral-700">
                Enforced repository learnings ({activeLearnings.length})
              </summary>
              <ul className="mt-1.5 space-y-1 pl-4 list-disc text-muted-foreground font-mono">
                {activeLearnings.map((rule, i) => (
                  <li key={`${i}-${rule}`}>{rule}</li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}

      {/* Side-by-side (30% / 70%): CodeOtter · Scores & Merge Gates + CodeOtter AI Review */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[3fr_7fr] items-stretch">
        {/* CodeOtter Scorecard & Pre-Merge Gates (30%) */}
        <div className="min-w-0 h-auto lg:h-[540px] flex flex-col overflow-hidden rounded-[10px] border border-border bg-white">
          <div className="shrink-0 flex items-center justify-between gap-2 border-b border-border bg-[#efefef] px-4 py-2.5 text-sm">
            <div className="flex min-w-0 items-center gap-2">
              <ShieldCheck className="size-4 shrink-0 text-brand" />
              <b className="truncate font-semibold">CodeOtter · Scores & Merge Gates</b>
            </div>
            <button
              type="button"
              onClick={() => setRerunReq({ id: Date.now(), part: "scores" })}
              disabled={!!pending?.scores}
              title="Re-run scores & merge gates"
              aria-label="Re-run scores & merge gates"
              className="-mr-1.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md text-neutral-600 hover:bg-neutral-200/80 hover:text-neutral-900 disabled:opacity-50"
            >
              <RotateCw className={`size-3.5 ${pending?.scores ? "animate-spin text-brand" : ""}`} />
            </button>
          </div>
          <div className="flex-1 min-h-0 lg:overflow-y-auto px-4 py-3.5 text-[15px]">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-1 rounded-md bg-neutral-100/80 px-3 py-1.5 text-xs text-muted-foreground">
              <span>Review effort</span>
              {isScoreLoading("blast_radius") && r.engines?.s1 ? (
                <span className="font-medium text-neutral-800">Calculating effort…</span>
              ) : (
                <span className="inline-flex items-center gap-2"><Badge tone={effortTone(e.n)} title={e.label}>{e.n}/5</Badge><span className="text-neutral-700">~{e.mins} min</span></span>
              )}
            </div>
            <div className="my-1.5 grid grid-cols-3 gap-x-2 gap-y-3.5 justify-items-center">
              <Ring label="Quality" value={v.scores.quality} loading={isScoreLoading("quality")} />
              <Ring label="Blast radius" value={b.score} invert loading={isScoreLoading("blast_radius")} />
              <Ring label="Risk" value={v.scores.correctness_risk} invert loading={isScoreLoading("correctness_risk")} />
              <Ring label="Tests" value={v.scores.test_coverage} loading={isScoreLoading("test_coverage")} />
              <Ring label="Readability" value={v.scores.readability} loading={isScoreLoading("readability")} />
              <Ring label="PR hygiene" value={v.scores.pr_hygiene} loading={isScoreLoading("pr_hygiene")} />
            </div>
            <details className="my-3"><summary className="cursor-pointer text-sm font-semibold">Blast radius details</summary>
              <p className="my-2 text-sm">
                {b.files} files · {b.lines} lines · {b.dirs} areas · {b.testFiles} test files
                {b.outsideCallers ? ` · 🌐 ${b.outsideCallers} outside caller(s) across ${b.outsideFiles || 1} un-modified file(s)` : ""}
                {b.relatedCallers ? ` · 🔗 ${b.relatedCallers} usage(s) in ${b.relatedRepos || 1} related repositor${b.relatedRepos === 1 ? "y" : "ies"}` : ""}
              </p>
              {b.hotspots.length ? b.hotspots.map((h) => <Badge key={h} tone="warn" className="mr-1.5">{h}</Badge>) : <span className="text-sm text-muted-foreground">No hotspots touched.</span>}
              <RelatedRepos o={r.outsideDiffImpact} />
            </details>
            <details className="my-2.5"><summary className="cursor-pointer text-sm font-semibold">Pre-merge checks</summary>
              <Md head={["Check", "Status"]} rows={[
                ...(r.gates?.length || pending?.gates ? [] : [["Title check", check(v.scores.pr_hygiene >= 60)], ["Description check", check((p.body ?? "").length > 80)]]),
                ["Tests touched", check(b.testFiles > 0)],
                ...(r.linkedIssues?.length && !(r.gates ?? []).some((g) => g.id === "issue_requirements")
                  ? [[
                      "Issue requirements",
                      <>{check(v.verdict !== "request_changes" && v.scores.quality >= 60)} <span className="text-muted-foreground">({r.linkedIssues.map((i) => i.key || `#${i.number}`).join(", ")})</span></>,
                    ] as React.ReactNode[]]
                  : []),
                ...(r.gates ?? []).map((g) => [g, !g.pass ? r.overrides?.find((o) => o.check === g.id) : undefined] as const).map(([g, o]) => [
                  <>{g.label}{g.mode === "block" && <Badge className="ml-1.5">blocking</Badge>}</>,
                  <>{o ? <Badge tone="info" title={`${o.by}: ${o.reason}`}>Overridden by {o.by}</Badge> : check(g.pass, g.mode === "block")} <span className="text-muted-foreground">({Math.round(g.yes * 100)}% yes{g.id === "issue_requirements" && r.linkedIssues?.length ? ` · ${r.linkedIssues.map((i) => i.key || `#${i.number}`).join(", ")}` : ""})</span></>,
                ] as React.ReactNode[]),
                ...(pending?.gates ? [["Merge gates", <InlineLoader key="g" text="Checking policy gates…" />] as React.ReactNode[]] : []),
              ]} />
            </details>
            {r.analyzers?.length ? (
              <details className="my-2.5"><summary className="cursor-pointer text-sm font-semibold">Static analysis</summary>
                <Md head={["Analyzer", "Status", "On changed lines"]} rows={r.analyzers.map((a) => [
                  a.label,
                  <Badge key={a.id} tone={a.status === "ok" ? "ok" : a.status === "unavailable" ? "muted" : "warn"} title={a.error || `${Math.round(a.ms / 100) / 10} s`}>{a.status === "ok" ? "Ran" : a.status === "timeout" ? "Timed out" : a.status === "unavailable" ? "Not installed" : "Failed"}</Badge>,
                  a.status === "ok" ? `${a.kept} of ${a.found}` : <span className="text-muted-foreground">{a.error || ""}</span>,
                ] as React.ReactNode[])} />
              </details>
            ) : null}
            {r.sandbox ? <SandboxSection run={r.sandbox} /> : null}
          </div>
        </div>

        {/* The review agent's run, live while it goes on and replayed afterwards */}
        <AnimateCode
          code={transcriptText(entries)}
          className="relative min-w-0 max-h-[75vh] min-h-[380px] lg:max-h-none lg:h-[540px] flex flex-col overflow-hidden rounded-[10px] border border-border bg-[#0d1117] text-neutral-200 group"
        >
          <CodeHeader
            icon={Sparkles}
            copyButton={!pending?.narrative && !!entries.length}
            action={
              <button
                type="button"
                onClick={() => {
                  userScrolledUpRef.current = false;
                  setShowScrollBottom(false);
                  setRerunReq({ id: Date.now(), part: "llm" });
                }}
                disabled={!!pending?.narrative}
                title="Re-run AI review"
                aria-label="Re-run AI review"
                className="inline-flex size-7 items-center justify-center rounded-md text-neutral-600 hover:bg-neutral-200/80 hover:text-neutral-900 disabled:opacity-50"
              >
                <RotateCw className={`size-3.5 ${pending?.narrative ? "animate-spin text-brand" : ""}`} />
              </button>
            }
            className="shrink-0 h-auto border-b border-border bg-[#efefef] px-4 py-2.5 text-sm text-neutral-900 [&_svg]:size-4 [&_svg]:text-brand [&_button]:text-neutral-600 [&_button:hover]:bg-neutral-200/80"
          >
            <b className="font-semibold text-neutral-900">CodeOtter AI Review</b>
          </CodeHeader>
          <div
            ref={terminalScrollRef}
            onScroll={handleTerminalScroll}
            className="flex-1 min-h-0 overflow-y-auto p-3.5 sm:p-5 bg-[#0d1117]"
          >
            <AgentTranscript entries={entries} running={!!pending?.narrative} />
          </div>
          {showScrollBottom && (
            <button
              type="button"
              onClick={() => scrollToBottom(true)}
              className="absolute bottom-12 right-4 z-20 inline-flex items-center gap-1.5 rounded-full border border-neutral-700 bg-neutral-900/95 px-3 py-1 text-xs font-medium text-amber-400 shadow-xl backdrop-blur transition-all hover:bg-neutral-800 hover:border-neutral-600 active:scale-95"
              aria-label="Scroll to bottom of review"
            >
              <ArrowDown className="size-3.5 text-amber-400 animate-bounce" />
              <span>Scroll to bottom</span>
            </button>
          )}
        </AnimateCode>
      </div>

      {/* Blast radius graph: its own full-width card below the scores and the AI review */}
      <MermaidDiagram code={buildBlastMermaid(r)} isDark={false} className="my-0 rounded-[10px] border-border" />

      <PrTools org={org} prUrl={p.url} />
    </div>
  );
}
