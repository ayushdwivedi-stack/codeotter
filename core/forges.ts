// Git server adapters for everything that is not GitHub (GitHub goes through the gh CLI in server.ts).
// One adapter per API family, each with the same methods, so server.ts never branches on the provider:
//   gitea        Forgejo and Gitea (/api/v1)
//   bitbucket    Bitbucket Cloud (api.bitbucket.org/2.0)
//   bitbucketdc  Bitbucket Data Center (<origin>/rest/api/latest)
//   azure        Azure DevOps Services (dev.azure.com/<org>/<project>/_apis/git)
//   gitlab       GitLab, gitlab.com or self-managed (<origin>/api/v4)
// Repository ids are "<forge>~<native>"; the native part is owner/name, workspace/slug, PROJECT/slug, org/project/repo
// or group[/subgroup...]/project.
// Every method takes the full id and strips the prefix itself. Standard library and fetch only.
//
// Credentials only ever go to the operator-configured origin. Redirects are refused, except the one Bitbucket Cloud
// answers its pull request diff with, which is followed only while it stays on api.bitbucket.org.

import { createHmac, timingSafeEqual } from "node:crypto";
import { guardedFetch } from "./outbound.ts";

// ---------------------------------------------------------------------------------------------------------------------
// Types. The normalized shapes below are what every caller sees; the raw API shapes further down are what each server
// is documented to answer. Server JSON is untrusted: raw fields are optional unless the code already relies on them.
export type ForgeKind = "gitea" | "bitbucket" | "bitbucketdc" | "azure" | "gitlab";
export type ForgeId = "forgejo" | "gitea" | "bitbucket" | "bitbucketdc" | "azure" | "gitlab";
// One git server's settings (config.ts FORGES). `auth` is set by the adapter.
export interface ForgeConfig {
  kind: ForgeKind;
  label: string;
  url: string;
  token: string;
  pb?: string; // PocketBase OAuth2 provider used for sign-in
  signInLabel?: string;
  fixed?: boolean; // one public origin
  user?: string; // Bitbucket Cloud: account email for Basic auth
  orgs?: string[]; // Azure DevOps organizations to read
  auth?: () => string;
}
type AuthedConfig = ForgeConfig & { auth: () => string };
export type HttpError = Error & { status: number };
export interface ApiOptions {
  method?: string;
  body?: unknown;
  as?: "json" | "text" | "buffer";
  follow?: boolean;
  what?: string;
  raw?: boolean; // Forgejo/Gitea: answer as text
}
export interface PrFile { path: string; additions: number; deletions: number }
export interface PrCommit { oid: string; messageHeadline: string; messageBody: string; authors: { login: string }[]; committedDate: string }
export interface PrLabel { name: string }
// The normalized pull request (the shape `gh pr view --json` gives for GitHub).
export interface PullRequest {
  number: number;
  title: string;
  body: string;
  url: string;
  author: { login: string };
  updatedAt: string;
  // when the pull request was opened ("" when the server does not say)
  createdAt?: string;
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  headRepo: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  state: string;
  isDraft: boolean;
  labels: PrLabel[];
  files: PrFile[];
  commits: PrCommit[];
  // Review requests and reviews as far as the server's pull request JSON says (absent: it does not say). `reviewRequests`:
  // requested reviewers (people or teams) who have not reviewed yet; `reviewedBy`: who submitted a review, CodeOtter's
  // own excluded; `firstReviewAt`: the earliest such review. `mergedAt`: on merged pull requests (mergedPrs()).
  reviewRequests?: string[];
  reviewedBy?: string[];
  firstReviewAt?: string;
  mergedAt?: string;
}
interface PullRequestInput {
  number: number;
  title?: string;
  body?: string;
  url: string;
  author?: string;
  updatedAt?: string;
  createdAt?: string;
  baseRefName?: string;
  headRefName?: string;
  headRefOid?: string;
  headRepo: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  state?: string;
  isDraft?: boolean;
  labels?: PrLabel[];
  files?: PrFile[];
  commits?: PrCommit[];
  reviewRequests?: (string | undefined | null)[];
  reviewedBy?: (string | undefined | null)[];
  firstReviewAt?: string;
  mergedAt?: string;
}
// A top-level PR comment: what the marker upsert and the comment commands read.
export interface ForgeComment { id: number | string; body: string; created_at: string; prNumber: number; user: { id: number | string; login: string } }
interface CommentInput { id: number | string; body?: string; created_at?: string; prNumber?: number; userId?: number | string; login?: string }
export interface ForgeUser { id: number | string | undefined; login: string }
export interface ForgeIssue { number: number; title?: string; body?: string; state?: string; url: string; labels: string[] }
export interface BaseCommit { sha: string; message: string; author: string }
// A commit status, in GitHub's terms (state: success | failure | error | pending).
export interface CommitStatus { state: string; context: string; description?: string; target_url?: string }
export interface InlineComment { path: string; line: number; startLine?: number; body: string }
// One comment of an inline review thread (root first). `line` is the new-file line, negative for an old-file line.
// `thread`: the server's id for the conversation when replies address it rather than a comment (GitLab discussions).
// One code search hit in a repository's default branch: a path, the matching line when the server reports it, a snippet.
export interface CodeHit { path: string; line: number; snippet: string }
// `reactions`: thumbs up / down (and equivalents) on the comment, where the list response carries them (GitHub).
export interface ThreadComment { id: number | string; body: string; created_at: string; user: { id: number | string; login: string }; bot: boolean; path: string; line: number; hunk: string; author_association?: string; thread?: string; reactions?: Reactions }
// Reactions on one comment, folded to up / down: 👍 ❤️ 🎉 🚀 count as up, 👎 😕 as down, anything else is ignored.
export interface Reactions { up: number; down: number }
const UP_REACTIONS = new Set(["+1", "thumbsup", "heart", "hooray", "tada", "rocket"]);
const DOWN_REACTIONS = new Set(["-1", "thumbsdown", "confused"]);
// A list of reaction names (Gitea `content`, GitLab award `name`), or GitHub's rollup object { "+1": n, ... }.
export function countReactions(x: unknown): Reactions {
  const out: Reactions = { up: 0, down: 0 };
  const add = (name: unknown, n: number) => {
    const k = String(name ?? "").toLowerCase();
    if (!Number.isSafeInteger(n) || n <= 0) return;
    if (UP_REACTIONS.has(k)) out.up += n;
    else if (DOWN_REACTIONS.has(k)) out.down += n;
  };
  if (Array.isArray(x)) for (const name of x) add(name, 1);
  else if (x && typeof x === "object") for (const [k, v] of Object.entries(x)) add(k, Number(v));
  return out;
}
export type HookHeaders = Record<string, string | undefined>;
export interface HookMeta { event: string; delivery: string; signature: string | undefined }
// `inThread`: the comment was posted in an inline review conversation (a candidate reply under CodeOtter's comment).
export interface RoutedHook { repo: string; pr?: PullRequest; comment?: ForgeComment; inThread?: boolean }
export interface FileDiffInput { oldPath: string; newPath: string; oldText: string | null; newText: string | null; binary?: boolean }
export type DiffOp = ["=" | "+" | "-", string];
// Where a sandbox run (core/sandbox.ts) fetches a pull request's head with git: a URL on this provider's own origin, the
// Authorization header for it (handed to git through its environment only) and the ref.
export interface GitFetch { url: string; header: string; ref: string }
type HeadRef = { headRepo?: string; headRefName?: string };
const basic = (user: string, token: string) => `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}`;
// Bitbucket Cloud and Azure DevOps keep no pull refs: the source branch is fetched, from the fork when there is one. The
// fork must be one of this provider's repositories in its native shape; the branch must be named (sandbox.ts checks it
// is a ref git accepts).
function sourceBranch(id: string, repo: string, head: HeadRef, shape: (native: string) => boolean): { repo: string; ref: string } {
  const from = head.headRepo || repo;
  if (!from.startsWith(`${id}~`) || !shape(native(from))) throw new Error(`Not a head repository on this provider: ${from.slice(0, 120)}`);
  if (!head.headRefName) throw new Error("The pull request names no source branch");
  return { repo: from, ref: `refs/heads/${head.headRefName}` };
}
// One adapter. Payload parameters (`normalize`, `hookBody`, `route`) take untrusted server JSON; each adapter declares
// the raw shape it reads.
export interface Forge {
  id: string;
  kind: ForgeKind;
  api<T = unknown>(path: string, opts?: ApiOptions): Promise<T>;
  list?<T = unknown>(path: string, max?: number): Promise<T[]>;
  normalize(p: unknown, repo: string, files?: PrFile[], commits?: PrCommit[]): PullRequest;
  prUrl(repo: string, n: number): string;
  issueUrl(repo: string, n: number): string;
  repoUrl(repo: string): string;
  fetchSource(repo: string, n: number, head: HeadRef): GitFetch;
  parsePr(u: URL): { native: string; number: number } | null;
  parseRepo(rest: string): string | null;
  test(): Promise<string>;
  me(repo: string): Promise<ForgeUser | null>;
  listRepos(): Promise<string[]>;
  repoExists(repo: string): Promise<boolean>;
  pr(repo: string, n: number): Promise<PullRequest>;
  diff(repo: string, n: number): Promise<string>;
  openPrs(repo: string): Promise<PullRequest[]>;
  // Recently merged pull requests, newest first, from one list request (at most MERGED_MAX): review-time analytics.
  mergedPrs(repo: string): Promise<PullRequest[]>;
  file(repo: string, path: string, ref?: string): Promise<string | null>;
  baseCommits(repo: string, branch: string, n?: number): Promise<BaseCommit[]>;
  compare(repo: string, from: string, to: string): Promise<string>;
  // Code search in one repository's default branch (related-repository context). null: the server has no code search API.
  searchCode(repo: string, term: string, limit?: number): Promise<CodeHit[] | null>;
  // Where to clone a repository's default branch from, on a server without a code search API (core/clones.ts searches it).
  cloneSource?(repo: string): GitFetch;
  issue(repo: string, n: number): Promise<ForgeIssue | null>;
  status(repo: string, sha: string, s: CommitStatus, n?: number): Promise<unknown>;
  comments(repo: string, n: number): Promise<ForgeComment[]>;
  comment(repo: string, n: number, body: string): Promise<unknown>;
  editComment(repo: string, n: number, cid: number | string, body: string): Promise<unknown>;
  inline<C extends InlineComment>(repo: string, n: number, comments: C[], sha?: string): Promise<C[]>;
  // Resolve the still-open inline comments this token wrote whose body `ours` accepts; where the server cannot resolve
  // one, reply `note` instead. Returns how many were resolved or answered.
  resolveInline(repo: string, n: number, ours: (body: string) => boolean, note: string): Promise<number>;
  singleLineSuggestions?: boolean;
  multiLineSuggestions?: boolean;
  setBody(repo: string, n: number, body: string): Promise<unknown>;
  commentsSince(repo: string, since: string): Promise<ForgeComment[]>;
  trusted(repo: string, c: ForgeComment): Promise<boolean>;
  // Whether the comment's author is one of the pull request's requested reviewers (a user, or a member of a requested team
  // where the server can tell). Gates /override (merge-checks.ts); adapters without a reviewer list leave it out.
  requestedReviewer?(repo: string, n: number, c: ForgeComment): Promise<boolean>;
  react(repo: string, c: ForgeComment): Promise<unknown> | null;
  // Inline review threads, each oldest first, and a reply in one. Adapters without thread replies leave them out.
  reviewThreads?(repo: string, n: number): Promise<ThreadComment[][]>;
  replyInThread?(repo: string, n: number, root: ThreadComment, body: string): Promise<unknown>;
  // Reactions on one thread comment, read when learned rules collect signal (only where the server has an API for them).
  reactions?(repo: string, n: number, c: ThreadComment): Promise<Reactions>;
  ensureHook(repo: string, url: string, secret: string): Promise<boolean>;
  removeHook(repo: string, url: string): Promise<void>;
  secretHeader?: string;
  hookMeta(h: HookHeaders): HookMeta;
  hookBody?(x: unknown): { event: string; delivery: string };
  route?(event: string, x: unknown): RoutedHook | null;
  // /fix stacked: a fix branch and pull request.
  stacked: StackedOps;
}
// <stacked-types>
// One file of a fix commit, at its full new text.
export interface FixFile { path: string; content: string }
// An open fix pull request: its number, web URL and head branch.
export interface FixPr { number: number; url: string; branch: string }
export interface FixCommit { branch: string; headSha: string; headBranch: string; files: FixFile[]; message: string }
export interface StackedOps {
  // Whether the PR's head lives in another repository; where it is left out, PullRequest.headRepo says so.
  fork?(repo: string, n: number): Promise<boolean>;
  // The open same-repository pull request into `base` whose head branch starts with `prefix`.
  findFixPr(repo: string, base: string, prefix: string): Promise<FixPr | null>;
  // One commit with `files` on `branch`, made from `headSha` (the branch is created there when it does not exist).
  commit(repo: string, c: FixCommit): Promise<void>;
  openPr(repo: string, o: { branch: string; base: string; title: string; body: string }): Promise<FixPr>;
  editPr(repo: string, n: number, o: { title: string; body: string }): Promise<unknown>;
}
export const FIX_BRANCH_RE = /^codeotter\/fix-[1-9]\d*-[0-9a-f]{7}$/;
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
// </stacked-types>

const enc = encodeURIComponent;
const encPath = (p: string) => String(p).split("/").map(enc).join("/");
const native = (repo: string) => String(repo).replace(/^[a-z]+~/, "");
const lines = (s: string | undefined) => String(s || "").split("\n");
const firstLine = (s: string | undefined) => lines(s)[0] || "";
const restLines = (s: string | undefined) => lines(s).slice(1).join("\n").trim();
const isSha = (s: string) => /^[0-9a-f]{40}$/i.test(String(s || ""));
const iso = (v: string | number | null | undefined) => (v === undefined || v === null || v === "" ? "" : new Date(typeof v === "number" ? v : String(v)).toISOString());
const safeFile = (p: string) => !!p && !String(p).split("/").some((s) => !s || s === "." || s === "..");
// A server date (ISO text or epoch ms) as ISO 8601; "" for anything unreadable rather than a throw.
const when = (v: unknown) => { const d = new Date(typeof v === "number" ? v : String(v ?? "")); return v === undefined || v === null || v === "" || Number.isNaN(d.getTime()) ? "" : d.toISOString(); };
// Thread comments oldest first; ids may be "<thread>:<comment>" (Azure DevOps), compared by their last part.
const byTime = (a: ThreadComment, b: ThreadComment) => a.created_at.localeCompare(b.created_at) || Number(String(a.id).split(":").pop()) - Number(String(b.id).split(":").pop());
// The HTTP status an httpError() carries; anything else has none.
const statusOf = (e: unknown): number | undefined => (typeof e === "object" && e !== null && "status" in e && typeof e.status === "number" ? e.status : undefined);

export function httpError(label: string, method: string, what: string, status: number): HttpError {
  return Object.assign(new Error(`${label} ${method} ${what} failed (${status})`), { status });
}

// fetch with the forge's credentials. `as`: json | text | buffer. `follow`: same-origin redirects allowed (Bitbucket diff).
async function http(f: AuthedConfig, url: string, { method = "GET", body, as = "json", follow = false, what }: ApiOptions = {}): Promise<unknown> {
  const origin = new URL(url).origin;
  let res: Response;
  for (let hop = 0; ; hop++) {
    res = await guardedFetch(`${f.kind}:${origin}`, f.label, url, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
      headers: {
        authorization: f.auth(),
        accept: as === "json" ? "application/json" : "*/*",
        "user-agent": "CodeOtter",
        // fetch names a form's multipart boundary itself
        ...(body !== undefined && !(body instanceof FormData) ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {}),
    });
    if (res.status < 300 || res.status >= 400) break;
    const location = res.headers.get("location");
    const next = location ? new URL(location, url) : null;
    if (!follow || method !== "GET" || hop >= 3 || !next || next.origin !== origin) throw httpError(f.label, method, what || new URL(url).pathname, res.status);
    url = next.href;
  }
  if (!res.ok) throw httpError(f.label, method, what || new URL(url).pathname, res.status);
  // Azure DevOps answers a bad or expired token with 203 and a sign-in page: that is a 401
  if (res.status === 203) throw httpError(f.label, method, what || new URL(url).pathname, 401);
  if (res.status === 204) return null;
  if (as === "text") return res.text();
  if (as === "buffer") return Buffer.from(await res.arrayBuffer());
  const t = await res.text();
  return t ? JSON.parse(t) : null;
}
const orNull = <T>(p: Promise<T>): Promise<T | null> => p.catch((e: unknown) => { if (statusOf(e) === 404) return null; throw e; });

