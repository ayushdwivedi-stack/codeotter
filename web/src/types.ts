import type { AgentEntry } from "@/components/agent-transcript";
export type PrFile = { path: string; additions: number; deletions: number };
export type Pr = {
  number: number;
  title: string;
  body: string;
  url: string;
  author: { login: string };
  baseRefName: string;
  headRefName: string;
  headSha?: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  files: PrFile[];
};
export type OpenPr = Pick<Pr, "number" | "title" | "url" | "author" | "additions" | "deletions" | "changedFiles"> & { updatedAt: string };
export type Finding = {
  file: string;
  line?: number;
  severity: "high" | "medium" | "low" | "nit";
  title: string;
  detail: string;
  suggestion?: string;
  dismissed?: boolean;
  confidence?: number;
  analyzer?: string;
};
export type Review = {
  pr: Pr;
  headSha?: string;
  incremental?: {
    prevSha: string;
    headSha: string;
    newCommits: { sha: string; message: string; author?: string }[];
    resolvedFindings?: Finding[];
  };
  blast: { score: number; files: number; lines: number; dirs: number; hotspots: string[]; testFiles: number; outsideCallers?: number; outsideFiles?: number; relatedCallers?: number; relatedRepos?: number; source?: "s1" };
  outsideDiffImpact?: {
    symbols: string[];
    callers: { symbol: string; file: string; line: number; snippet: string }[];
    outsideCallers: number;
    uniqueFiles: number;
    formatted: string;
    // related repositories (Repository settings), already filtered to what this viewer may see
    related?: { repo: string; status: "ok" | "unsupported" | "failed" | "timeout" | "skipped"; callers: number; files: number; cached?: boolean; error?: string }[];
    relatedCallers?: { repo?: string; symbol: string; file: string; line: number; snippet: string }[];
    relatedHidden?: number;
  };
  review: {
    summary: string;
    verdict: "approve" | "comment" | "request_changes";
    scores: { quality: number; correctness_risk: number; test_coverage: number; readability: number; pr_hygiene: number };
    findings: Finding[];
    walkthrough: { file: string; change: string }[];
  };
  model: string;
  guide?: string | null;
  // rule files read from a same-repository head (Repository settings / Rules source: head branch)
  rulesFromHead?: { ref: string; files: string[]; ignored: string[] } | null;
  learnings?: string[];
  linkedIssues?: { number: number; key?: string; repo?: string; title: string; body?: string; state?: string; url: string; labels?: string[] }[];
  gitHistory?: {
    prCommits?: { sha: string; message: string; author?: string }[];
    baseCommits?: { sha: string; message: string; author?: string }[];
  };
  gates?: { id: string; label: string; yes: number; pass: boolean; mode?: "warn" | "block" }[];
  // /override on failing custom checks (core/merge-checks.ts), for the head commit they were given on
  overrides?: { check: string; label: string; by: string; reason: string; at: string; sha: string }[];
  engines?: { llm: string | null; s1: string | null };
  pending?: {
    scores?: boolean;
    readyScores?: Record<string, number>;
    gates?: boolean;
    narrative?: boolean;
  };
  commentsPosted?: string[];
  commentError?: string;
  // self-contained prompts for coding agents: one per finding (by index, empty when dismissed) and one for all open ones
  agentPrompts?: { all: string; findings: string[] };
  analyzers?: { id: string; label: string; status: "ok" | "failed" | "timeout" | "unavailable"; found: number; kept: number; ms: number; error?: string }[];
  // core/sandbox.ts SandboxRun; output is written by the pull request's code
  sandbox?: {
    status: "running" | "passed" | "failed" | "timeout" | "error" | "skipped";
    image: string; sha: string; targets: string[]; rejected: number; chosenBy: string;
    steps: { step: "setup" | "test"; exitCode: number | null; ms: number; network: boolean; timedOut: boolean }[];
    exitCode: number | null; failedTests: string[]; output: string; truncated: boolean; ms: number; error?: string;
  };
  transcript?: AgentEntry[]; // the review agent's run; absent on lists and on reviews from before 0.13
  at: string;
};
export type User = { id: string; name: string; email: string; role: string; avatar: string };
export type Board = { repo: string; repos: string[]; onboardingNeeded?: boolean; forgejoUrl?: string; forgeUrls?: Record<string, string>; model: string; baseUrl: string; store: string; update?: { version: string; url: string } | null; settingsPages: { id: string; title: string; group: "settings" | "admin" | "workspace" | "repo" }[]; reviewed: Review[]; open: OpenPr[]; sla?: { overdue: number; atRisk: number } };

