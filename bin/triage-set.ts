#!/usr/bin/env node
// Builds a candidate set for bin/calibrate-triage.ts from a repository's public GitHub history, read through gh:
//
//   node bin/triage-set.ts vercel/next.js facebook/react --reverted 12 --out set.jsonl
//
// reverted: a merged pull request that a later merged `Revert "..."` pull request or commit names (by number or by merge
//           commit), within --days of its merge.
// clean:    merged in the same week as a reverted one, at least --days ago, and no pull request, issue or commit of the
//           repository has mentioned it since the merge (so neither a revert nor a follow-up fix names it).
// Bot pull requests and reverts themselves are left out. `incident` is never guessed: relabel by hand. Every row says in
// `note` what its label rests on; read the file before scoring it.
import { createHash } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { rowId, throwawayHome } from "./calibrate-triage.ts";
import type { SetRow } from "./calibrate-triage.ts";

export interface SetOptions { reverted: number; cleanPer: number; days: number; now: number; searchGapMs: number }
export type GhGet = (path: string) => Promise<unknown>;
interface GhPull { number: number; title: string; merged_at: string | null; merge_commit_sha: string | null; user: { type?: string } | null }
interface GhSearchPull { number: number; title: string; body: string | null; pull_request?: { merged_at?: string | null }; user: { type?: string } | null }
interface GhCommit { sha: string; html_url: string; commit: { message: string; committer: { date: string } | null } }
interface GhEvent { event: string; created_at?: string; commit_id?: string | null; commit_url?: string | null; source?: { issue?: { number: number; repository?: { full_name?: string }; user?: { type?: string } | null } } }