// ---------------------------------------------------------------------------------------------------------------------
// Line diff (Myers) and unified-diff text, for Azure DevOps (no diff endpoint) and Bitbucket Data Center (JSON diffs).
export function diffLines(a: string[], b: string[], maxD = 2000): DiffOp[] {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length, eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const A = a.slice(s, ea), B = b.slice(s, eb);
  const mid = myers(A, B, maxD) || [...A.map((l): DiffOp => ["-", l]), ...B.map((l): DiffOp => ["+", l])];
  return [...a.slice(0, s).map((l): DiffOp => ["=", l]), ...mid, ...a.slice(ea).map((l): DiffOp => ["=", l])];
}
function myers(A: string[], B: string[], maxD: number): DiffOp[] | null {
  const N = A.length, M = B.length;
  if (!N) return B.map((l): DiffOp => ["+", l]);
  if (!M) return A.map((l): DiffOp => ["-", l]);
  const max = Math.min(N + M, maxD), off = max;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < N && y < M && A[x] === B[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= N && y >= M) {
        trace.push(v.slice(off - d, off + d + 1));
        return backtrack(trace, A, B);
      }
    }
    trace.push(v.slice(off - d, off + d + 1));
  }
  return null;
}
function backtrack(trace: Int32Array[], A: string[], B: string[]): DiffOp[] {
  let x = A.length, y = B.length;
  const out: DiffOp[] = [];
  for (let d = trace.length - 1; d > 0; d--) {
    const prev = trace[d - 1];
    const get = (k: number) => prev[k + d - 1];
    const k = x - y;
    const down = k === -d || (k !== d && get(k - 1) < get(k + 1));
    const pk = down ? k + 1 : k - 1;
    const px = get(pk), py = px - pk;
    while (x > px && y > py) { out.push(["=", A[x - 1]]); x--; y--; }
    if (down) { out.push(["+", B[y - 1]]); y--; } else { out.push(["-", A[x - 1]]); x--; }
  }
  while (x > 0 && y > 0) { out.push(["=", A[x - 1]]); x--; y--; }
  return out.reverse();
}
function hunks(ops: DiffOp[], ctx = 3): string[] {
  const pos: [number, number][] = [];
  let ai = 0, bi = 0;
  for (const [t] of ops) { pos.push([ai, bi]); if (t !== "+") ai++; if (t !== "-") bi++; }
  const changes: number[] = [];
  ops.forEach((o, i) => { if (o[0] !== "=") changes.push(i); });
  if (!changes.length) return [];
  const groups: [number, number][] = [];
  let start = changes[0], end = changes[0];
  for (const c of changes.slice(1)) {
    if (c - end - 1 <= 2 * ctx) end = c;
    else { groups.push([start, end]); start = end = c; }
  }
  groups.push([start, end]);
  const out: string[] = [];
  for (const [s, e] of groups) {
    const from = Math.max(0, s - ctx), to = Math.min(ops.length - 1, e + ctx);
    const slice = ops.slice(from, to + 1);
    const [a0, b0] = pos[from];
    const al = slice.filter((o) => o[0] !== "+").length, bl = slice.filter((o) => o[0] !== "-").length;
    out.push(`@@ -${al ? a0 + 1 : a0},${al} +${bl ? b0 + 1 : b0},${bl} @@`, ...slice.map(([t, l]) => (t === "=" ? " " : t) + l));
  }
  return out;
}
const textLines = (t: string) => {
  const l = String(t).split("\n");
  if (l.at(-1) === "") l.pop();
  return l.map((x) => x.replace(/\r$/, ""));
};
// One file's section of a unified diff. oldText/newText null = the file does not exist on that side.
export function fileDiff({ oldPath, newPath, oldText, newText, binary = false }: FileDiffInput): string {
  const a = oldPath || newPath, b = newPath || oldPath;
  const head = [`diff --git a/${a} b/${b}`];
  if (oldText === null) head.push("new file mode 100644");
  if (newText === null) head.push("deleted file mode 100644");
  if (oldPath && newPath && oldPath !== newPath) head.push(`rename from ${oldPath}`, `rename to ${newPath}`);
  if (binary) return [...head, `Binary files ${oldText === null ? "/dev/null" : `a/${a}`} and ${newText === null ? "/dev/null" : `b/${b}`} differ`].join("\n");
  const body = hunks(diffLines(oldText === null ? [] : textLines(oldText), newText === null ? [] : textLines(newText)));
  if (!body.length) return head.length > 1 ? head.join("\n") : "";
  return [...head, `--- ${oldText === null ? "/dev/null" : `a/${a}`}`, `+++ ${newText === null ? "/dev/null" : `b/${b}`}`, ...body].join("\n");
}
// +/- line counts per file from unified diff text.
export function diffStats(diff: string): PrFile[] {
  const files = new Map<string, PrFile>();
  let cur: PrFile | null = null;
  for (const l of String(diff).split("\n")) {
    const m = l.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (m) { cur = { path: m[2], additions: 0, deletions: 0 }; files.set(cur.path, cur); continue; }
    if (!cur || l.startsWith("+++") || l.startsWith("---")) continue;
    if (l.startsWith("+")) cur.additions++;
    else if (l.startsWith("-")) cur.deletions++;
  }
  return [...files.values()];
}
const isBinary = (buf: Buffer) => buf.subarray(0, 8000).includes(0);

// ---------------------------------------------------------------------------------------------------------------------
// The normalized pull request every caller sees (the shape `gh pr view --json` gives for GitHub).
const pullRequest = (o: PullRequestInput): PullRequest => ({
  number: o.number, title: o.title || "", body: o.body || "", url: o.url,
  author: { login: o.author || "unknown" }, updatedAt: o.updatedAt || "", createdAt: o.createdAt || "",
  baseRefName: o.baseRefName || "", headRefName: o.headRefName || "", headRefOid: o.headRefOid || "", headRepo: o.headRepo,
  additions: o.additions ?? (o.files || []).reduce((n, f) => n + f.additions, 0),
  deletions: o.deletions ?? (o.files || []).reduce((n, f) => n + f.deletions, 0),
  changedFiles: o.changedFiles ?? (o.files || []).length,
  state: o.state || "OPEN", isDraft: !!o.isDraft, labels: o.labels || [], files: o.files || [], commits: o.commits || [],
  ...(o.reviewRequests ? { reviewRequests: names(o.reviewRequests) } : {}),
  ...(o.reviewedBy ? { reviewedBy: names(o.reviewedBy) } : {}),
  ...(o.firstReviewAt ? { firstReviewAt: o.firstReviewAt } : {}),
  ...(o.mergedAt ? { mergedAt: o.mergedAt } : {}),
});
// Reviewer names: strings only, trimmed, no blanks or repeats.
const names = (xs: unknown[]): string[] => [...new Set(xs.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean))];
export const MERGED_MAX = 50;
// A review CodeOtter posted itself (inline suggestions): never a person's review.
export const ownReview = (body: unknown) => /CodeOtter inline suggestion/i.test(String(body || "").replace(/\*/g, ""));
const commit = (oid: string, message: string | undefined, login: string | undefined, date: string | undefined): PrCommit => ({ oid, messageHeadline: firstLine(message), messageBody: restLines(message), authors: [{ login: login || "" }], committedDate: date || "" });
// A top-level PR comment: what the marker upsert and the comment commands read.
const comment = (o: CommentInput): ForgeComment => ({ id: o.id, body: o.body || "", created_at: o.created_at || "", prNumber: o.prNumber || 0, user: { id: o.userId ?? "", login: o.login || "" } });
const STATE: Record<string, Record<string, string>> = {
  bitbucket: { success: "SUCCESSFUL", failure: "FAILED", error: "FAILED", pending: "INPROGRESS" },
  azure: { success: "succeeded", failure: "failed", error: "error", pending: "pending" },
};