// A pull request URL's repository id, given the configured origins (provider id -> origin). Same rules as repoFromUrl in
// core/forges.ts: owner/name for GitHub, Forgejo, Gitea and Bitbucket; PROJECT/repo for Bitbucket Data Center
// (/projects/P/repos/r/...); org/project/repo for Azure DevOps (/org/project/_git/repo/...); group[/subgroup...]/project
// for GitLab (/group/sub/project/-/merge_requests/...).
export const repoFromUrl = (url: string, origins: Record<string, string> = {}) => {
  try {
    const u = new URL(url);
    const source = Object.keys(origins).find((id) => origins[id] && origins[id] === u.origin);
    if (u.origin !== "https://github.com" && !source) return "";
    const seg = u.pathname.split("/").slice(1);
    if (source === "bitbucketdc") return seg[0] === "projects" && seg[2] === "repos" ? `${source}~${seg[1]}/${seg[3]}` : "";
    if (source === "azure") return seg[2] === "_git" ? `${source}~${[seg[0], seg[1], seg[3]].map(decodeURIComponent).join("/")}` : "";
    if (source === "gitlab") return seg.indexOf("-") >= 2 ? `${source}~${seg.slice(0, seg.indexOf("-")).join("/")}` : "";
    return `${source ? `${source}~` : ""}${seg.slice(0, 2).join("/")}`;
  } catch { return ""; }
};
export const FORGE_LABELS: Record<string, string> = { forgejo: "Forgejo", gitea: "Gitea", bitbucket: "Bitbucket", bitbucketdc: "Bitbucket Data Center", azure: "Azure DevOps", gitlab: "GitLab" };
export const FORGE_PREFIX = /^(forgejo|gitea|bitbucket|bitbucketdc|azure|gitlab)~/;
export const forgeId = (id: string) => FORGE_PREFIX.exec(id)?.[1] || "";
export const forgeLabel = (id: string) => FORGE_LABELS[forgeId(id)] || "GitHub";
export const repoLabel = (id: string) => forgeId(id) ? `${id.replace(FORGE_PREFIX, "")} · ${forgeLabel(id)}` : id;
// Repository ids have two segments, three for Azure DevOps (org/project/repo). A GitLab project sits under nested groups,
// so its length comes from the route: `parts` is the path after /repo/, whose last part may be a view (open, settings).
export const repoSegments = (id: string, parts: string[] = [], known: string[] = []) => {
  if (!id.startsWith("gitlab~")) return id.startsWith("azure~") ? 3 : 2;
  if (known.includes(parts.join("/"))) return parts.length;
  return parts.length > 2 && ["open", "settings"].includes(parts.at(-1) ?? "") ? parts.length - 1 : Math.max(2, parts.length);
};

export const VERDICT = { approve: ["Approved", "ok"], comment: ["Commented", "warn"], request_changes: ["Changes requested", "bad"] } as const;
export const tone = (v: number, invert = false) => {
  const x = invert ? 100 - v : v;
  return x >= 70 ? "ok" : x >= 40 ? "warn" : "bad";
};
export const effort = (score: number, lines: number) => {
  const n = score >= 80 ? 5 : score >= 60 ? 4 : score >= 40 ? 3 : score >= 20 ? 2 : 1;
  return { n, label: ["Trivial", "Simple", "Moderate", "Complex", "Critical"][n - 1], mins: Math.max(5, Math.round(lines / 8 / 5) * 5) };
};
// Badge tone for an effort level: 1-2 green, 3 amber, 4-5 red.
export const effortTone = (n: number) => (n <= 2 ? "ok" : n === 3 ? "warn" : "bad");