const DAY = 86400e3;
const REVERT_RE = /^revert\b/i;
// `Revert "Title"` as GitHub writes it, and the conventional-commit `revert: "title"`.
const REVERT_TITLE_RE = /^revert:?\s+["“](.+)["”]/i;
// What a revert names: "Reverts owner/repo#12" (GitHub's button), "This reverts commit <sha>" (git revert), or the
// reverted squash commit's own "(#12)" in the quoted title. Null when it names nothing in this repository.
export function revertTarget(repo: string, title: string, body: string): { number: number } | { sha: string } | null {
  const quoted = REVERT_TITLE_RE.exec(title)?.[1];
  if (!quoted || REVERT_RE.test(quoted)) return null;
  const byNumber = /^\s*Reverts\s+(?:([\w.-]+\/[\w.-]+))?#(\d+)/im.exec(body);
  if (byNumber) return !byNumber[1] || byNumber[1].toLowerCase() === repo.toLowerCase() ? { number: Number(byNumber[2]) } : null;
  const bySha = /This reverts commit ([0-9a-f]{40})\b/i.exec(body);
  if (bySha) return { sha: bySha[1].toLowerCase() };
  const inTitle = /\(#(\d+)\)$/.exec(quoted.trim());
  return inTitle ? { number: Number(inTitle[1]) } : null;
}
// True when nothing in the repository names the pull request after its merge. Pull requests opened by bots (release notes,
// dependency bumps) and other repositories do not count as a follow-up.
export function quietSinceMerge(repo: string, events: GhEvent[]): boolean {
  const merge = events.find((e) => e.event === "merged");
  const at = Date.parse(merge?.created_at || "");
  if (!merge || !Number.isFinite(at)) return false;
  return !events.some((e) => Date.parse(e.created_at || "") > at && (
    (e.event === "cross-referenced" && e.source?.issue?.user?.type !== "Bot" && e.source?.issue?.repository?.full_name?.toLowerCase() === repo.toLowerCase())
    || (e.event === "referenced" && e.commit_id !== merge.commit_id && !!e.commit_url?.toLowerCase().includes(`/repos/${repo.toLowerCase()}/`))));
}

export async function buildSet(repo: string, o: SetOptions, get: GhGet, log: (line: string) => void = () => {}): Promise<SetRow[]> {
  // GitHub allows 30 searches a minute, far below its other limits
  let next = 0;
  const search = async <T>(kind: "issues" | "commits", q: string, sort: string, pages: number): Promise<T[]> => {
    const items: T[] = [];
    for (let page = 1; page <= pages; page++) {
      await new Promise((r) => setTimeout(r, Math.max(0, next - Date.now())));
      next = Date.now() + o.searchGapMs;
      const res = (await get(`search/${kind}?q=${encodeURIComponent(q)}&sort=${sort}&order=desc&per_page=100&page=${page}`)) as { items?: T[] };
      items.push(...(res.items || []));
      if ((res.items || []).length < 100) break;
    }
    return items;
  };
  const reverts = [
    ...(await search<GhSearchPull>("issues", `repo:${repo} is:pr is:merged in:title revert`, "created", 5)).map((p) => ({ title: p.title, body: p.body || "", at: p.pull_request?.merged_at || "", by: `#${p.number}` })),
    ...(await search<GhCommit>("commits", `repo:${repo} "This reverts commit"`, "committer-date", 5)).map((c) => ({ title: c.commit.message.split("\n")[0], body: c.commit.message, at: c.commit.committer?.date || "", by: c.sha.slice(0, 12) })),
  ].sort((a, b) => b.at.localeCompare(a.at));

  const named = { numbers: new Set<number>(), shas: new Set<string>() };
  const targets = reverts.flatMap((r) => {
    const t = revertTarget(repo, r.title, r.body);
    if (t) "number" in t ? named.numbers.add(t.number) : named.shas.add(t.sha);
    return t ? [{ ...r, target: t }] : [];
  });
  const bad: SetRow[] = [];
  const taken = new Set<number>();
  for (const r of targets) {
    if (bad.length >= o.reverted) break;
    // a 404 is a number that names an issue, or a commit that is gone
    const pull = "number" in r.target
      ? ((await get(`repos/${repo}/pulls/${r.target.number}`).catch(gone)) as GhPull | null)
      : (((await get(`repos/${repo}/commits/${r.target.sha}/pulls`).catch(gone)) as GhPull[] | null) || []).find((p) => p.merge_commit_sha === (r.target as { sha: string }).sha);
    if (!pull?.merged_at || taken.has(pull.number) || pull.user?.type === "Bot" || REVERT_RE.test(pull.title)) continue;
    const after = Date.parse(r.at) - Date.parse(pull.merged_at);
    // old enough for a clean one from the same week to have had its --days too
    if (!(after > 0 && after <= o.days * DAY) || Date.parse(pull.merged_at) > o.now - (o.days + 3) * DAY) continue;
    taken.add(pull.number);
    bad.push({ repo, pr: pull.number, label: "reverted", title: pull.title, mergedAt: pull.merged_at, note: `reverted by ${r.by} after ${(after / DAY).toFixed(1)} days` });
    log(`${rowId(bad.at(-1) as SetRow)} reverted`);
  }

  const rows: SetRow[] = [];
  for (const b of bad) {
    rows.push(b);
    const day = (d: number) => new Date(Date.parse(b.mergedAt || "") + d * DAY).toISOString().slice(0, 10);
    const pool = (await search<GhSearchPull>("issues", `repo:${repo} is:pr is:merged merged:${day(-3)}..${day(3)}`, "created", 1))
      .filter((p) => p.user?.type !== "Bot" && !REVERT_RE.test(p.title) && !taken.has(p.number) && !named.numbers.has(p.number) && Date.parse(p.pull_request?.merged_at || "") < o.now - o.days * DAY)
      // an arbitrary order that is the same on every run
      .map((p) => ({ p, k: createHash("sha256").update(`${repo}#${p.number}`).digest("hex") })).sort((x, y) => x.k.localeCompare(y.k)).map((x) => x.p);
    let found = 0;
    for (const p of pool.slice(0, 20 * o.cleanPer)) {
      if (found === o.cleanPer) break;
      const events: GhEvent[] = [];
      let complete = false;
      for (let page = 1; page <= 5 && !complete; page++) {
        const part = (await get(`repos/${repo}/issues/${p.number}/timeline?per_page=100&page=${page}`)) as GhEvent[];
        events.push(...part);
        complete = part.length < 100;
      }
      const sha = events.find((e) => e.event === "merged")?.commit_id || "";
      if (!complete || named.shas.has(sha) || !quietSinceMerge(repo, events)) continue;
      taken.add(p.number);
      found++;
      rows.push({ repo, pr: p.number, label: "clean", title: p.title, mergedAt: p.pull_request?.merged_at || "", note: `nothing in the repository names it since the merge (checked ${new Date(o.now).toISOString().slice(0, 10)})` });
      log(`${rowId(rows.at(-1) as SetRow)} clean`);
    }
  }
  return rows;
}
const gone = (e: unknown): null => { if (/HTTP (404|410|422)/.test((e as Error).message)) return null; throw e; };

async function main(): Promise<void> {
  const { values: o, positionals: repos } = parseArgs({ allowPositionals: true, options: { reverted: { type: "string", default: "10" }, clean: { type: "string", default: "1" }, days: { type: "string", default: "30" }, out: { type: "string" } } });
  const n = (v: string, name: string) => { if (!/^[1-9]\d*$/.test(v)) throw new Error(`--${name} must be a positive number`); return Number(v); };
  if (!repos.length || !o.out) throw new Error("node bin/triage-set.ts <owner/name>... --out <set.jsonl> [--reverted 10 per repository] [--clean 1 per reverted] [--days 30]");
  const opts: SetOptions = { reverted: n(o.reverted, "reverted"), cleanPer: n(o.clean, "clean"), days: n(o.days, "days"), now: Date.now(), searchGapMs: 2100 };
  const home = throwawayHome();
  try {
    const { ghAsync, isForgeRepo } = await import("../core/git.ts");
    const { REPO_RE } = await import("../core/config.ts");
    for (const r of repos) if (!REPO_RE.test(r) || isForgeRepo(r)) throw new Error(`Not a GitHub owner/name: ${r}`);
    const get: GhGet = async (path) => JSON.parse(await ghAsync("api", path));
    const rows: SetRow[] = [];
    for (const repo of repos) {
      // search refuses the old name of a moved repository, so the rows carry the current one
      const info = (await get(`repos/${repo}`)) as { private?: boolean; full_name?: string };
      if (info.private !== false || !info.full_name) throw new Error(`${repo} is not public`);
      rows.push(...(await buildSet(info.full_name, opts, get, (line) => console.error(line))));
      writeFileSync(o.out, rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
    }
    console.error(`${rows.length} pull requests in ${o.out}: check the labels before scoring`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

if (resolve(process.argv[1] || "") === import.meta.filename) main().catch((e: Error) => { console.error(e.message); process.exitCode = 1; });