// =====================================================================================================================
// Forgejo / Gitea
interface GiteaUser { id?: number; login?: string; username?: string }
interface GiteaLabel { name?: string }
interface GiteaPull {
  number: number; title?: string; body?: string; user?: GiteaUser; updated_at?: string; created_at?: string;
  base?: { ref?: string }; head?: { ref?: string; sha?: string; repo?: { full_name?: string } };
  additions?: number; deletions?: number; changed_files?: number; merged?: boolean; state?: string; draft?: boolean; labels?: PrLabel[];
  requested_reviewers?: (GiteaUser | null)[] | null; requested_reviewers_teams?: ({ id?: number; name?: string } | null)[] | null; merged_at?: string | null;
}
interface GiteaFile { filename: string; additions?: number; deletions?: number }
interface GiteaCommit { sha: string; commit?: { message?: string; author?: { name?: string; date?: string } }; author?: { login?: string } }
interface GiteaComment { id: number; body?: string; created_at?: string; html_url?: string; user?: GiteaUser }
interface GiteaReview { id?: number; state?: string; user?: GiteaUser }
interface GiteaReviewComment { id: number; body?: string; created_at?: string; html_url?: string; user?: GiteaUser; resolver?: GiteaUser | null; path?: string; position?: number; original_position?: number; diff_hunk?: string }
interface GiteaContent { encoding?: string; content?: unknown }
interface GiteaIssue { number?: number; title?: string; body?: string; state?: string; labels?: GiteaLabel[] }
interface GiteaHook { id?: number; config?: { url?: string } }
function gitea(id: string, f: AuthedConfig): Forge {
  f.auth = () => `token ${f.token}`;
  const api = <T = unknown>(path: string, opts: ApiOptions = {}): Promise<T> => {
    if (!f.url) throw new Error(`Set the ${f.label} server under Admin / Git providers`);
    if (!/^(?:user$|(?:repos|user|users|orgs|teams)\/)/.test(path) || path.split(/[/?]/).some((p) => p === "." || p === "..")) throw new Error("Invalid git server API path");
    if (!f.token) throw new Error(`Configure an access token in Admin / Git providers / ${f.label}`);
    return http(f, `${f.url}/api/v1/${path}`, { ...opts, as: opts.raw ? "text" : opts.as, what: path.split("?")[0] }) as Promise<T>;
  };
  const list = async <T = unknown>(path: string): Promise<T[]> => {
    const rows: T[] = [];
    for (let page = 1; page <= 1000; page++) {
      const batch = await api<T[]>(`${path}${path.includes("?") ? "&" : "?"}limit=50&page=${page}`);
      if (!Array.isArray(batch)) throw new Error("Invalid git server list response");
      if (!batch.length) return rows;
      rows.push(...batch);
    }
    throw new Error("Git server pagination limit exceeded");
  };
  const r = (repo: string) => `repos/${native(repo)}`;
  const normalize = (p: GiteaPull, repo: string, files?: PrFile[], commits?: PrCommit[]) => pullRequest({
    number: p.number, title: p.title, body: p.body, url: `${f.url}/${native(repo)}/pulls/${p.number}`,
    author: p.user?.login, updatedAt: p.updated_at, createdAt: p.created_at,
    baseRefName: p.base?.ref, headRefName: p.head?.ref, headRefOid: p.head?.sha,
    // Fork head content lives in the fork, not in the base repository's branch namespace.
    headRepo: p.head?.repo?.full_name ? `${id}~${p.head.repo.full_name}` : repo,
    additions: p.additions, deletions: p.deletions, changedFiles: p.changed_files ?? files?.length,
    state: p.merged ? "MERGED" : String(p.state || "open").toUpperCase(), isDraft: !!p.draft, labels: p.labels || [], files, commits,
    // pending requests only: a reviewer who submits leaves the list; the list carries no submitted reviews. The server
    // sends null for none, so only a missing key means it does not say.
    reviewRequests: p.requested_reviewers === undefined ? undefined : [...(p.requested_reviewers || []).map((u) => u?.login || u?.username), ...(p.requested_reviewers_teams || []).map((t) => t?.name)],
    mergedAt: p.merged_at || undefined,
  });
  const toComment = (c: GiteaComment) => comment({ id: c.id, body: c.body, created_at: c.created_at, prNumber: Number((String(c.html_url || "").match(/\/pulls?\/([1-9]\d*)(?:#|$)/) || [])[1]) || 0, userId: c.user?.id, login: c.user?.login });
  return {
    id, kind: "gitea", api, list, normalize,
    prUrl: (repo, n) => `${f.url}/${native(repo)}/pulls/${n}`,
    issueUrl: (repo, n) => `${f.url}/${native(repo)}/issues/${n}`,
    repoUrl: (repo) => `${f.url}/${native(repo)}`,
    // the base repository keeps every pull request's head, forks included
    fetchSource: (repo, n) => ({ url: `${f.url}/${native(repo)}.git`, header: f.auth(), ref: `refs/pull/${n}/head` }),
    parsePr(u) {
      const m = u.pathname.match(/^\/([\w][\w.-]*\/[\w][\w.-]*)\/pulls\/([1-9]\d*)$/);
      return m ? { native: m[1], number: Number(m[2]) } : null;
    },
    parseRepo(rest) { return /^[\w][\w.-]*\/[\w][\w.-]*$/.test(rest) ? rest : null; },
    async test() {
      const rows = await api<unknown[]>("user/repos?limit=1");
      if (!Array.isArray(rows)) throw new Error("Invalid git server response");
      return `Connected to ${f.label}`;
    },
    me: async () => { const u = await api<GiteaUser | null>("user"); return { id: u?.id, login: u?.login || u?.username || "" }; },
    listRepos: async () => (await list<{ full_name: string }>("user/repos")).map((x) => `${id}~${x.full_name}`),
    repoExists: (repo) => api(r(repo)).then(() => true),
    async pr(repo, n) {
      const path = `${r(repo)}/pulls/${n}`;
      const [p, files, commits] = await Promise.all([api<GiteaPull>(path), list<GiteaFile>(`${path}/files`), list<GiteaCommit>(`${path}/commits`)]);
      if (commits.length && !commits.some((c) => c.sha === p.head?.sha)) throw new Error("The git server is updating this pull request after a push. Retry the review shortly.");
      return normalize(p, repo,
        files.map((x) => ({ path: x.filename, additions: Number(x.additions) || 0, deletions: Number(x.deletions) || 0 })),
        // newest first from the server; the incremental engine expects oldest first
        commits.reverse().map((c) => commit(c.sha, c.commit?.message, c.author?.login || c.commit?.author?.name, c.commit?.author?.date)));
    },
    diff: (repo, n) => api<string>(`${r(repo)}/pulls/${n}.diff`, { raw: true }),
    openPrs: async (repo) => (await list<GiteaPull>(`${r(repo)}/pulls?state=open`)).map((p) => normalize(p, repo)),
    mergedPrs: async (repo) => ((await api<GiteaPull[] | null>(`${r(repo)}/pulls?state=closed&sort=recentupdate&limit=${MERGED_MAX}&page=1`)) || []).filter((p) => p?.merged && p.merged_at).map((p) => normalize(p, repo)),
    async file(repo, path, ref = "") {
      if (!safeFile(path)) return null;
      const data = await orNull(api<GiteaContent | null>(`${r(repo)}/contents/${encPath(path)}${ref ? `?ref=${enc(ref)}` : ""}`));
      if (!data) return null;
      if (data.encoding !== "base64" || typeof data.content !== "string") throw new Error("Invalid git server file content");
      return Buffer.from(data.content, "base64").toString("utf8");
    },
    async baseCommits(repo, branch, n = 8) {
      const rows = await api<GiteaCommit[]>(`${r(repo)}/commits?sha=${enc(branch)}&limit=${n}`);
      return (Array.isArray(rows) ? rows : []).map((c) => ({ sha: String(c.sha || "").slice(0, 7), message: firstLine(c.commit?.message).trim(), author: c.author?.login || c.commit?.author?.name || "" }));
    },
    searchCode: async () => null, // Forgejo/Gitea expose no code search API: cloneSource instead
    cloneSource(repo) {
      if (!f.url) throw new Error(`Set the ${f.label} server under Admin / Git providers`);
      if (!f.token) throw new Error(`Configure an access token in Admin / Git providers / ${f.label}`);
      return { url: `${f.url}/${native(repo)}.git`, header: f.auth(), ref: "HEAD" };
    },
    async compare(repo, from, to) {
      const cmp = await api<{ files?: { filename?: string; patch?: string }[] } | null>(`${r(repo)}/compare/${enc(from)}...${enc(to)}`);
      return (cmp?.files || []).filter((x) => x?.filename && x?.patch).map((x) => `diff --git a/${x.filename} b/${x.filename}\n--- a/${x.filename}\n+++ b/${x.filename}\n${x.patch}`).join("\n\n");
    },
    async issue(repo, n) {
      const i = await orNull(api<GiteaIssue | null>(`${r(repo)}/issues/${n}`));
      return i?.number ? { number: i.number, title: i.title, body: i.body, state: i.state, url: `${f.url}/${native(repo)}/issues/${n}`, labels: (i.labels || []).map((l) => l?.name || String(l)) } : null;
    },
    status: (repo, sha, s) => api(`${r(repo)}/statuses/${sha}`, { method: "POST", body: s }),
    comments: async (repo, n) => (await api<GiteaComment[] | null>(`${r(repo)}/issues/${n}/comments`) || []).map(toComment), // ignores page/limit
    comment: (repo, n, body) => api(`${r(repo)}/issues/${n}/comments`, { method: "POST", body: { body } }),
    editComment: (repo, _n, cid, body) => api(`${r(repo)}/issues/comments/${Number(cid)}`, { method: "PATCH", body: { body } }),
    // One review with every comment; a line outside the diff fails the whole review (400/422), so all fall back.
    async inline(repo, n, list0, sha) {
      try {
        await api(`${r(repo)}/pulls/${n}/reviews`, { method: "POST", body: {
          event: "COMMENT", body: "CodeOtter inline suggestions", ...(sha ? { commit_id: sha } : {}),
          comments: list0.map((c) => ({ path: c.path, new_position: c.line, old_position: 0, body: c.body })),
        } });
        return [];
      } catch (e) {
        if (![400, 422].includes(statusOf(e) ?? 0)) throw e;
        return list0;
      }
    },
    // The API cannot resolve a conversation: one PR comment names every fixed one instead.
    async resolveInline(repo, n, ours, note) {
      const me = await api<GiteaUser | null>("user");
      const open: GiteaReviewComment[] = [];
      for (const rv of await list<GiteaReview>(`${r(repo)}/pulls/${n}/reviews`)) {
        if (!me?.id || rv.user?.id !== me.id || !Number.isSafeInteger(Number(rv.id))) continue;
        const rows = await api<GiteaReviewComment[] | null>(`${r(repo)}/pulls/${n}/reviews/${Number(rv.id)}/comments`);
        open.push(...(Array.isArray(rows) ? rows : []).filter((c) => c.user?.id === me.id && !c.resolver && ours(String(c.body || ""))));
      }
      if (!open.length) return 0;
      const item = (c: GiteaReviewComment) => {
        const where = `\`${c.path || "comment"}\``;
        const title = firstLine(String(c.body || "").replace(/</g, "&lt;").replace(/&lt;!--[\s\S]*?-->/g, "").trim()).slice(0, 160);
        return `- ${c.html_url ? `[${where}](${c.html_url})` : where}: ${title}`;
      };
      await api(`${r(repo)}/issues/${n}/comments`, { method: "POST", body: { body: [note, "", ...open.map(item)].join("\n") } });
      return open.length;
    },
    singleLineSuggestions: true,
    setBody: (repo, n, body) => api(`${r(repo)}/pulls/${n}`, { method: "PATCH", body: { body } }),
    commentsSince: async (repo, since) => (await api<GiteaComment[] | null>(`${r(repo)}/issues/comments?since=${enc(since)}&limit=50`) || []).map(toComment),
    async trusted(repo, c) {
      const login = String(c.user?.login || "");
      if (!/^[\w][\w.-]*$/.test(login)) return false;
      const p = await orNull(api<{ permission?: string } | null>(`${r(repo)}/collaborators/${enc(login)}/permission`)).catch((e: unknown) => { if (statusOf(e) === 403) return null; throw e; });
      return ["owner", "admin", "write"].includes(String(p?.permission || "").toLowerCase());
    },
    react: (repo, c) => (Number.isSafeInteger(Number(c.id)) ? api(`${r(repo)}/issues/comments/${Number(c.id)}/reactions`, { method: "POST", body: { content: "eyes" } }) : null),
    async requestedReviewer(repo, n, c) {
      const login = String(c.user?.login || "").toLowerCase();
      if (!/^[\w][\w.-]*$/.test(login)) return false;
      const p = await api<GiteaPull | null>(`${r(repo)}/pulls/${n}`);
      if ((p?.requested_reviewers || []).some((u) => String(u?.login || u?.username || "").toLowerCase() === login)) return true;
      for (const t of p?.requested_reviewers_teams || []) {
        const id = Number(t?.id);
        if (!Number.isSafeInteger(id) || id <= 0) continue;
        if (await orNull(api(`teams/${id}/members/${enc(login)}`)).catch(() => null)) return true;
      }
      return false;
    },
    // The API has no reply-to link: the server groups a conversation by file and line, and so does this.
    async reviewThreads(repo, n) {
      const reviews = (await list<GiteaReview>(`${r(repo)}/pulls/${n}/reviews`)).filter((v) => Number.isSafeInteger(Number(v?.id)) && v.state !== "PENDING");
      const rows = (await Promise.all(reviews.map((v) => api<GiteaReviewComment[] | null>(`${r(repo)}/pulls/${n}/reviews/${Number(v.id)}/comments`)))).flatMap((x) => (Array.isArray(x) ? x : []));
      const threads = new Map<string, ThreadComment[]>();
      for (const c of rows) {
        const line = Number(c?.position) > 0 ? Number(c.position) : -Number(c?.original_position || 0);
        if (!c?.path || !line || !Number.isSafeInteger(Number(c.id))) continue;
        const key = `${c.path}:${line}`;
        threads.set(key, [...(threads.get(key) || []), { id: c.id, body: c.body || "", created_at: iso(c.created_at), user: { id: c.user?.id ?? "", login: c.user?.login || "" }, bot: false, path: c.path, line, hunk: c.diff_hunk || "" }]);
      }
      return [...threads.values()].map((t) => t.sort((a, b) => a.created_at.localeCompare(b.created_at) || Number(a.id) - Number(b.id)));
    },
    replyInThread: (repo, n, root, body) => api(`${r(repo)}/pulls/${n}/reviews`, { method: "POST", body: {
      event: "COMMENT", body: "", comments: [{ path: root.path, new_position: root.line > 0 ? root.line : 0, old_position: root.line < 0 ? -root.line : 0, body }],
    } }),
    // review comments are issue comments to the reactions API
    async reactions(repo, _n, c) {
      if (!Number.isSafeInteger(Number(c.id))) return { up: 0, down: 0 };
      const rows = await orNull(api<{ content?: unknown }[] | null>(`${r(repo)}/issues/comments/${Number(c.id)}/reactions`));
      return countReactions((Array.isArray(rows) ? rows : []).map((x) => x?.content));
    },
    async ensureHook(repo, url, secret) {
      const hooks = await api<GiteaHook[] | null>(`${r(repo)}/hooks`);
      if ((Array.isArray(hooks) ? hooks : []).some((h) => h?.config?.url === url)) return false;
      await api(`${r(repo)}/hooks`, { method: "POST", body: { type: "gitea", active: true, events: ["pull_request", "issue_comment", "pull_request_comment", "pull_request_review"], config: { url, content_type: "json", secret } } });
      return true;
    },
    async removeHook(repo, url) {
      const hooks = await api<GiteaHook[] | null>(`${r(repo)}/hooks`).catch((): GiteaHook[] => []);
      for (const h of Array.isArray(hooks) ? hooks : []) if (h?.config?.url === url && Number.isSafeInteger(Number(h.id))) await api(`${r(repo)}/hooks/${Number(h.id)}`, { method: "DELETE" }).catch(() => {});
    },
    // Branches are created from the head commit and never moved: a re-run adds a commit on top of the fix branch.
    stacked: {
      async findFixPr(repo, base, prefix) {
        const own = native(repo);
        const p = (await list<GiteaPull & { html_url?: string }>(`${r(repo)}/pulls?state=open`)).find((x) => x.base?.ref === base && String(x.head?.ref || "").startsWith(prefix) && FIX_BRANCH_RE.test(String(x.head?.ref)) && x.head?.repo?.full_name === own);
        return p ? { number: p.number, url: p.html_url || `${f.url}/${own}/pulls/${p.number}`, branch: String(p.head?.ref) } : null;
      },
      async commit(repo, c) {
        const at = await orNull(api<{ commit?: { id?: string } } | null>(`${r(repo)}/branches/${encPath(c.branch)}`));
        if (!at) {
          // old_ref_name (a commit) on current servers; older ones read old_branch_name, checked against the head below
          const made = await api<{ commit?: { id?: string } } | null>(`${r(repo)}/branches`, { method: "POST", body: { new_branch_name: c.branch, old_ref_name: c.headSha, old_branch_name: c.headBranch } });
          if (made?.commit?.id && made.commit.id !== c.headSha) {
            await api(`${r(repo)}/branches/${encPath(c.branch)}`, { method: "DELETE" }).catch(() => {});
            throw new Error(`${c.headBranch} moved past ${c.headSha.slice(0, 7)}: run /review, then /fix stacked again`);
          }
        }
        const files = await Promise.all(c.files.map(async (x) => {
          if (!safeFile(x.path)) throw new Error("Invalid file path");
          const cur = await api<{ sha?: string } | null>(`${r(repo)}/contents/${encPath(x.path)}?ref=${enc(c.branch)}`);
          return { operation: "update", path: x.path, content: b64(x.content), sha: cur?.sha };
        }));
        await api(`${r(repo)}/contents`, { method: "POST", body: { branch: c.branch, message: c.message, files } });
      },
      async openPr(repo, o) {
        const p = await api<{ number: number; html_url?: string }>(`${r(repo)}/pulls`, { method: "POST", body: { head: o.branch, base: o.base, title: o.title, body: o.body } });
        return { number: p.number, url: p.html_url || `${f.url}/${native(repo)}/pulls/${p.number}`, branch: o.branch };
      },
      editPr: (repo, n, o) => api(`${r(repo)}/pulls/${n}`, { method: "PATCH", body: { title: o.title, body: o.body } }),
    },
    hookMeta: (h) => ({ event: String(h[`x-${id}-event`] || h["x-gitea-event"] || ""), delivery: String(h[`x-${id}-delivery`] || h["x-gitea-delivery"] || ""), signature: h[`x-${id}-signature`] || h["x-gitea-signature"] }),
  };
}

// =====================================================================================================================
// Bitbucket Cloud. An Atlassian API token with the account email (Basic), or a workspace/repository access token (Bearer).
const BB_API = "https://api.bitbucket.org/2.0";
interface BbUser { nickname?: string; username?: string; display_name?: string; account_id?: string; uuid?: string }
interface BbRepoRef { links?: { html?: { href?: string } }; full_name?: string }
interface BbPull {
  id: number; title?: string; description?: string; summary?: { raw?: string }; author?: BbUser; updated_on?: string; created_on?: string;
  destination?: { branch?: { name?: string }; repository?: BbRepoRef };
  source?: { branch?: { name?: string }; repository?: BbRepoRef; commit?: { hash?: string } };
  state?: string; draft?: boolean; reviewers?: (BbUser | null)[];
  participants?: ({ user?: BbUser | null; role?: string; approved?: boolean; state?: string | null; participated_on?: string } | null)[];
}
interface BbPage<T> { values?: T[]; next?: string }
interface BbDiffstat { new?: { path?: string }; old?: { path?: string }; lines_added?: number; lines_removed?: number }
interface BbCommit { hash: string; message?: string; author?: { user?: BbUser; raw?: string }; date?: string }
interface BbComment { id: number; content?: { raw?: string }; created_on?: string; user?: BbUser; inline?: { path?: string; to?: number | null; from?: number | null } | null; parent?: { id?: number } | null; deleted?: boolean; resolution?: unknown }
interface BbRepo { mainbranch?: { name?: string }; workspace?: { slug?: string }; full_name?: string; slug?: string }
interface BbIssue { id?: number; title?: string; content?: { raw?: string }; state?: string; links?: { html?: { href?: string } }; kind?: string; priority?: string }
interface BbHook { url?: string; uuid: string }
interface BbEvent { pullrequest?: BbPull; repository?: BbRepoRef; comment?: BbComment }
interface BbCodeHit { file?: { path?: string }; content_matches?: { lines?: { line?: number; segments?: { text?: string; match?: boolean }[] }[] }[] }
function bitbucket(id: string, f: AuthedConfig): Forge {
  f.auth = () => (f.user ? `Basic ${Buffer.from(`${f.user}:${f.token}`).toString("base64")}` : `Bearer ${f.token}`);
  const api = <T = unknown>(path: string, opts: ApiOptions = {}): Promise<T> => {
    if (!f.token) throw new Error(`Configure an access token in Admin / Git providers / ${f.label}`);
    if (path.split(/[/?]/).some((p) => p === "." || p === "..")) throw new Error("Invalid git server API path");
    return http(f, `${BB_API}/${path}`, { ...opts, what: path.split("?")[0] }) as Promise<T>;
  };
  // Paged lists follow `next`, which must stay on the API origin.
  const list = async <T = unknown>(path: string, max = 2000): Promise<T[]> => {
    const rows: T[] = [];
    let url = `${BB_API}/${path}${path.includes("?") ? "&" : "?"}pagelen=50`;
    while (url && rows.length < max) {
      if (!url.startsWith(`${BB_API}/`)) throw new Error("Invalid Bitbucket page link");
      // a pull request's diffstat answers with a redirect to the repository diffstat; same origin only
      const page = await http(f, url, { what: path.split("?")[0], follow: true }) as BbPage<T> | null;
      rows.push(...(page?.values || []));
      url = page?.next || "";
    }
    return rows;
  };
  const r = (repo: string) => `repositories/${native(repo).split("/").map(enc).join("/")}`;
  const nativeOf = (repository: BbRepoRef | undefined) => {
    const href = repository?.links?.html?.href || "";
    const m = href.match(/^https:\/\/bitbucket\.org\/([\w][\w.-]*\/[\w][\w.-]*)\/?$/);
    return m ? m[1] : String(repository?.full_name || "");
  };
  const login = (u: BbUser | null | undefined) => u?.nickname || u?.username || u?.display_name || "";
  const normalize = (p: BbPull, repo: string, files?: PrFile[], commits?: PrCommit[]) => {
    const src = nativeOf(p.source?.repository);
    return pullRequest({
      number: p.id, title: p.title, body: p.description || p.summary?.raw, url: `https://bitbucket.org/${native(repo)}/pull-requests/${p.id}`,
      author: login(p.author), updatedAt: p.updated_on, createdAt: p.created_on,
      baseRefName: p.destination?.branch?.name, headRefName: p.source?.branch?.name,
      // the PR object carries a 12-character hash; the commit list has the full one
      headRefOid: commits?.length ? commits.at(-1)?.oid : p.source?.commit?.hash,
      headRepo: src && src !== native(repo) ? `${id}~${src}` : repo,
      files, commits, state: ({ OPEN: "OPEN", MERGED: "MERGED", DECLINED: "CLOSED", SUPERSEDED: "CLOSED" } as Record<string, string>)[String(p.state)] || String(p.state || "OPEN"), isDraft: !!p.draft,
      ...reviewState(p),
      // the API has no merge time: a merged pull request's last update stands in
      mergedAt: p.state === "MERGED" ? p.updated_on : undefined,
    });
  };
  // Reviewers and participants (in the list only with fields=+values.reviewers,+values.participants): a participant who
  // approved or requested changes has reviewed; a reviewer who has not is a pending request.
  const who = (u: BbUser | null | undefined) => u?.account_id || u?.uuid || login(u);
  const reviewState = (p: BbPull): Pick<PullRequestInput, "reviewRequests" | "reviewedBy"> => {
    if (!Array.isArray(p.reviewers) && !Array.isArray(p.participants)) return {};
    const done = (p.participants || []).filter((x) => !!x?.user && who(x.user) !== who(p.author) && (x.approved || x.state === "approved" || x.state === "changes_requested"));
    const doneIds = new Set(done.map((x) => who(x?.user)));
    return { reviewedBy: done.map((x) => login(x?.user)), reviewRequests: (p.reviewers || []).filter((u) => !!u && !doneIds.has(who(u))).map(login) };
  };
  const toComment = (c: BbComment, n: number) => comment({ id: c.id, body: c.content?.raw, created_at: c.created_on, prNumber: n, userId: c.user?.account_id || c.user?.uuid, login: login(c.user) });
  // The source branch lives in the destination repository: not a fork.
  const ownBranch = (p: BbPull) => !!nativeOf(p.source?.repository) && nativeOf(p.source?.repository) === nativeOf(p.destination?.repository);
  const topLevel = (c: BbComment) => !c.inline && !c.parent && !c.deleted;
  return {
    id, kind: "bitbucket", api, list, normalize,
    prUrl: (repo, n) => `https://bitbucket.org/${native(repo)}/pull-requests/${n}`,
    issueUrl: (repo, n) => `https://bitbucket.org/${native(repo)}/issues/${n}`,
    repoUrl: (repo) => `https://bitbucket.org/${native(repo)}`,
    // no pull refs: the source branch, from the fork when there is one. Git takes API tokens as x-bitbucket-api-token-auth.
    // A fork in another workspace is fetched with this provider's token: it needs read access there.
    fetchSource(repo, _n, head) {
      const src = sourceBranch(id, repo, head, (x) => /^[\w][\w.-]*\/[\w][\w.-]*$/.test(x));
      return { url: `https://bitbucket.org/${native(src.repo)}.git`, header: basic(f.user ? "x-bitbucket-api-token-auth" : "x-token-auth", f.token), ref: src.ref };
    },
    parsePr(u) {
      const m = u.pathname.match(/^\/([\w][\w.-]*\/[\w][\w.-]*)\/pull-requests\/([1-9]\d*)$/);
      return m ? { native: m[1], number: Number(m[2]) } : null;
    },
    parseRepo(rest) { const m = rest.match(/^([\w][\w.-]*\/[\w][\w.-]*)(?:\/(?:src|branches|pull-requests)(?:\/.*)?)?$/); return m ? m[1] : null; },
    async test() {
      if (f.user) { const u = await api<BbUser>("user"); return `Connected to Bitbucket as ${login(u) || "user"}`; }
      await api("repositories?role=member&pagelen=1");
      return "Connected to Bitbucket";
    },
    me: async () => { const u = await orNull(api<BbUser | null>("user")).catch(() => null); return u ? { id: u.account_id || u.uuid, login: login(u) } : null; },
    listRepos: async () => (await list<BbRepo>("repositories?role=member")).map((x) => `${id}~${x.workspace?.slug || String(x.full_name).split("/")[0]}/${x.slug}`),
    repoExists: (repo) => api(r(repo)).then(() => true),
    async pr(repo, n) {
      const path = `${r(repo)}/pullrequests/${n}`;
      const [p, stat, commits] = await Promise.all([api<BbPull>(path), list<BbDiffstat>(`${path}/diffstat`), list<BbCommit>(`${path}/commits`, 500)]);
      const files = stat.map((s) => ({ path: s.new?.path || s.old?.path || "", additions: Number(s.lines_added) || 0, deletions: Number(s.lines_removed) || 0 })).filter((x) => x.path);
      return normalize(p, repo, files, commits.reverse().map((c) => commit(c.hash, c.message, login(c.author?.user) || String(c.author?.raw || "").replace(/\s*<.*>$/, ""), c.date)));
    },
    diff: (repo, n) => api<string>(`${r(repo)}/pullrequests/${n}/diff`, { as: "text", follow: true }),
    openPrs: async (repo) => (await list<BbPull>(`${r(repo)}/pullrequests?state=OPEN&fields=${enc("+values.reviewers,+values.participants")}`, 200)).map((p) => normalize(p, repo)),
    mergedPrs: async (repo) => (await list<BbPull>(`${r(repo)}/pullrequests?state=MERGED`, MERGED_MAX)).slice(0, MERGED_MAX).map((p) => normalize(p, repo)),
    async file(repo, path, ref = "") {
      if (!safeFile(path)) return null;
      const at = ref || (await api<BbRepo>(r(repo))).mainbranch?.name;
      if (!at || /[\s?#]/.test(at)) return null;
      return orNull(api<string>(`${r(repo)}/src/${enc(at)}/${encPath(path)}`, { as: "text" }));
    },
    async baseCommits(repo, branch, n = 8) {
      const page = await api<BbPage<BbCommit> | null>(`${r(repo)}/commits?include=${enc(branch)}&pagelen=${n}`);
      return (page?.values || []).map((c) => ({ sha: String(c.hash || "").slice(0, 7), message: firstLine(c.message).trim(), author: login(c.author?.user) || String(c.author?.raw || "").replace(/\s*<.*>$/, "") }));
    },
    // "a..b" is what a has that b lacks, from their merge base
    compare: (repo, from, to) => api<string>(`${r(repo)}/diff/${enc(to)}..${enc(from)}`, { as: "text" }),
    // Workspace code search, narrowed to the one repository
    async searchCode(repo, term, limit = 5) {
      const [ws, slug] = native(repo).split("/");
      const page = await api<{ values?: BbCodeHit[] } | null>(`workspaces/${enc(ws)}/search/code?search_query=${enc(`"${term}" repo:${slug}`)}&pagelen=${Math.min(20, limit)}`);
      return (page?.values || []).slice(0, limit).map((v): CodeHit => {
        const m = v.content_matches?.[0]?.lines?.find((l) => l.segments?.some((x) => x.match)) || v.content_matches?.[0]?.lines?.[0];
        return { path: String(v.file?.path || ""), line: Number(m?.line) || 0, snippet: (m?.segments || []).map((x) => String(x.text || "")).join("") };
      }).filter((h) => safeFile(h.path));
    },
    async issue(repo, n) {
      const i = await orNull(api<BbIssue | null>(`${r(repo)}/issues/${n}`)).catch((e: unknown) => { if (statusOf(e) === 403) return null; throw e; });
      return i?.id ? { number: i.id, title: i.title, body: i.content?.raw, state: i.state, url: i.links?.html?.href || `https://bitbucket.org/${native(repo)}/issues/${n}`, labels: [i.kind, i.priority].filter((x): x is string => Boolean(x)) } : null;
    },
    status: (repo, sha, s) => api(`${r(repo)}/commit/${enc(sha)}/statuses/build`, { method: "POST", body: { key: s.context.replace(/[^\w-]/g, "-").slice(0, 40), name: s.context, state: STATE.bitbucket[s.state] || "FAILED", description: s.description, url: s.target_url } }),
    comments: async (repo, n) => (await list<BbComment>(`${r(repo)}/pullrequests/${n}/comments`)).filter(topLevel).map((c) => toComment(c, n)),
    comment: (repo, n, body) => api(`${r(repo)}/pullrequests/${n}/comments`, { method: "POST", body: { content: { raw: body } } }),
    editComment: (repo, n, cid, body) => api(`${r(repo)}/pullrequests/${n}/comments/${Number(cid)}`, { method: "PUT", body: { content: { raw: body } } }),
    // One comment per line; any the server cannot anchor are returned for the fallback comment.
    async inline(repo, n, list0) {
      const failed: typeof list0 = [];
      for (const c of list0) {
        try {
          await api(`${r(repo)}/pullrequests/${n}/comments`, { method: "POST", body: { content: { raw: c.body }, inline: { path: c.path, to: c.line } } });
        } catch (e) {
          if (![400, 422].includes(statusOf(e) ?? 0)) throw e;
          failed.push(c);
        }
      }
      return failed;
    },
    async resolveInline(repo, n, ours, note) {
      const me = await orNull(api<BbUser | null>("user")).catch(() => null);
      const meId = me?.account_id || me?.uuid;
      const open = (await list<BbComment>(`${r(repo)}/pullrequests/${n}/comments`)).filter((c) => c.inline && !c.parent && !c.deleted && !c.resolution
        && (!meId || (c.user?.account_id || c.user?.uuid) === meId) && ours(String(c.content?.raw || "")) && Number.isSafeInteger(Number(c.id)));
      for (const c of open) {
        try {
          await api(`${r(repo)}/pullrequests/${n}/comments/${Number(c.id)}/resolve`, { method: "POST" });
        } catch (e) {
          if (![400, 403, 404, 405].includes(statusOf(e) ?? 0)) throw e;
          await api(`${r(repo)}/pullrequests/${n}/comments`, { method: "POST", body: { content: { raw: note }, parent: { id: Number(c.id) } } });
        }
      }
      return open.length;
    },
    async setBody(repo, n, body) {
      const p = await api<BbPull>(`${r(repo)}/pullrequests/${n}`);
      return api(`${r(repo)}/pullrequests/${n}`, { method: "PUT", body: { title: p.title, description: body } });
    },
    // No repository-wide comment feed: the open pull requests updated since, then their comments since.
    async commentsSince(repo, since) {
      const q = enc(`state="OPEN" AND updated_on>${new Date(since).toISOString()}`);
      const prs = await list<BbPull>(`${r(repo)}/pullrequests?q=${q}&sort=-updated_on`, 30);
      const out: ForgeComment[] = [];
      for (const p of prs) {
        const cs = await list<BbComment>(`${r(repo)}/pullrequests/${p.id}/comments?q=${enc(`created_on>${new Date(since).toISOString()}`)}`, 200);
        out.push(...cs.filter((c) => !c.deleted).map((c) => toComment(c, p.id)));
      }
      return out;
    },
    // Write access on the repository. Reading another user's permission needs an admin token; without it nobody is trusted.
    async trusted(repo, c) {
      const who = String(c.user?.id || "");
      if (!who || /[/?#\s]/.test(who)) return false;
      const p = await api<{ permission?: string } | null>(`${r(repo)}/permissions-config/users/${enc(who)}`).catch((e: unknown) => { if ([401, 403, 404].includes(statusOf(e) ?? 0)) return null; throw e; });
      return ["admin", "write"].includes(String(p?.permission || ""));
    },
    // Bitbucket Cloud has no reviewer teams: the reviewer list is accounts, matched by account id.
    async requestedReviewer(repo, n, c) {
      const who = String(c.user?.id || "");
      if (!who) return false;
      const p = await api<BbPull | null>(`${r(repo)}/pullrequests/${n}`);
      return (p?.reviewers || []).some((u) => !!u && (u.account_id === who || u.uuid === who));
    },
    react: () => null,
    // Inline comments and their replies (parent.id), grouped under the first comment of each chain; line < 0: old side.
    async reviewThreads(repo, n) {
      const rows = (await list<BbComment>(`${r(repo)}/pullrequests/${n}/comments`)).filter((c) => Number.isSafeInteger(Number(c?.id)));
      const byId = new Map(rows.map((c) => [Number(c.id), c]));
      const threads = new Map<number, ThreadComment[]>();
      for (const c of rows) {
        let root = c;
        for (let i = 0; i < 50 && root.parent && byId.has(Number(root.parent.id)); i++) root = byId.get(Number(root.parent.id))!; // has() just above
        const to = Number(root.inline?.to) || 0, from = Number(root.inline?.from) || 0;
        const path = String(root.inline?.path || ""), line = to > 0 ? to : from > 0 ? -from : 0;
        if (c.deleted || root.parent || !line || !safeFile(path)) continue;
        const t: ThreadComment = { id: Number(c.id), body: String(c.content?.raw || ""), created_at: when(c.created_on), user: { id: c.user?.account_id || c.user?.uuid || "", login: login(c.user) }, bot: false, path, line, hunk: "" };
        threads.set(Number(root.id), [...(threads.get(Number(root.id)) || []), t]);
      }
      return [...threads.values()].map((t) => t.sort(byTime));
    },
    replyInThread(repo, n, root, body) {
      if (!Number.isSafeInteger(Number(root.id)) || Number(root.id) <= 0) throw new Error("Invalid comment id");
      return api(`${r(repo)}/pullrequests/${n}/comments`, { method: "POST", body: { content: { raw: body }, parent: { id: Number(root.id) } } });
    },
    async ensureHook(repo, url, secret) {
      const hooks = await list<BbHook>(`${r(repo)}/hooks`);
      if (hooks.some((h) => h?.url === url)) return false;
      await api(`${r(repo)}/hooks`, { method: "POST", body: { description: "CodeOtter", url, active: true, secret, events: ["pullrequest:created", "pullrequest:updated", "pullrequest:push", "pullrequest:comment_created"] } });
      return true;
    },
    async removeHook(repo, url) {
      const hooks = await list<BbHook>(`${r(repo)}/hooks`).catch((): BbHook[] => []);
      for (const h of hooks) if (h?.url === url && /^\{[0-9a-f-]+\}$/i.test(String(h.uuid || ""))) await api(`${r(repo)}/hooks/${enc(h.uuid)}`, { method: "DELETE" }).catch(() => {});
    },
    // The src API commits multipart file parts on a branch, made at `parents` when it is new; an existing one is never moved:
    // a re-run adds a commit on top. An upload drops the executable bit and turns a symbolic link into a file, so those are refused.
    stacked: {
      // a deleted fork has no source repository
      async fork(repo, n) {
        const p = await api<BbPull>(`${r(repo)}/pullrequests/${n}`);
        return !ownBranch(p);
      },
      async findFixPr(repo, base, prefix) {
        const p = (await list<BbPull>(`${r(repo)}/pullrequests?state=OPEN`)).find((x) => x.destination?.branch?.name === base && String(x.source?.branch?.name || "").startsWith(prefix) && FIX_BRANCH_RE.test(String(x.source?.branch?.name)) && ownBranch(x));
        return p ? { number: p.id, url: `https://bitbucket.org/${native(repo)}/pull-requests/${p.id}`, branch: String(p.source?.branch?.name) } : null;
      },
      async commit(repo, c) {
        if (!isSha(c.headSha) || !FIX_BRANCH_RE.test(c.branch)) throw new Error("Invalid head commit or branch");
        // a form field name cannot carry a quote or a line break unchanged
        if (c.files.some((x) => !safeFile(x.path) || /["\r\n]/.test(x.path))) throw new Error("Invalid file path");
        const at = await orNull(api<{ target?: { hash?: string } } | null>(`${r(repo)}/refs/branches/${encPath(c.branch)}`));
        const parent = at ? String(at.target?.hash || "") : c.headSha;
        if (!isSha(parent)) throw new Error(`Could not read ${c.branch}`);
        const form = new FormData();
        form.append("message", c.message);
        form.append("branch", c.branch);
        form.append("parents", parent); // 409 when the branch has moved since
        let changed = false;
        for (const x of c.files) {
          const src = `${r(repo)}/src/${parent}/${encPath(x.path)}`;
          if (at && (await orNull(api<string>(src, { as: "text" }))) === x.content) continue;
          const meta = await orNull(api<{ attributes?: unknown } | null>(`${src}?format=meta`));
          if (/\b(?:executable|link)\b/.test(String(meta?.attributes ?? ""))) throw new Error(`${x.path} is executable or a symbolic link, which the Bitbucket commit API would not keep. Use /fix for suggestions`);
          // the leading slash keeps a file named "message" or "branch" apart from those fields
          form.append(`/${x.path}`, new Blob([x.content]), x.path.split("/").pop());
          changed = true;
        }
        if (changed) await api(`${r(repo)}/src`, { method: "POST", body: form });
      },
      async openPr(repo, o) {
        const p = await api<BbPull>(`${r(repo)}/pullrequests`, { method: "POST", body: { title: o.title, description: o.body, source: { branch: { name: o.branch } }, destination: { branch: { name: o.base } }, close_source_branch: true } });
        return { number: p.id, url: `https://bitbucket.org/${native(repo)}/pull-requests/${p.id}`, branch: o.branch };
      },
      // an update without reviewers clears them
      async editPr(repo, n, o) {
        const p = await api<BbPull>(`${r(repo)}/pullrequests/${n}`);
        return api(`${r(repo)}/pullrequests/${n}`, { method: "PUT", body: { title: o.title, description: o.body, reviewers: (p.reviewers || []).flatMap((u) => (u?.uuid ? [{ uuid: u.uuid }] : [])) } });
      },
    },
    hookMeta: (h) => ({ event: String(h["x-event-key"] || ""), delivery: String(h["x-request-uuid"] || ""), signature: h["x-hub-signature"] }),
    // -> { repo, pr } | { repo, comment } | null
    route(event: string, x: BbEvent | null | undefined) {
      const p = x?.pullrequest;
      if (!p) return null;
      const repo = `${id}~${nativeOf(p.destination?.repository || x.repository)}`;
      // pushes to the source branch arrive as pullrequest:push, edits as pullrequest:updated
      if (["pullrequest:created", "pullrequest:updated", "pullrequest:push"].includes(event)) return p.state === "OPEN" ? { repo, pr: normalize(p, repo) } : null;
      // a reply (it has a parent): maybe one under CodeOtter's inline comment
      if (event === "pullrequest:comment_created" && x.comment && !x.comment.deleted) return { repo, comment: toComment(x.comment, p.id), ...(x.comment.parent ? { inThread: true } : {}) };
      return null;
    },
  };
}

// =====================================================================================================================
// Bitbucket Data Center. An HTTP access token (Bearer).
interface DcUser { slug?: string; name?: string; id?: number }
interface DcRepoRef { project?: { key?: string; type?: string }; slug?: string }
interface DcPull {
  id: number; title?: string; description?: string; author?: { user?: DcUser }; updatedDate?: number; createdDate?: number;
  toRef?: { displayId?: string; repository?: DcRepoRef };
  fromRef?: { displayId?: string; latestCommit?: string; repository?: DcRepoRef };
  state?: string; draft?: boolean; version?: number; reviewers?: ({ user?: DcUser; approved?: boolean; status?: string } | null)[]; closedDate?: number;
}
interface DcPage<T> { values?: T[]; isLastPage?: boolean; nextPageStart: number }
interface DcAnchor { path?: string; line?: number; lineType?: string; fileType?: string }
interface DcComment { id: number; text?: string; createdDate?: number; author?: DcUser; version?: number; threadResolved?: boolean; comments?: (DcComment | null)[]; anchor?: DcAnchor | null }
interface DcActivity { action?: string; comment?: DcComment; commentAnchor?: DcAnchor | null }
interface DcCodeHit { repository?: DcRepoRef; file?: string | { path?: string }; hitContexts?: ({ line?: number; text?: string } | null)[][] }
interface DcCommit { id: string; message?: string; author?: DcUser; authorTimestamp?: number }
interface DcBranch { displayId?: string; latestCommit?: string }
interface DcSegment { type?: string; lines?: { line: string }[] }
interface DcHunk { sourceLine: number; sourceSpan: number; destinationLine: number; destinationSpan: number; segments?: DcSegment[] }
interface DcFileDiff { source?: { toString?: string }; destination?: { toString?: string }; binary?: boolean; hunks?: DcHunk[] }
interface DcDiff { diffs?: DcFileDiff[] }
interface DcHook { url?: string; id?: number }
interface DcEvent { pullRequest?: DcPull; comment?: DcComment; commentParentId?: number }
function bitbucketdc(id: string, f: AuthedConfig): Forge {
  f.auth = () => `Bearer ${f.token}`;
  const api = <T = unknown>(path: string, opts: ApiOptions = {}): Promise<T> => {
    if (!f.url) throw new Error(`Set the ${f.label} server under Admin / Git providers`);
    if (!f.token) throw new Error(`Configure an access token in Admin / Git providers / ${f.label}`);
    if (path.split(/[/?]/).some((p) => p === "." || p === "..")) throw new Error("Invalid git server API path");
    return http(f, `${f.url}/rest/${/^(?:build-status|search)\//.test(path) ? "" : "api/latest/"}${path}`, { ...opts, what: path.split("?")[0] }) as Promise<T>;
  };
  const list = async <T = unknown>(path: string, max = 2000): Promise<T[]> => {
    const rows: T[] = [];
    for (let start = 0; rows.length < max;) {
      const page = await api<DcPage<T> | null>(`${path}${path.includes("?") ? "&" : "?"}limit=100&start=${start}`);
      rows.push(...(page?.values || []));
      if (page?.isLastPage !== false || !Number.isSafeInteger(page.nextPageStart)) break;
      start = page.nextPageStart;
    }
    return rows;
  };
  const r = (repo: string) => { const [key, slug] = native(repo).split("/"); return `projects/${enc(key)}/repos/${enc(slug)}`; };
  const nativeOf = (repository: DcRepoRef | undefined) => `${repository?.project?.key || ""}/${repository?.slug || ""}`;
  const web = (repo: string) => { const [key, slug] = native(repo).split("/"); return `${f.url}/projects/${key}/repos/${slug}`; };
  // The source branch lives in the target repository: not a fork.
  const ownBranch = (p: DcPull) => !!p.fromRef?.repository?.slug && nativeOf(p.fromRef.repository) === nativeOf(p.toRef?.repository);
  const login = (u: DcUser | undefined) => u?.slug || u?.name || "";
  const toComment = (c: DcComment, n: number) => comment({ id: c.id, body: c.text, created_at: iso(c.createdDate), prNumber: n, userId: c.author?.id, login: login(c.author) });
  const normalize = (p: DcPull, repo: string, files?: PrFile[], commits?: PrCommit[]) => {
    const src = nativeOf(p.fromRef?.repository);
    return pullRequest({
      number: p.id, title: p.title, body: p.description, url: `${f.url}/projects/${native(repo).split("/")[0]}/repos/${native(repo).split("/")[1]}/pull-requests/${p.id}`,
      author: login(p.author?.user), updatedAt: iso(p.updatedDate), createdAt: iso(p.createdDate),
      baseRefName: p.toRef?.displayId, headRefName: p.fromRef?.displayId, headRefOid: p.fromRef?.latestCommit,
      headRepo: src !== "/" && src !== native(repo) ? `${id}~${src}` : repo,
      files, commits, state: ({ OPEN: "OPEN", MERGED: "MERGED", DECLINED: "CLOSED" } as Record<string, string>)[String(p.state)] || String(p.state || "OPEN"), isDraft: !!p.draft,
      // a reviewer's status: UNAPPROVED until they approve or mark it as needing work
      ...(Array.isArray(p.reviewers) ? {
        reviewRequests: p.reviewers.filter((x) => !!x?.user && x.status !== "APPROVED" && x.status !== "NEEDS_WORK" && !x.approved).map((x) => login(x?.user)),
        reviewedBy: p.reviewers.filter((x) => !!x?.user && (x.status === "APPROVED" || x.status === "NEEDS_WORK" || x.approved)).map((x) => login(x?.user)),
      } : {}),
      mergedAt: p.state === "MERGED" && p.closedDate ? iso(p.closedDate) : undefined,
    });
  };
  // JSON diff -> unified text
  const unified = (d: DcDiff | null) => (d?.diffs || []).map((x) => {
    const a = x.source?.toString || "", b = x.destination?.toString || "";
    const head = [`diff --git a/${a || b} b/${b || a}`, ...(!a ? ["new file mode 100644"] : []), ...(!b ? ["deleted file mode 100644"] : [])];
    if (x.binary) return [...head, `Binary files ${a ? `a/${a}` : "/dev/null"} and ${b ? `b/${b}` : "/dev/null"} differ`].join("\n");
    const body = (x.hunks || []).flatMap((h) => [
      `@@ -${h.sourceLine},${h.sourceSpan} +${h.destinationLine},${h.destinationSpan} @@`,
      ...(h.segments || []).flatMap((s) => (s.lines || []).map((l) => (({ ADDED: "+", REMOVED: "-" } as Record<string, string>)[String(s.type)] || " ") + l.line)),
    ]);
    return body.length ? [...head, `--- ${a ? `a/${a}` : "/dev/null"}`, `+++ ${b ? `b/${b}` : "/dev/null"}`, ...body].join("\n") : head.join("\n");
  }).join("\n");
  const prDiff = async (repo: string, n: number) => unified(await api<DcDiff | null>(`${r(repo)}/pull-requests/${n}/diff?contextLines=3&withComments=false`));
  const comments = async (repo: string, n: number) => (await list<DcActivity>(`${r(repo)}/pull-requests/${n}/activities`, 1000))
    .filter((a): a is DcActivity & { comment: DcComment } => a.action === "COMMENTED" && !!a.comment && !a.commentAnchor).map((a) => toComment(a.comment, n));
  return {
    id, kind: "bitbucketdc", api, list, normalize,
    prUrl: (repo, n) => `${f.url}/projects/${native(repo).split("/")[0]}/repos/${native(repo).split("/")[1]}/pull-requests/${n}`,
    issueUrl: () => "",
    repoUrl: (repo) => `${f.url}/projects/${native(repo).split("/")[0]}/repos/${native(repo).split("/")[1]}`,
    fetchSource: (repo, n) => ({ url: `${f.url}/scm/${native(repo)}.git`, header: f.auth(), ref: `refs/pull-requests/${n}/from` }),
    parsePr(u) {
      const m = u.pathname.match(/^\/projects\/([\w][\w.-]*)\/repos\/([\w][\w.-]*)\/pull-requests\/([1-9]\d*)$/);
      return m ? { native: `${m[1]}/${m[2]}`, number: Number(m[3]) } : null;
    },
    parseRepo(rest) { const m = rest.match(/^projects\/([\w][\w.-]*)\/repos\/([\w][\w.-]*)(?:\/.*)?$/); return m ? `${m[1]}/${m[2]}` : /^[\w][\w.-]*\/[\w][\w.-]*$/.test(rest) ? rest : null; },
    async test() { await api("repos?limit=1"); return `Connected to ${f.label}`; },
    me: async () => null, // comments are matched by the CodeOtter marker alone
    listRepos: async () => (await list<DcRepoRef>("repos")).filter((x) => x.project?.type !== "PERSONAL").map((x) => `${id}~${nativeOf(x)}`),
    repoExists: (repo) => api(r(repo)).then(() => true),
    async pr(repo, n) {
      const path = `${r(repo)}/pull-requests/${n}`;
      const [p, diff, commits] = await Promise.all([api<DcPull>(path), prDiff(repo, n), list<DcCommit>(`${path}/commits`, 500)]);
      return normalize(p, repo, diffStats(diff), commits.reverse().map((c) => commit(c.id, c.message, login(c.author) || c.author?.name, iso(c.authorTimestamp))));
    },
    diff: prDiff,
    openPrs: async (repo) => (await list<DcPull>(`${r(repo)}/pull-requests?state=OPEN`, 200)).map((p) => normalize(p, repo)),
    mergedPrs: async (repo) => (await list<DcPull>(`${r(repo)}/pull-requests?state=MERGED&order=NEWEST`, MERGED_MAX)).slice(0, MERGED_MAX).map((p) => normalize(p, repo)),
    async file(repo, path, ref = "") {
      if (!safeFile(path)) return null;
      return orNull(api<string>(`${r(repo)}/raw/${encPath(path)}${ref ? `?at=${enc(ref)}` : ""}`, { as: "text" }));
    },
    async baseCommits(repo, branch, n = 8) {
      const page = await api<DcPage<DcCommit> | null>(`${r(repo)}/commits?until=${enc(branch)}&limit=${n}`);
      return (page?.values || []).map((c) => ({ sha: String(c.id || "").slice(0, 7), message: firstLine(c.message).trim(), author: login(c.author) || c.author?.name || "" }));
    },
    // The search REST API (Bitbucket 6.0+ with its search server) on the configured origin, narrowed to the repository.
    // null: the server has no search (404).
    async searchCode(repo, term, limit = 5) {
      const [key, slug] = native(repo).split("/");
      const res = await api<{ code?: { values?: DcCodeHit[] } } | null>("search/latest/search", { method: "POST", body: {
        query: `"${term.replace(/"/g, "")}" project:${key} repo:${slug}`, entities: { code: {} }, limits: { primary: Math.min(20, limit), secondary: 0 },
      } }).catch((e: unknown) => { if (statusOf(e) === 404) return undefined; throw e; });
      if (res === undefined) return null;
      // hit lines are HTML-escaped text with the match wrapped in <em>: drop only those tags, then unescape
      const text = (s: string | undefined) => String(s || "").replace(/<\/?em>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;|&#x27;/g, "'").replace(/&amp;/g, "&");
      return (Array.isArray(res?.code?.values) ? res.code.values : [])
        .filter((v) => !!v && (!v.repository || nativeOf(v.repository).toLowerCase() === native(repo).toLowerCase()))
        .slice(0, limit).map((v): CodeHit => {
          const hits = (Array.isArray(v.hitContexts) ? v.hitContexts : []).flatMap((x) => (Array.isArray(x) ? x : []));
          const m = hits.find((l) => String(l?.text || "").includes("<em>")) || hits[0];
          return { path: String(typeof v.file === "string" ? v.file : v.file?.path || ""), line: Number(m?.line) > 0 ? Number(m?.line) : 0, snippet: text(m?.text) };
        }).filter((h) => safeFile(h.path));
    },
    compare: async (repo, from, to) => unified(await api<DcDiff | null>(`${r(repo)}/compare/diff?from=${enc(to)}&to=${enc(from)}&contextLines=3`)),
    issue: async () => null, // issues live in Jira
    status: (_repo, sha, s) => api(`build-status/1.0/commits/${enc(sha)}`, { method: "POST", body: { state: STATE.bitbucket[s.state] || "FAILED", key: s.context, name: s.context, url: s.target_url, description: s.description } }),
    comments,
    comment: (repo, n, body) => api(`${r(repo)}/pull-requests/${n}/comments`, { method: "POST", body: { text: body } }),
    async editComment(repo, n, cid, body) {
      const c = await api<DcComment>(`${r(repo)}/pull-requests/${n}/comments/${Number(cid)}`);
      return api(`${r(repo)}/pull-requests/${n}/comments/${Number(cid)}`, { method: "PUT", body: { text: body, version: c.version } });
    },
    async inline(repo, n, list0) {
      const failed: typeof list0 = [];
      for (const c of list0) {
        let ok = false;
        // the server wants to know whether the line was added or is context; try both
        for (const lineType of ["ADDED", "CONTEXT"]) {
          try {
            await api(`${r(repo)}/pull-requests/${n}/comments`, { method: "POST", body: { text: c.body, anchor: { path: c.path, line: c.line, lineType, fileType: "TO", diffType: "EFFECTIVE" } } });
            ok = true;
            break;
          } catch (e) {
            if (![400, 409, 422].includes(statusOf(e) ?? 0)) throw e;
          }
        }
        if (!ok) failed.push(c);
      }
      return failed;
    },
    // Matched by the CodeOtter marker alone (no me()). Resolving a thread needs Bitbucket 8.9+; older servers get a reply.
    async resolveInline(repo, n, ours, note) {
      const open = (await list<DcActivity>(`${r(repo)}/pull-requests/${n}/activities`, 1000))
        .filter((a): a is DcActivity & { comment: DcComment } => a.action === "COMMENTED" && !!a.comment && !!a.commentAnchor && !a.comment.threadResolved && ours(String(a.comment.text || "")) && Number.isSafeInteger(Number(a.comment.id)));
      for (const { comment: c } of open) {
        const path = `${r(repo)}/pull-requests/${n}/comments/${Number(c.id)}`;
        const now = await api<DcComment>(path);
        const done = await api<DcComment | null>(path, { method: "PUT", body: { text: now.text, version: now.version, threadResolved: true } }).catch((e: unknown) => { if ([400, 409].includes(statusOf(e) ?? 0)) return null; throw e; });
        if (!done?.threadResolved) await api(`${r(repo)}/pull-requests/${n}/comments`, { method: "POST", body: { text: note, parent: { id: Number(c.id) } } });
      }
      return open.length;
    },
    // An anchored comment with its nested replies is a thread, oldest first; line < 0 is a line on the old (FROM) side.
    async reviewThreads(repo, n) {
      const nested = new Set<number>();
      const walk = (c: DcComment, out: DcComment[], depth: number): DcComment[] => {
        for (const x of depth < 50 && Array.isArray(c.comments) ? c.comments : []) {
          if (!x || !Number.isSafeInteger(Number(x.id))) continue;
          nested.add(Number(x.id));
          out.push(x);
          walk(x, out, depth + 1);
        }
        return out;
      };
      // activities come newest first and may name one comment more than once: the first (newest) is kept
      const seen = new Set<number>();
      const roots = (await list<DcActivity>(`${r(repo)}/pull-requests/${n}/activities`, 1000))
        .filter((a): a is DcActivity & { comment: DcComment } => a.action === "COMMENTED" && !!a.comment && Number.isSafeInteger(Number(a.comment.id)) && !!(a.commentAnchor || a.comment.anchor))
        .filter((a) => !seen.has(Number(a.comment.id)) && !!seen.add(Number(a.comment.id)))
        .map((a) => ({ anchor: a.commentAnchor || a.comment.anchor || {}, rows: walk(a.comment, [a.comment], 0) }));
      return roots.filter(({ rows }) => !nested.has(Number(rows[0].id))).flatMap(({ anchor, rows }) => {
        const path = String(anchor.path || ""), at = Number(anchor.line) || 0;
        const line = at > 0 ? (anchor.fileType === "FROM" ? -at : at) : 0;
        if (!line || !safeFile(path)) return [];
        return [rows.map((c): ThreadComment => ({ id: Number(c.id), body: String(c.text || ""), created_at: when(c.createdDate), user: { id: c.author?.id ?? "", login: login(c.author) }, bot: false, path, line, hunk: "" })).sort(byTime)];
      });
    },
    replyInThread(repo, n, root, body) {
      if (!Number.isSafeInteger(Number(root.id)) || Number(root.id) <= 0) throw new Error("Invalid comment id");
      return api(`${r(repo)}/pull-requests/${n}/comments`, { method: "POST", body: { text: body, parent: { id: Number(root.id) } } });
    },
    async setBody(repo, n, body) {
      const p = await api<DcPull>(`${r(repo)}/pull-requests/${n}`);
      return api(`${r(repo)}/pull-requests/${n}`, { method: "PUT", body: { version: p.version, title: p.title, description: body } });
    },
    async commentsSince(repo, since) {
      const t = Date.parse(since);
      const prs = (await list<DcPull>(`${r(repo)}/pull-requests?state=OPEN&order=NEWEST`, 100)).filter((p) => Number(p.updatedDate) > t).slice(0, 30);
      const out: ForgeComment[] = [];
      for (const p of prs) out.push(...(await comments(repo, p.id)).filter((c) => Date.parse(c.created_at) > t));
      return out;
    },
    // A direct user grant on the repository or its project. Group grants are not resolved: those users are not trusted.
    async trusted(repo, c) {
      const who = String(c.user?.login || "");
      if (!/^[\w][\w.@+-]*$/.test(who)) return false;
      const [key] = native(repo).split("/");
      const grant = async (path: string, ok: string[]) => {
        const rows = await list<{ user?: DcUser; permission: string }>(`${path}/permissions/users?filter=${enc(who)}`, 100).catch((e: unknown) => { if ([401, 403, 404].includes(statusOf(e) ?? 0)) return []; throw e; });
        return rows.some((x) => login(x.user) === who && ok.includes(x.permission));
      };
      return (await grant(r(repo), ["REPO_WRITE", "REPO_ADMIN"])) || grant(`projects/${enc(key)}`, ["PROJECT_WRITE", "PROJECT_ADMIN"]);
    },
    async requestedReviewer(repo, n, c) {
      const who = String(c.user?.login || "");
      if (!who) return false;
      const p = await api<DcPull | null>(`${r(repo)}/pull-requests/${n}`);
      return (p?.reviewers || []).some((x) => !!x?.user && login(x.user) === who);
    },
    react: () => null,
    async ensureHook(repo, url, secret) {
      const hooks = await list<DcHook>(`${r(repo)}/webhooks`, 200);
      if (hooks.some((h) => h?.url === url)) return false;
      await api(`${r(repo)}/webhooks`, { method: "POST", body: { name: "CodeOtter", url, active: true, events: ["pr:opened", "pr:from_ref_updated", "pr:comment:added"], configuration: { secret } } });
      return true;
    },
    async removeHook(repo, url) {
      const hooks = await list<DcHook>(`${r(repo)}/webhooks`, 200).catch((): DcHook[] => []);
      for (const h of hooks) if (h?.url === url && Number.isSafeInteger(Number(h.id))) await api(`${r(repo)}/webhooks/${Number(h.id)}`, { method: "DELETE" }).catch(() => {});
    },
    // The branch is made at the head commit and never moved. The file-edit API makes one commit per file, each on top of the
    // last; it refuses (409) an edit that changes nothing, so a re-run commits only the files that differ.
    stacked: {
      async fork(repo, n) {
        const p = await api<DcPull>(`${r(repo)}/pull-requests/${n}`);
        return !ownBranch(p);
      },
      async findFixPr(repo, base, prefix) {
        const p = (await list<DcPull>(`${r(repo)}/pull-requests?state=OPEN&at=${enc(`refs/heads/${base}`)}`)).find((x) => x.toRef?.displayId === base && String(x.fromRef?.displayId || "").startsWith(prefix) && FIX_BRANCH_RE.test(String(x.fromRef?.displayId)) && ownBranch(x));
        return p ? { number: p.id, url: `${web(repo)}/pull-requests/${p.id}`, branch: String(p.fromRef?.displayId) } : null;
      },
      async commit(repo, c) {
        if (!isSha(c.headSha) || !FIX_BRANCH_RE.test(c.branch)) throw new Error("Invalid head commit or branch");
        if (c.files.some((x) => !safeFile(x.path))) throw new Error("Invalid file path");
        const at = (await list<DcBranch>(`${r(repo)}/branches?filterText=${enc(c.branch)}`)).find((x) => x.displayId === c.branch)
          || await api<DcBranch | null>(`${r(repo)}/branches`, { method: "POST", body: { name: c.branch, startPoint: c.headSha } });
        let tip = String(at?.latestCommit || "");
        for (const x of c.files) {
          if (!isSha(tip)) throw new Error(`Could not read ${c.branch}`);
          const now = await orNull(api<string>(`${r(repo)}/raw/${encPath(x.path)}?at=${tip}`, { as: "text" }));
          if (now === x.content) continue;
          const form = new FormData();
          form.append("content", new Blob([x.content]), x.path.split("/").pop());
          form.append("message", c.message);
          form.append("branch", c.branch);
          if (now !== null) form.append("sourceCommitId", tip); // left out for a file the branch does not have
          tip = String((await api<DcCommit | null>(`${r(repo)}/browse/${encPath(x.path)}`, { method: "PUT", body: form }))?.id || "");
        }
      },
      async openPr(repo, o) {
        const [key, slug] = native(repo).split("/");
        const ref = (name: string) => ({ id: `refs/heads/${name}`, repository: { slug, project: { key } } });
        const p = await api<DcPull>(`${r(repo)}/pull-requests`, { method: "POST", body: { title: o.title, description: o.body, fromRef: ref(o.branch), toRef: ref(o.base) } });
        return { number: p.id, url: `${web(repo)}/pull-requests/${p.id}`, branch: o.branch };
      },
      // an update needs the current version, and one without reviewers clears them
      async editPr(repo, n, o) {
        const p = await api<DcPull>(`${r(repo)}/pull-requests/${n}`);
        return api(`${r(repo)}/pull-requests/${n}`, { method: "PUT", body: { version: p.version, title: o.title, description: o.body, reviewers: (p.reviewers || []).flatMap((x) => (x?.user?.name ? [{ user: { name: x.user.name } }] : [])) } });
      },
    },
    hookMeta: (h) => ({ event: String(h["x-event-key"] || ""), delivery: String(h["x-request-id"] || ""), signature: h["x-hub-signature"] }),
    route(event: string, x: DcEvent | null | undefined) {
      const p = x?.pullRequest;
      if (!p) return null;
      const repo = `${id}~${nativeOf(p.toRef?.repository)}`;
      if (event === "pr:opened" || event === "pr:from_ref_updated") return p.state === "OPEN" ? { repo, pr: normalize(p, repo) } : null;
      // a reply (it has a parent): maybe one under CodeOtter's inline comment
      if (event === "pr:comment:added" && x.comment) return { repo, comment: toComment(x.comment, p.id), ...(x.commentParentId ? { inThread: true } : {}) };
      return null;
    },
  };
}

// =====================================================================================================================
// Azure DevOps Services. A personal access token (Basic, empty user) and the organizations it may read.
// Azure has no unified-diff endpoint: the diff is built here from the blobs of each changed file.
const AZ = "https://dev.azure.com";
// Code Search (a Microsoft extension) answers on its own fixed host, with the same token.
const AZ_SEARCH = "https://almsearch.dev.azure.com";
const AZ_SEG = /^[\w](?:[\w. -]*[\w.-])?$/;
export const AZURE_MAX_DESCRIPTION = 4000;
interface AzIdentity { uniqueName?: string; displayName?: string; id?: string }
interface AzRepoRef { webUrl?: string; remoteUrl?: string }
interface AzPull {
  pullRequestId: number; title?: string; description?: string; createdBy?: AzIdentity; closedDate?: string; creationDate?: string;
  targetRefName?: string; sourceRefName?: string; lastMergeSourceCommit?: { commitId?: string };
  forkSource?: { repository?: AzRepoRef }; repository?: AzRepoRef; status?: string; isDraft?: boolean;
  labels?: { name: string; active?: boolean }[]; reviewers?: ((AzIdentity & { isContainer?: boolean; vote?: number }) | null)[];
}
interface AzList<T> { value?: T[] }
interface AzIteration { id: number; sourceRefCommit?: { commitId?: string } }
interface AzChange {
  changeType?: string; originalPath?: string; sourceServerItem?: string;
  item?: { path?: string; isFolder?: boolean; gitObjectType?: string; objectId?: string; originalObjectId?: string };
}
interface AzCommit { commitId: string; comment?: string; author?: { name?: string; date?: string } }
interface AzComment {
  id: number; parentCommentId?: number; isDeleted?: boolean; commentType?: string; content?: string; publishedDate: string;
  author?: AzIdentity; _links?: { threads?: { href?: string } };
}
interface AzFilePos { line?: number; offset?: number }
interface AzThreadContext { filePath?: string; rightFileStart?: AzFilePos | null; rightFileEnd?: AzFilePos | null; leftFileStart?: AzFilePos | null; leftFileEnd?: AzFilePos | null }
interface AzThread { id: number; isDeleted?: boolean; threadContext?: AzThreadContext | null; comments?: AzComment[]; status?: string }
interface AzCodeHit { path?: string; repository?: { name?: string }; matches?: { content?: ({ line?: number; codeSnippet?: string | null } | null)[] } }
interface AzGitRepo { id?: string; name: string; isDisabled?: boolean; project: { id?: string; name: string } }
interface AzWorkItem { id: number; fields?: { "System.Title"?: string; "System.Description"?: string; "System.State"?: string; "System.Tags"?: string } }
interface AzSubscription { id?: string; eventType?: string; consumerInputs?: { url?: string }; publisherInputs?: { repository?: string } }
interface AzEvent { eventType?: string; id?: string; notificationId?: number; resource?: AzPull & { pullRequest?: AzPull; comment?: AzComment } }
interface BlobRead { text: string | null; binary?: boolean }
function azure(id: string, f: AuthedConfig): Forge {
  f.auth = () => `Basic ${Buffer.from(`:${f.token}`).toString("base64")}`;
  const parts = (repo: string) => native(repo).split("/");
  // path under dev.azure.com/<org>/..., with api-version added
  const api = <T = unknown>(path: string, opts: ApiOptions = {}): Promise<T> => {
    if (!f.token) throw new Error(`Configure an access token in Admin / Git providers / ${f.label}`);
    if (path.split(/[/?]/).some((p) => p === "." || p === "..")) throw new Error("Invalid git server API path");
    // a path that names its own api-version keeps it (connectionData only exists as a preview)
    return http(f, path.includes("api-version=") ? `${AZ}/${path}` : `${AZ}/${path}${path.includes("?") ? "&" : "?"}api-version=7.1`, { ...opts, what: path.split("?")[0] }) as Promise<T>;
  };
  const g = (repo: string) => { const [org, project, name] = parts(repo); return `${enc(org)}/${enc(project)}/_apis/git/repositories/${enc(name)}`; };
  const web = (repo: string) => { const [org, project, name] = parts(repo); return `${AZ}/${enc(org)}/${enc(project)}/_git/${enc(name)}`; };
  // org/project/repo from a repository's webUrl or remoteUrl: dev.azure.com/<org>/<project>/_git/<repo> (remoteUrl may
  // carry "<org>@"), or the older <org>.visualstudio.com/[DefaultCollection/]<project>/_git/<repo>
  const nativeOfWeb = (href: string | undefined) => {
    const s = String(href || "");
    const m = s.match(/^https:\/\/(?:[^@/]+@)?dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/?#]+)/)
      || s.match(/^https:\/\/([\w-]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/]+)\/_git\/([^/?#]+)/);
    if (!m) return "";
    try {
      const [org, project, name] = m.slice(1, 4).map((x) => decodeURIComponent(x));
      return [org, project, name].every((x) => AZ_SEG.test(x)) ? `${org}/${project}/${name}` : "";
    } catch { return ""; }
  };
  const repoOfPayload = (r: AzRepoRef | undefined) => nativeOfWeb(r?.webUrl) || nativeOfWeb(r?.remoteUrl);
  const branch = (ref: string | undefined) => String(ref || "").replace(/^refs\/heads\//, "");
  const login = (u: AzIdentity | undefined) => u?.uniqueName || u?.displayName || "";
  const normalize = (p: AzPull, repo: string, files?: PrFile[], commits?: PrCommit[]) => {
    const fork = repoOfPayload(p.forkSource?.repository);
    return pullRequest({
      number: p.pullRequestId, title: p.title, body: p.description, url: `${web(repo)}/pullrequest/${p.pullRequestId}`,
      author: login(p.createdBy), updatedAt: p.closedDate || p.creationDate, createdAt: p.creationDate,
      baseRefName: branch(p.targetRefName), headRefName: branch(p.sourceRefName), headRefOid: p.lastMergeSourceCommit?.commitId,
      headRepo: fork ? `${id}~${fork}` : repo,
      files, commits, state: ({ active: "OPEN", completed: "MERGED", abandoned: "CLOSED" } as Record<string, string>)[String(p.status)] || "OPEN", isDraft: !!p.isDraft,
      labels: (p.labels || []).filter((l) => l.active !== false).map((l) => ({ name: l.name })),
      // vote 0: not voted yet; 10 / 5 approved, -5 waiting for the author, -10 rejected
      ...(Array.isArray(p.reviewers) ? {
        reviewRequests: p.reviewers.filter((x) => !!x && !Number(x.vote)).map((x) => (x?.isContainer && x.displayName) || login(x || undefined)),
        reviewedBy: p.reviewers.filter((x) => !!x && !x.isContainer && !!Number(x.vote) && login(x) !== login(p.createdBy)).map((x) => login(x || undefined)),
      } : {}),
      mergedAt: p.status === "completed" ? p.closedDate : undefined,
    });
  };
  // One top-level thread comment; its id is "<thread>:<comment>" so it can be edited later.
  const toComment = (t: number, c: AzComment, n: number) => comment({ id: `${t}:${c.id}`, body: c.content, created_at: c.publishedDate, prNumber: n, userId: c.author?.id, login: login(c.author) });
  const blob = async (repo: string, objectId: string | undefined): Promise<BlobRead> => {
    if (!/^[0-9a-f]{40}$/i.test(String(objectId || ""))) return { text: null, binary: false };
    const buf = await api<Buffer>(`${g(repo)}/blobs/${objectId}?$format=octetstream`, { as: "buffer" });
    if (buf.length > 1e6 || isBinary(buf)) return { text: "", binary: true };
    return { text: buf.toString("utf8"), binary: false };
  };
  // Unified diff from change entries: [{ path, originalPath, changeType, objectId, originalObjectId }]
  const build = async (repo: string, entries: AzChange[], max = 300) => {
    const out: string[] = [];
    for (const e of entries.slice(0, max)) {
      const type = String(e.changeType || "");
      const path = String(e.item?.path || "").replace(/^\//, "");
      if (!path || e.item?.isFolder || e.item?.gitObjectType === "tree") continue;
      const oldPath = String(e.originalPath || e.sourceServerItem || e.item?.path || "").replace(/^\//, "");
      const added = /\badd\b/.test(type), deleted = /\bdelete\b/.test(type);
      const [a, b] = await Promise.all([added ? ({ text: null } as BlobRead) : blob(repo, e.item?.originalObjectId), deleted ? ({ text: null } as BlobRead) : blob(repo, e.item?.objectId)]);
      const section = fileDiff({ oldPath: added ? "" : oldPath, newPath: deleted ? "" : path, oldText: added ? null : a.text ?? "", newText: deleted ? null : b.text ?? "", binary: a.binary || b.binary });
      if (section) out.push(section);
    }
    return out.join("\n");
  };
  const lastIteration = async (repo: string, n: number) => {
    const its = (await api<AzList<AzIteration> | null>(`${g(repo)}/pullRequests/${n}/iterations`))?.value || [];
    return its.reduce<AzIteration | null>((m, x) => (!m || x.id > m.id ? x : m), null);
  };
  const changes = async (repo: string, n: number, it: AzIteration) => {
    const out: AzChange[] = [];
    for (let skip = 0; skip < 5000; skip += 1000) {
      const page = await api<{ changeEntries?: AzChange[] } | null>(`${g(repo)}/pullRequests/${n}/iterations/${it.id}/changes?$top=1000&$skip=${skip}&$compareTo=0`);
      const rows = page?.changeEntries || [];
      out.push(...rows);
      if (rows.length < 1000) break;
    }
    return out;
  };
  // A review reads the PR and then its diff; building the diff costs two blob reads per file, so it is kept per head.
  const diffs = new Map<string, Promise<string>>();
  const prDiff = async (repo: string, n: number, it0?: AzIteration | null) => {
    const it = it0 || (await lastIteration(repo, n));
    if (!it) return "";
    const key = `${repo}#${n}@${it.sourceRefCommit?.commitId || it.id}`;
    if (!diffs.has(key)) {
      diffs.set(key, build(repo, await changes(repo, n, it)));
      if (diffs.size > 20) diffs.delete(diffs.keys().next().value!); // over 20 entries: the first key exists
    }
    return diffs.get(key)!.catch((e: unknown) => { diffs.delete(key); throw e; }); // set just above
  };
  const threads = async (repo: string, n: number) => (await api<AzList<AzThread> | null>(`${g(repo)}/pullRequests/${n}/threads`))?.value || [];
  const comments = async (repo: string, n: number) => (await threads(repo, n))
    .filter((t): t is AzThread & { comments: AzComment[] } => !t.isDeleted && !t.threadContext && !!t.comments?.length)
    .map((t) => { const c = t.comments.find((x) => !x.parentCommentId) || t.comments[0]; return c.isDeleted || c.commentType === "system" ? null : toComment(t.id, c, n); })
    .filter((c): c is ForgeComment => Boolean(c));
  const me = async (repo: string): Promise<ForgeUser | null> => { const d = await api<{ authenticatedUser?: { id?: string } } | null>(`${enc(parts(repo)[0])}/_apis/connectionData?api-version=7.1-preview`).catch(() => null); return d?.authenticatedUser ? { id: d.authenticatedUser.id, login: "" } : null; };
  const ids = async (repo: string) => { const x = await api<AzGitRepo>(g(repo)); return { repositoryId: x.id, projectId: x.project?.id }; };
  const EVENTS = ["git.pullrequest.created", "git.pullrequest.updated", "ms.vss-code.git-pullrequest-comment-event"];
  return {
    id, kind: "azure", api, normalize,
    prUrl: (repo, n) => `${web(repo)}/pullrequest/${n}`,
    issueUrl: (repo, n) => { const [org, project] = parts(repo); return `${AZ}/${enc(org)}/${enc(project)}/_workitems/edit/${n}`; },
    repoUrl: web,
    // refs/pull/<n>/merge is a merge commit, not the head: the source branch, from the fork when there is one
    fetchSource(repo, _n, head) {
      const src = sourceBranch(id, repo, head, (x) => { const s = x.split("/"); return s.length === 3 && s.every((y) => AZ_SEG.test(y)); });
      return { url: web(src.repo), header: f.auth(), ref: src.ref };
    },
    parsePr(u) {
      const m = u.pathname.match(/^\/([^/]+)\/([^/]+)\/_git\/([^/]+)\/pullrequest\/([1-9]\d*)$/);
      if (!m) return null;
      const segs = m.slice(1, 4).map((s) => { try { return decodeURIComponent(s); } catch { return ""; } });
      if (!segs.every((s) => AZ_SEG.test(s)) || segs.map(enc).join("/") !== m.slice(1, 4).join("/")) return null;
      return { native: segs.join("/"), number: Number(m[4]) };
    },
    parseRepo(rest) {
      const m = rest.match(/^([^/]+)\/([^/]+)\/_git\/([^/?#]+)(?:[/?].*)?$/) || rest.match(/^([^/]+)\/([^/]+)\/([^/]+)$/);
      if (!m) return null;
      const segs = m.slice(1, 4).map((s) => { try { return decodeURIComponent(s); } catch { return ""; } });
      return segs.every((s) => AZ_SEG.test(s)) ? segs.join("/") : null;
    },
    async test() {
      if (!f.orgs?.length) throw new Error("Add the Azure DevOps organizations to read");
      for (const org of f.orgs) await api(`${enc(org)}/_apis/projects?$top=1`);
      return `Connected to Azure DevOps (${f.orgs.join(", ")})`;
    },
    me,
    async listRepos() {
      const out: string[] = [];
      for (const org of f.orgs || []) {
        for (const x of (await api<AzList<AzGitRepo> | null>(`${enc(org)}/_apis/git/repositories`))?.value || []) {
          if (!x.isDisabled && AZ_SEG.test(x.project?.name || "") && AZ_SEG.test(x.name || "")) out.push(`${id}~${org}/${x.project.name}/${x.name}`);
        }
      }
      return out;
    },
    repoExists: (repo) => api(g(repo)).then(() => true),
    async pr(repo, n) {
      const [p, it, cs] = await Promise.all([api<AzPull>(`${g(repo)}/pullrequests/${n}`), lastIteration(repo, n), api<AzList<AzCommit> | null>(`${g(repo)}/pullRequests/${n}/commits?$top=500`)]);
      const commits = (cs?.value || []).reverse().map((c) => commit(c.commitId, c.comment, c.author?.name, c.author?.date));
      if (commits.length && p.lastMergeSourceCommit?.commitId && commits.at(-1)?.oid !== p.lastMergeSourceCommit.commitId) throw new Error("Azure DevOps is updating this pull request after a push. Retry the review shortly.");
      return normalize(p, repo, diffStats(await prDiff(repo, n, it)), commits);
    },
    diff: (repo, n) => prDiff(repo, n),
    openPrs: async (repo) => ((await api<AzList<AzPull> | null>(`${g(repo)}/pullrequests?searchCriteria.status=active&$top=200`))?.value || []).map((p) => normalize(p, repo)),
    mergedPrs: async (repo) => ((await api<AzList<AzPull> | null>(`${g(repo)}/pullrequests?searchCriteria.status=completed&$top=${MERGED_MAX}`))?.value || []).map((p) => normalize(p, repo)),
    async file(repo, path, ref = "") {
      if (!safeFile(path)) return null;
      const version = ref ? `&versionDescriptor.version=${enc(ref)}&versionDescriptor.versionType=${isSha(ref) ? "commit" : "branch"}` : "";
      const item = await orNull(api<{ content?: unknown } | null>(`${g(repo)}/items?path=${enc(`/${path}`)}&includeContent=true${version}`));
      return item && typeof item.content === "string" ? item.content : null;
    },
    async baseCommits(repo, b, n = 8) {
      const rows = (await api<AzList<AzCommit> | null>(`${g(repo)}/commits?searchCriteria.itemVersion.version=${enc(b)}&searchCriteria.$top=${n}`))?.value || [];
      return rows.map((c) => ({ sha: String(c.commitId || "").slice(0, 7), message: firstLine(c.comment).trim(), author: c.author?.name || "" }));
    },
    // Code Search on almsearch.dev.azure.com, narrowed to the project and repository. null: the organization has not
    // installed the Code Search extension (400/404).
    async searchCode(repo, term, limit = 5) {
      if (!f.token) throw new Error(`Configure an access token in Admin / Git providers / ${f.label}`);
      const [org, project, name] = parts(repo);
      const res = await http(f, `${AZ_SEARCH}/${enc(org)}/${enc(project)}/_apis/search/codesearchresults?api-version=7.1`, {
        method: "POST", what: "search/codesearchresults",
        body: { searchText: term, $skip: 0, $top: Math.min(20, limit), filters: { Project: [project], Repository: [name] }, includeFacets: false },
      }).catch((e: unknown) => { if ([400, 404].includes(statusOf(e) ?? 0)) return undefined; throw e; }) as { results?: AzCodeHit[] } | null | undefined;
      if (res === undefined) return null;
      return (Array.isArray(res?.results) ? res.results : [])
        .filter((v) => !!v && (!v.repository?.name || v.repository.name.toLowerCase() === name.toLowerCase()))
        .slice(0, limit).map((v): CodeHit => {
          const content = Array.isArray(v.matches?.content) ? v.matches.content : [];
          const m = content.find((x) => Number(x?.line) > 0) || content[0];
          const snippet = typeof m?.codeSnippet === "string" ? m.codeSnippet.split("\n").find((l) => l.includes(term)) || "" : "";
          return { path: String(v.path || "").replace(/^\//, ""), line: Number(m?.line) > 0 ? Number(m?.line) : 0, snippet };
        }).filter((h) => safeFile(h.path));
    },
    async compare(repo, from, to) {
      const d = await api<{ changes?: AzChange[] } | null>(`${g(repo)}/diffs/commits?baseVersion=${enc(from)}&baseVersionType=commit&targetVersion=${enc(to)}&targetVersionType=commit&diffCommonCommit=true&$top=1000`);
      // the diffs endpoint lists items with objectIds; the changes shape matches the iteration one
      return build(repo, (d?.changes || []).map((c) => ({ ...c, item: { ...c.item } })));
    },
    async issue(repo, n) {
      const [org, project] = parts(repo);
      const w = await orNull(api<AzWorkItem | null>(`${enc(org)}/${enc(project)}/_apis/wit/workitems/${n}`)).catch((e: unknown) => { if (statusOf(e) === 403) return null; throw e; });
      const x = w?.fields;
      if (!x) return null;
      const text = String(x["System.Description"] || "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
      return { number: w.id, title: x["System.Title"], body: text, state: x["System.State"], url: `${AZ}/${enc(org)}/${enc(project)}/_workitems/edit/${n}`, labels: String(x["System.Tags"] || "").split(";").map((t) => t.trim()).filter(Boolean) };
    },
    // A pull request status (what branch policies read) when the PR is known, else a commit status.
    async status(repo, sha, s, n) {
      const [genre, ...name] = s.context.split("/");
      const body = { state: STATE.azure[s.state] || "error", description: s.description, targetUrl: s.target_url, context: { genre: name.length ? genre : "codeotter", name: name.join("/") || genre } };
      if (n) {
        const it = await lastIteration(repo, n);
        return api(`${g(repo)}/pullRequests/${n}/statuses`, { method: "POST", body: { ...body, ...(it ? { iterationId: it.id } : {}) } });
      }
      return api(`${g(repo)}/commits/${enc(sha)}/statuses`, { method: "POST", body });
    },
    comments,
    // closed: an informational thread must not block a "resolve all comments" policy
    comment: (repo, n, body) => api(`${g(repo)}/pullRequests/${n}/threads`, { method: "POST", body: { comments: [{ parentCommentId: 0, content: body, commentType: 1 }], status: "closed" } }),
    editComment(repo, n, cid, body) {
      const [t, c] = String(cid).split(":").map(Number);
      if (!Number.isSafeInteger(t) || !Number.isSafeInteger(c)) throw new Error("Invalid Azure DevOps comment id");
      return api(`${g(repo)}/pullRequests/${n}/threads/${t}/comments/${c}`, { method: "PATCH", body: { content: body } });
    },
    async inline(repo, n, list0) {
      const failed: typeof list0 = [];
      for (const c of list0) {
        try {
          await api(`${g(repo)}/pullRequests/${n}/threads`, { method: "POST", body: {
            comments: [{ parentCommentId: 0, content: c.body, commentType: 1 }], status: "active",
            threadContext: { filePath: `/${c.path}`, rightFileStart: { line: c.startLine || c.line, offset: 1 }, rightFileEnd: { line: c.line, offset: 1 } },
          } });
        } catch (e) {
          if (![400, 422].includes(statusOf(e) ?? 0)) throw e;
          failed.push(c);
        }
      }
      return failed;
    },
    multiLineSuggestions: true,
    // An inline thread whose first comment this token wrote gets the note as a reply and moves from active to fixed.
    async resolveInline(repo, n, ours, note) {
      const self = await me(repo);
      const open = (await threads(repo, n)).flatMap((t) => {
        const c = t.comments?.find((x) => !x.parentCommentId);
        const mine = !t.isDeleted && !!t.threadContext && ["active", "pending"].includes(String(t.status || "")) && !!c && !c.isDeleted
          && (!self?.id || c.author?.id === self.id) && ours(String(c.content || "")) && Number.isSafeInteger(Number(t.id)) && Number.isSafeInteger(Number(c.id));
        return mine && c ? [{ thread: Number(t.id), first: Number(c.id) }] : [];
      });
      for (const { thread, first } of open) {
        await api(`${g(repo)}/pullRequests/${n}/threads/${thread}/comments`, { method: "POST", body: { parentCommentId: first, content: note, commentType: 1 } });
        await api(`${g(repo)}/pullRequests/${n}/threads/${thread}`, { method: "PATCH", body: { status: "fixed" } });
      }
      return open.length;
    },
    // Threads anchored on a file line, oldest comment first. Ids are "<thread>:<comment>", as comments() and the comment
    // webhook give them; line < 0 is a line on the old side.
    async reviewThreads(repo, n) {
      return (await threads(repo, n)).flatMap((t) => {
        const ctx = t.threadContext;
        const path = String(ctx?.filePath || "").replace(/^\//, "");
        const right = Number(ctx?.rightFileEnd?.line || ctx?.rightFileStart?.line) || 0, left = Number(ctx?.leftFileEnd?.line || ctx?.leftFileStart?.line) || 0;
        const line = right > 0 ? right : left > 0 ? -left : 0;
        if (t.isDeleted || !line || !safeFile(path) || !Number.isSafeInteger(Number(t.id))) return [];
        const rows = (t.comments || []).filter((c) => !!c && !c.isDeleted && c.commentType !== "system" && Number.isSafeInteger(Number(c.id)))
          .map((c): ThreadComment => ({ id: `${Number(t.id)}:${Number(c.id)}`, body: String(c.content || ""), created_at: when(c.publishedDate), user: { id: c.author?.id ?? "", login: login(c.author) }, bot: false, path, line, hunk: "", thread: String(Number(t.id)) }))
          .sort(byTime);
        return rows.length ? [rows] : [];
      });
    },
    replyInThread(repo, n, root, body) {
      const m = String(root.id).match(/^([1-9]\d*):([1-9]\d*)$/);
      if (!m) throw new Error("Invalid Azure DevOps comment id");
      return api(`${g(repo)}/pullRequests/${n}/threads/${Number(m[1])}/comments`, { method: "POST", body: { parentCommentId: Number(m[2]), content: body, commentType: 1 } });
    },
    async setBody(repo, n, body) {
      if (body.length > AZURE_MAX_DESCRIPTION) throw new Error(`Azure DevOps limits a pull request description to ${AZURE_MAX_DESCRIPTION} characters (this one is ${body.length})`);
      return api(`${g(repo)}/pullrequests/${n}`, { method: "PATCH", body: { description: body } });
    },
    async commentsSince(repo, since) {
      const t = Date.parse(since);
      const prs = ((await api<AzList<AzPull> | null>(`${g(repo)}/pullrequests?searchCriteria.status=active&$top=100`))?.value || []).slice(0, 30);
      const out: ForgeComment[] = [];
      for (const p of prs) {
        for (const th of await threads(repo, p.pullRequestId)) {
          if (th.isDeleted) continue;
          for (const c of th.comments || []) if (!c.isDeleted && c.commentType !== "system" && Date.parse(c.publishedDate) > t) out.push(toComment(th.id, c, p.pullRequestId));
        }
      }
      return out;
    },
    // Only members can comment on a private project's pull requests; public projects take commands from nobody.
    async trusted(repo) {
      const [org, project] = parts(repo);
      const p = await api<{ visibility?: string } | null>(`${enc(org)}/_apis/projects/${enc(project)}`).catch((e: unknown) => { if ([401, 403, 404].includes(statusOf(e) ?? 0)) return null; throw e; });
      return p?.visibility === "private";
    },
    // Individual reviewers only, matched by identity id: group (container) reviewers are not expanded.
    async requestedReviewer(repo, n, c) {
      const who = String(c.user?.id || "");
      if (!who) return false;
      const p = await api<AzPull | null>(`${g(repo)}/pullrequests/${n}`);
      return (p?.reviewers || []).some((x) => !!x && !x.isContainer && x.id === who);
    },
    react: () => null,
    // Service hook subscriptions, one per event, recognised by URL and repository. Azure cannot sign a delivery: the
    // secret travels in a header (X-CodeOtter-Secret) and is compared in constant time.
    async ensureHook(repo, url, secret) {
      const [org] = parts(repo);
      const { repositoryId, projectId } = await ids(repo);
      const subs = (await api<AzList<AzSubscription> | null>(`${enc(org)}/_apis/hooks/subscriptions`))?.value || [];
      const mine = subs.filter((s) => s.consumerInputs?.url === url && s.publisherInputs?.repository === repositoryId);
      let added = false;
      for (const eventType of EVENTS.filter((e) => !mine.some((s) => s.eventType === e))) {
        await api(`${enc(org)}/_apis/hooks/subscriptions`, { method: "POST", body: {
          publisherId: "tfs", eventType, resourceVersion: eventType.startsWith("ms.vss-code.") ? "1.0-preview.1" : "1.0", consumerId: "webHooks", consumerActionId: "httpRequest",
          publisherInputs: { projectId, repository: repositoryId },
          consumerInputs: { url, httpHeaders: `X-CodeOtter-Secret:${secret}`, resourceDetailsToSend: "all", messagesToSend: "none", detailedMessagesToSend: "none" },
        } });
        added = true;
      }
      return added;
    },
    async removeHook(repo, url) {
      const [org] = parts(repo);
      const { repositoryId } = await ids(repo).catch((): { repositoryId?: string } => ({}));
      if (!repositoryId) return;
      const subs = (await api<AzList<AzSubscription> | null>(`${enc(org)}/_apis/hooks/subscriptions`).catch(() => null))?.value || [];
      for (const s of subs) if (s.consumerInputs?.url === url && s.publisherInputs?.repository === repositoryId && /^[0-9a-f-]{36}$/i.test(String(s.id))) await api(`${enc(org)}/_apis/hooks/subscriptions/${s.id}`, { method: "DELETE" }).catch(() => {});
    },
    // One push makes the fix commit on the head commit and moves the branch to it (a re-run needs force-push permission).
    stacked: {
      async findFixPr(repo, base, prefix) {
        const rows = (await api<AzList<AzPull> | null>(`${g(repo)}/pullrequests?searchCriteria.status=active&searchCriteria.targetRefName=${enc(`refs/heads/${base}`)}&$top=200`))?.value || [];
        const p = rows.find((x) => !x.forkSource && branch(x.targetRefName) === base && branch(x.sourceRefName).startsWith(prefix) && FIX_BRANCH_RE.test(branch(x.sourceRefName)));
        return p ? { number: p.pullRequestId, url: `${web(repo)}/pullrequest/${p.pullRequestId}`, branch: branch(p.sourceRefName) } : null;
      },
      async commit(repo, c) {
        if (!isSha(c.headSha)) throw new Error("Invalid head commit");
        const name = `refs/heads/${c.branch}`;
        const refs = (await api<AzList<{ name?: string; objectId?: string }> | null>(`${g(repo)}/refs?filter=${enc(`heads/${c.branch}`)}`))?.value || [];
        const tip = refs.find((x) => x.name === name)?.objectId || "0".repeat(40);
        await api(`${g(repo)}/pushes`, { method: "POST", body: {
          refUpdates: [{ name, oldObjectId: tip }],
          commits: [{ comment: c.message, parents: [c.headSha], changes: c.files.map((x) => {
            if (!safeFile(x.path)) throw new Error("Invalid file path");
            return { changeType: "edit", item: { path: `/${x.path}` }, newContent: { content: b64(x.content), contentType: "base64encoded" } };
          }) }],
        } });
      },
      async openPr(repo, o) {
        const p = await api<AzPull>(`${g(repo)}/pullrequests`, { method: "POST", body: { sourceRefName: `refs/heads/${o.branch}`, targetRefName: `refs/heads/${o.base}`, title: o.title, description: o.body.slice(0, AZURE_MAX_DESCRIPTION) } });
        return { number: p.pullRequestId, url: `${web(repo)}/pullrequest/${p.pullRequestId}`, branch: o.branch };
      },
      editPr: (repo, n, o) => api(`${g(repo)}/pullrequests/${n}`, { method: "PATCH", body: { title: o.title, description: o.body.slice(0, AZURE_MAX_DESCRIPTION) } }),
    },
    secretHeader: "x-codeotter-secret",
    hookMeta: () => ({ event: "", delivery: "", signature: "" }), // both come from the body
    hookBody: (x: AzEvent | null | undefined) => ({ event: String(x?.eventType || ""), delivery: String(x?.id || x?.notificationId || "") }),
    route(event: string, x: AzEvent | null | undefined) {
      const res = x?.resource;
      if (event === "git.pullrequest.created" || event === "git.pullrequest.updated") {
        const repo = `${id}~${repoOfPayload(res?.repository)}`;
        return res?.pullRequestId && res.status === "active" && repo !== `${id}~` ? { repo, pr: normalize(res, repo) } : null;
      }
      if (event === "ms.vss-code.git-pullrequest-comment-event") {
        const p = res?.pullRequest, c = res?.comment;
        const repo = `${id}~${repoOfPayload(p?.repository)}`;
        const thread = Number((String(c?._links?.threads?.href || "").match(/\/threads\/(\d+)/) || [])[1]);
        if (!p?.pullRequestId || !c?.id || !thread || repo === `${id}~` || c.commentType === "system") return null;
        // a reply (it has a parent): maybe one under CodeOtter's inline comment
        return { repo, comment: toComment(thread, c, p.pullRequestId), ...(Number(c.parentCommentId) > 0 ? { inThread: true } : {}) };
      }
      return null;
    },
  };
}

// =====================================================================================================================
// GitLab (gitlab.com or self-managed, /api/v4). A personal, group or project access token (Bearer). Projects live under
// nested groups, so the native part is group[/subgroup...]/project and goes to the API URL-encoded as one :id segment.
interface GlUser { id?: number; username?: string; name?: string }
interface GlMr {
  iid: number; title?: string; description?: string; author?: GlUser; updated_at?: string; created_at?: string; web_url?: string;
  target_branch?: string; source_branch?: string; sha?: string; last_commit?: { id?: string };
  source_project_id?: number; target_project_id?: number; state?: string; draft?: boolean; work_in_progress?: boolean;
  labels?: (string | { title?: string; name?: string })[]; diff_refs?: { base_sha?: string; start_sha?: string; head_sha?: string };
  reviewers?: (GlUser | null)[]; merged_at?: string | null;
}
interface GlDiff { old_path?: string; new_path?: string; diff?: string; new_file?: boolean; deleted_file?: boolean; renamed_file?: boolean }
interface GlCommit { id: string; message?: string; title?: string; author_name?: string; committed_date?: string; authored_date?: string }
interface GlNote {
  id: number; body?: string; note?: string; created_at?: string; author?: GlUser; author_id?: number; system?: boolean; type?: string | null; noteable_type?: string; noteable_iid?: number;
  resolvable?: boolean; resolved?: boolean; position?: { new_path?: string; old_path?: string; new_line?: number | null; old_line?: number | null };
}
interface GlDiscussion { id?: string; notes?: GlNote[] }
const GL_DISCUSSION = /^[0-9a-f]{8,64}$/i;
interface GlProject { path_with_namespace?: string; default_branch?: string }
interface GlIssue { iid?: number; title?: string; description?: string; state?: string; web_url?: string; labels?: string[] }
interface GlHook { id?: number; url?: string }
interface GlEvent { object_kind?: string; project?: GlProject; user?: GlUser; object_attributes?: GlMr & GlNote & { action?: string }; merge_request?: GlMr }
const GL_SEG = "[\\w][\\w.-]*";
const GL_PATH = new RegExp(`^${GL_SEG}(?:/${GL_SEG}){1,19}$`);
// Webhook payloads date things "2026-11-20 10:00:00 UTC"; the REST API answers ISO 8601.
const glDate = (s: string | undefined) => String(s || "").replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC$/, "$1T$2Z");
const GL_STATE: Record<string, string> = { success: "success", failure: "failed", error: "failed", pending: "running" };
interface GlBlob { path?: string; filename?: string; startline?: number; data?: string }
function gitlab(id: string, f: AuthedConfig): Forge {
  f.auth = () => `Bearer ${f.token}`;
  const api = <T = unknown>(path: string, opts: ApiOptions = {}): Promise<T> => {
    if (!f.url) throw new Error(`Set the ${f.label} server under Admin / Git providers`);
    if (!/^(?:user$|projects(?:\/|\?|$))/.test(path) || path.split(/[/?]/).some((p) => p === "." || p === "..")) throw new Error("Invalid git server API path");
    if (!f.token) throw new Error(`Configure an access token in Admin / Git providers / ${f.label}`);
    return http(f, `${f.url}/api/v4/${path}`, { ...opts, what: path.split("?")[0] }) as Promise<T>;
  };
  const list = async <T = unknown>(path: string, max = 2000): Promise<T[]> => {
    const rows: T[] = [];
    for (let page = 1; rows.length < max; page++) {
      const batch = await api<T[]>(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      if (!Array.isArray(batch)) throw new Error("Invalid git server list response");
      rows.push(...batch);
      if (batch.length < 100) break;
    }
    return rows.slice(0, max);
  };
  const p = (repo: string) => `projects/${enc(native(repo))}`;
  const web = (repo: string) => `${f.url}/${native(repo)}`;
  const label = (l: string | { title?: string; name?: string }) => (typeof l === "string" ? l : l?.title || l?.name || "");
  const normalize = (m: GlMr, repo: string, files?: PrFile[], commits?: PrCommit[]) => pullRequest({
    number: m.iid, title: m.title, body: m.description, url: `${web(repo)}/-/merge_requests/${m.iid}`,
    author: m.author?.username, updatedAt: glDate(m.updated_at), createdAt: glDate(m.created_at),
    baseRefName: m.target_branch, headRefName: m.source_branch, headRefOid: m.sha || m.last_commit?.id,
    headRepo: repo, files, commits,
    state: ({ opened: "OPEN", merged: "MERGED", closed: "CLOSED", locked: "OPEN" } as Record<string, string>)[String(m.state)] || "OPEN",
    isDraft: !!(m.draft || m.work_in_progress), labels: (m.labels || []).map(label).filter(Boolean).map((name) => ({ name })),
    // assigned reviewers; whether each has reviewed needs a call per merge request, so all of them count as pending
    ...(Array.isArray(m.reviewers) ? { reviewRequests: m.reviewers.map((u) => u?.username) } : {}),
    mergedAt: m.merged_at ? glDate(m.merged_at) : undefined,
  });
  const toComment = (c: GlNote, n: number, author?: GlUser) => comment({ id: c.id, body: c.body ?? c.note, created_at: glDate(c.created_at), prNumber: n, userId: c.author?.id ?? author?.id ?? c.author_id, login: c.author?.username || author?.username });
  // GitLab's per-file diffs (the hunks without headers) -> unified text
  const unified = (diffs: GlDiff[]) => diffs.map((d) => {
    const a = d.old_path || d.new_path || "", b = d.new_path || d.old_path || "";
    const head = [`diff --git a/${a} b/${b}`, ...(d.new_file ? ["new file mode 100644"] : []), ...(d.deleted_file ? ["deleted file mode 100644"] : []), ...(d.renamed_file && a !== b ? [`rename from ${a}`, `rename to ${b}`] : [])];
    const body = String(d.diff || "").replace(/\n$/, "");
    if (!body) return head.join("\n");
    return [...head, `--- ${d.new_file ? "/dev/null" : `a/${a}`}`, `+++ ${d.deleted_file ? "/dev/null" : `b/${b}`}`, body].join("\n");
  }).join("\n");
  // merge_requests/:iid/diffs (GitLab 15.7+), else the older /changes
  const prDiffs = async (repo: string, n: number) => {
    const path = `${p(repo)}/merge_requests/${n}`;
    try { return await list<GlDiff>(`${path}/diffs`, 3000); } catch (e) {
      if (statusOf(e) !== 404) throw e;
      return (await api<{ changes?: GlDiff[] } | null>(`${path}/changes`))?.changes || [];
    }
  };
  const notes = async (repo: string, n: number) => (await list<GlNote>(`${p(repo)}/merge_requests/${n}/notes?sort=asc&order_by=created_at`))
    .filter((c) => !c.system);
  const discussions = (repo: string, n: number) => list<GlDiscussion>(`${p(repo)}/merge_requests/${n}/discussions`, 1000);
  // Developer (30) or higher on the project, directly or through a group.
  const DEVELOPER = 30;
  return {
    id, kind: "gitlab", api, list, normalize,
    prUrl: (repo, n) => `${web(repo)}/-/merge_requests/${n}`,
    issueUrl: (repo, n) => `${web(repo)}/-/issues/${n}`,
    repoUrl: web,
    fetchSource: (repo, n) => ({ url: `${web(repo)}.git`, header: basic("oauth2", f.token), ref: `refs/merge-requests/${n}/head` }),
    parsePr(u) {
      const m = u.pathname.match(new RegExp(`^/(${GL_SEG}(?:/${GL_SEG}){1,19})/-/merge_requests/([1-9]\\d*)$`));
      return m ? { native: m[1], number: Number(m[2]) } : null;
    },
    parseRepo(rest) { const s = rest.replace(/\/-(?:\/.*)?$/, "").replace(/\.git$/, ""); return GL_PATH.test(s) ? s : null; },
    async test() {
      const u = await api<GlUser | null>("user");
      return `Connected to ${f.label}${u?.username ? ` as ${u.username}` : ""}`;
    },
    me: async () => { const u = await api<GlUser | null>("user"); return { id: u?.id, login: u?.username || "" }; },
    listRepos: async () => (await list<GlProject>(`projects?membership=true&min_access_level=${DEVELOPER}&archived=false&simple=true`, 5000))
      .map((x) => String(x.path_with_namespace || "")).filter((x) => GL_PATH.test(x)).map((x) => `${id}~${x}`),
    repoExists: (repo) => api(p(repo)).then(() => true),
    async pr(repo, n) {
      const path = `${p(repo)}/merge_requests/${n}`;
      const [m, diffs, commits] = await Promise.all([api<GlMr>(path), prDiffs(repo, n), list<GlCommit>(`${path}/commits`, 500)]);
      if (commits.length && m.sha && !commits.some((c) => c.id === m.sha)) throw new Error("GitLab is updating this merge request after a push. Retry the review shortly.");
      const pr = normalize(m, repo, diffStats(unified(diffs)),
        // newest first from the server; the incremental engine expects oldest first
        commits.reverse().map((c) => commit(c.id, c.message || c.title, c.author_name, c.committed_date || c.authored_date)));
      // A fork's content is read from the fork.
      if (m.source_project_id && m.target_project_id && m.source_project_id !== m.target_project_id) {
        const src = await api<GlProject | null>(`projects/${Number(m.source_project_id)}`).catch(() => null);
        if (src?.path_with_namespace && GL_PATH.test(src.path_with_namespace)) pr.headRepo = `${id}~${src.path_with_namespace}`;
      }
      return pr;
    },
    diff: async (repo, n) => unified(await prDiffs(repo, n)),
    openPrs: async (repo) => (await list<GlMr>(`${p(repo)}/merge_requests?state=opened`, 200)).map((m) => normalize(m, repo)),
    mergedPrs: async (repo) => (await list<GlMr>(`${p(repo)}/merge_requests?state=merged&order_by=updated_at&sort=desc`, MERGED_MAX)).slice(0, MERGED_MAX).map((m) => normalize(m, repo)),
    async file(repo, path, ref = "") {
      if (!safeFile(path)) return null;
      const at = ref || (await api<GlProject>(p(repo))).default_branch;
      if (!at) return null;
      return orNull(api<string>(`${p(repo)}/repository/files/${enc(path)}/raw?ref=${enc(at)}`, { as: "text" }));
    },
    async baseCommits(repo, branch, n = 8) {
      const rows = await api<GlCommit[]>(`${p(repo)}/repository/commits?ref_name=${enc(branch)}&per_page=${n}`);
      return (Array.isArray(rows) ? rows : []).map((c) => ({ sha: String(c.id || "").slice(0, 7), message: firstLine(c.title || c.message).trim(), author: c.author_name || "" }));
    },
    async searchCode(repo, term, limit = 5) {
      const rows = await api<GlBlob[] | null>(`${p(repo)}/search?scope=blobs&search=${enc(term)}&per_page=${Math.min(20, limit)}`);
      return (Array.isArray(rows) ? rows : []).slice(0, limit).map((b): CodeHit => {
        const lines = String(b.data || "").split("\n");
        const at = Math.max(0, lines.findIndex((l) => l.includes(term)));
        return { path: String(b.path || b.filename || ""), line: (Number(b.startline) || 1) + at, snippet: lines[at] || "" };
      }).filter((h) => safeFile(h.path));
    },
    compare: async (repo, from, to) => unified((await api<{ diffs?: GlDiff[] } | null>(`${p(repo)}/repository/compare?from=${enc(from)}&to=${enc(to)}`))?.diffs || []),
    async issue(repo, n) {
      const i = await orNull(api<GlIssue | null>(`${p(repo)}/issues/${n}`)).catch((e: unknown) => { if (statusOf(e) === 403) return null; throw e; });
      return i?.iid ? { number: i.iid, title: i.title, body: i.description, state: i.state, url: `${web(repo)}/-/issues/${n}`, labels: (i.labels || []).map(String) } : null;
    },
    status(repo, sha, s) {
      if (!isSha(sha)) throw new Error("Invalid commit SHA");
      return api(`${p(repo)}/statuses/${sha}`, { method: "POST", body: { state: GL_STATE[s.state] || "failed", name: s.context, description: s.description, target_url: s.target_url } });
    },
    comments: async (repo, n) => (await notes(repo, n)).filter((c) => c.type !== "DiffNote" && c.type !== "DiscussionNote").map((c) => toComment(c, n)),
    comment: (repo, n, body) => api(`${p(repo)}/merge_requests/${n}/notes`, { method: "POST", body: { body } }),
    editComment: (repo, n, cid, body) => api(`${p(repo)}/merge_requests/${n}/notes/${Number(cid)}`, { method: "PUT", body: { body } }),
    // One discussion per finding, anchored on the new line against the MR's diff refs. A multi-line fix is GitLab's
    // ```suggestion:-N+0``` (N lines above the anchor). A line GitLab cannot anchor (400) goes to the fallback comment.
    async inline(repo, n, list0) {
      const refs = (await api<GlMr>(`${p(repo)}/merge_requests/${n}`)).diff_refs;
      if (!refs?.base_sha || !refs.head_sha) return list0;
      const failed: typeof list0 = [];
      for (const c of list0) {
        const above = c.startLine && c.startLine < c.line ? c.line - c.startLine : 0;
        const body = c.body.replace(/^```suggestion$/m, `\`\`\`suggestion:-${above}+0`);
        try {
          await api(`${p(repo)}/merge_requests/${n}/discussions`, { method: "POST", body: { body, position: {
            position_type: "text", base_sha: refs.base_sha, start_sha: refs.start_sha || refs.base_sha, head_sha: refs.head_sha,
            old_path: c.path, new_path: c.path, new_line: c.line,
          } } });
        } catch (e) {
          if (![400, 422].includes(statusOf(e) ?? 0)) throw e;
          failed.push(c);
        }
      }
      return failed;
    },
    multiLineSuggestions: true,
    // Diff discussions CodeOtter opened: resolved when the token may (Developer and up), else answered with the note.
    async resolveInline(repo, n, ours, note) {
      const me = await api<GlUser | null>("user");
      if (!me?.id) return 0;
      let done = 0;
      for (const d of await discussions(repo, n)) {
        const first = d.notes?.[0];
        if (!first || !GL_DISCUSSION.test(String(d.id)) || first.author?.id !== me.id || !first.resolvable || first.resolved || !ours(String(first.body || ""))) continue;
        const at = `${p(repo)}/merge_requests/${n}/discussions/${String(d.id)}`;
        try {
          await api(at, { method: "PUT", body: { resolved: true } });
        } catch (e) {
          if (statusOf(e) !== 403) throw e;
          await api(`${at}/notes`, { method: "POST", body: { body: note } });
        }
        done++;
      }
      return done;
    },
    // Diff discussions as review threads, oldest note first; a reply goes into the discussion.
    async reviewThreads(repo, n) {
      return (await discussions(repo, n)).filter((d) => GL_DISCUSSION.test(String(d.id)) && d.notes?.[0]?.type === "DiffNote").map((d) => (d.notes || [])
        .filter((c) => !c.system && Number.isSafeInteger(Number(c.id)))
        .map((c): ThreadComment => {
          const pos = c.position || d.notes?.[0]?.position || {};
          return {
            id: c.id, body: String(c.body ?? c.note ?? ""), created_at: glDate(c.created_at), user: { id: c.author?.id ?? "", login: c.author?.username || "" }, bot: false,
            path: String(pos.new_path || pos.old_path || ""), line: Number(pos.new_line) > 0 ? Number(pos.new_line) : -Number(pos.old_line || 0), hunk: "", thread: String(d.id),
          };
        })
        .sort((a, b) => a.created_at.localeCompare(b.created_at) || Number(a.id) - Number(b.id)));
    },
    replyInThread(repo, n, root, body) {
      if (!GL_DISCUSSION.test(String(root.thread || ""))) throw new Error("Invalid discussion id");
      return api(`${p(repo)}/merge_requests/${n}/discussions/${String(root.thread)}/notes`, { method: "POST", body: { body } });
    },
    // award emoji on a diff note
    async reactions(repo, n, c) {
      if (!Number.isSafeInteger(Number(c.id))) return { up: 0, down: 0 };
      const rows = await orNull(api<{ name?: unknown }[] | null>(`${p(repo)}/merge_requests/${n}/notes/${Number(c.id)}/award_emoji`));
      return countReactions((Array.isArray(rows) ? rows : []).map((x) => x?.name));
    },
    setBody: (repo, n, body) => api(`${p(repo)}/merge_requests/${n}`, { method: "PUT", body: { description: body } }),
    async commentsSince(repo, since) {
      const t = Date.parse(since);
      const mrs = await list<GlMr>(`${p(repo)}/merge_requests?state=opened&updated_after=${enc(new Date(t).toISOString())}&order_by=updated_at`, 30);
      const out: ForgeComment[] = [];
      for (const m of mrs) out.push(...(await notes(repo, m.iid)).filter((c) => Date.parse(glDate(c.created_at)) > t).map((c) => toComment(c, m.iid)));
      return out;
    },
    async trusted(repo, c) {
      const uid = Number(c.user?.id);
      if (!Number.isSafeInteger(uid) || uid <= 0) return false;
      const m = await api<{ access_level?: number; state?: string } | null>(`${p(repo)}/members/all/${uid}`).catch((e: unknown) => { if ([401, 403, 404].includes(statusOf(e) ?? 0)) return null; throw e; });
      return Number(m?.access_level) >= DEVELOPER && (m?.state ?? "active") === "active";
    },
    async requestedReviewer(repo, n, c) {
      const uid = Number(c.user?.id);
      if (!Number.isSafeInteger(uid) || uid <= 0) return false;
      const m = await api<GlMr | null>(`${p(repo)}/merge_requests/${n}`);
      return (m?.reviewers || []).some((u) => Number(u?.id) === uid);
    },
    react: (repo, c) => (Number.isSafeInteger(Number(c.id)) && c.prNumber ? api(`${p(repo)}/merge_requests/${c.prNumber}/notes/${Number(c.id)}/award_emoji`, { method: "POST", body: { name: "eyes" } }) : null),
    async ensureHook(repo, url, secret) {
      const hooks = await list<GlHook>(`${p(repo)}/hooks`, 200);
      if (hooks.some((h) => h?.url === url)) return false;
      await api(`${p(repo)}/hooks`, { method: "POST", body: { url, token: secret, merge_requests_events: true, note_events: true, push_events: false, enable_ssl_verification: true } });
      return true;
    },
    async removeHook(repo, url) {
      const hooks = await list<GlHook>(`${p(repo)}/hooks`, 200).catch((): GlHook[] => []);
      for (const h of hooks) if (h?.url === url && Number.isSafeInteger(Number(h.id))) await api(`${p(repo)}/hooks/${Number(h.id)}`, { method: "DELETE" }).catch(() => {});
    },
    // GitLab sends the hook's secret token as X-Gitlab-Token (compared in constant time). Idempotency-Key (17.4+) stays
    // the same across retries; X-Gitlab-Event-UUID identifies the event on older servers.
    // The commits API makes the fix commit from the head commit; `force` moves an existing fix branch there.
    stacked: {
      async fork(repo, n) {
        const m = await api<GlMr>(`${p(repo)}/merge_requests/${n}`);
        return !m.source_project_id || m.source_project_id !== m.target_project_id;
      },
      async findFixPr(repo, base, prefix) {
        const rows = await list<GlMr>(`${p(repo)}/merge_requests?state=opened&target_branch=${enc(base)}`, 500);
        const m = rows.find((x) => x.target_branch === base && String(x.source_branch || "").startsWith(prefix) && FIX_BRANCH_RE.test(String(x.source_branch)) && !!x.source_project_id && x.source_project_id === x.target_project_id);
        return m ? { number: m.iid, url: m.web_url || `${web(repo)}/-/merge_requests/${m.iid}`, branch: String(m.source_branch) } : null;
      },
      async commit(repo, c) {
        if (!isSha(c.headSha)) throw new Error("Invalid head commit");
        await api(`${p(repo)}/repository/commits`, { method: "POST", body: {
          branch: c.branch, start_sha: c.headSha, force: true, commit_message: c.message,
          actions: c.files.map((x) => {
            if (!safeFile(x.path)) throw new Error("Invalid file path");
            return { action: "update", file_path: x.path, content: b64(x.content), encoding: "base64" };
          }),
        } });
      },
      async openPr(repo, o) {
        const m = await api<GlMr>(`${p(repo)}/merge_requests`, { method: "POST", body: { source_branch: o.branch, target_branch: o.base, title: o.title, description: o.body, remove_source_branch: true } });
        return { number: m.iid, url: m.web_url || `${web(repo)}/-/merge_requests/${m.iid}`, branch: o.branch };
      },
      editPr: (repo, n, o) => api(`${p(repo)}/merge_requests/${n}`, { method: "PUT", body: { title: o.title, description: o.body } }),
    },
    secretHeader: "x-gitlab-token",
    hookMeta: (h) => ({ event: String(h["x-gitlab-event"] || ""), delivery: String(h["idempotency-key"] || h["x-gitlab-event-uuid"] || ""), signature: "" }),
    route(event: string, x: GlEvent | null | undefined) {
      const path = String(x?.project?.path_with_namespace || "");
      if (!GL_PATH.test(path)) return null;
      const repo = `${id}~${path}`;
      const a = x?.object_attributes;
      if (event === "Merge Request Hook" && x?.object_kind === "merge_request") {
        if (!a?.iid || a.state !== "opened" || !["open", "reopen", "update"].includes(String(a.action))) return null;
        return { repo, pr: normalize(a, repo) };
      }
      if (event === "Note Hook" && x?.object_kind === "note") {
        const iid = Number(x.merge_request?.iid);
        if (a?.noteable_type !== "MergeRequest" || !a.id || a.system || !Number.isSafeInteger(iid) || iid <= 0) return null;
        return { repo, comment: toComment(a, iid, x.user), ...(a.type === "DiffNote" ? { inThread: true } : {}) };
      }
      return null;
    },
  };
}

// =====================================================================================================================
// A pull request URL's repository id, given the configured origins (provider id -> origin). For clients that only hold
// the board's forgeUrls (the TUI); web/src/types.ts carries the same rules.
export function repoFromUrl(url: string, origins: Record<string, string> = {}): string {
  try {
    const u = new URL(url);
    const id = Object.keys(origins).find((k) => origins[k] && origins[k] === u.origin);
    if (u.origin !== "https://github.com" && !id) return "";
    const seg = u.pathname.split("/").slice(1);
    if (id === "bitbucketdc") return seg[0] === "projects" && seg[2] === "repos" ? `${id}~${seg[1]}/${seg[3]}` : "";
    if (id === "azure") return seg[2] === "_git" ? `${id}~${[seg[0], seg[1], seg[3]].map(decodeURIComponent).join("/")}` : "";
    if (id === "gitlab") return seg.indexOf("-") >= 2 ? `${id}~${seg.slice(0, seg.indexOf("-")).join("/")}` : "";
    return `${id ? `${id}~` : ""}${seg.slice(0, 2).join("/")}`;
  } catch { return ""; }
}

const KINDS: Record<ForgeKind, (id: string, f: AuthedConfig) => Forge> = { gitea, bitbucket, bitbucketdc, azure, gitlab };
// Each adapter sets f.auth on entry, before anything calls http().
export const makeForge = (id: string, f: ForgeConfig): Forge => KINDS[f.kind](id, f as AuthedConfig);
// Shared-secret header check (Azure, GitLab): constant time, never a prefix or empty match.
export function secretMatches(secret: unknown, given: unknown): boolean {
  if (!secret || !given) return false;
  const a = createHmac("sha256", "codeotter").update(String(secret)).digest(), b = createHmac("sha256", "codeotter").update(String(given)).digest();
  return timingSafeEqual(a, b);
}
export { AZ_SEG };
