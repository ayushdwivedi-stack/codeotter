// bin/triage-set.ts: labels taken from GitHub history only where a revert names the pull request, and clean only where
// nothing in the repository mentions it after the merge. gh is a stub; nothing leaves the machine.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("triage set: reverted and clean pull requests from public history", async (ctx) => {
  const home = mkdtempSync(join(tmpdir(), "codeotter-triage-set-"));
  Object.assign(process.env, { CODEOTTER_HOME: home, PB_URL: "http://127.0.0.1:9", CODEOTTER_UPDATE_CHECK: "0" });
  ctx.after(() => rmSync(home, { recursive: true, force: true }));
  const { buildSet, quietSinceMerge, revertTarget } = await import("../bin/triage-set.ts");
  const R = "acme/api";
  const sha = (c: string) => c.repeat(40);

  assert.deepEqual(revertTarget(R, 'Revert "Add cache"', "Reverts acme/api#12"), { number: 12 });
  assert.deepEqual(revertTarget(R, 'Revert "Add cache"', "Reverts #12"), { number: 12 });
  assert.deepEqual(revertTarget(R, 'revert: "feat: cache (#14)" (#15)', `This reverts commit ${sha("a")}.`), { sha: sha("a") });
  assert.deepEqual(revertTarget(R, 'Revert "Add cache (#14)" (#15)', "it broke"), { number: 14 });
  for (const [title, body] of [['Revert "Add cache"', "Reverts other/repo#12"], ['Revert "Add cache"', "it broke"], ["Revert cache changes", "Reverts #12"], ['Revert "Revert "Add cache""', "Reverts #12"]]) assert.equal(revertTarget(R, title, body), null, title);
  ctx.diagnostic("a revert counts only when its title quotes and its text names one pull request or commit of the repository");

  const merged = { event: "merged", created_at: "2026-01-05T00:00:00Z", commit_id: sha("c") };
  const cross = (type: string, full_name: string, created_at = "2026-01-09T00:00:00Z") => ({ event: "cross-referenced", created_at, source: { issue: { number: 99, repository: { full_name }, user: { type } } } });
  const ref = (id: string, repo: string) => ({ event: "referenced", created_at: "2026-01-09T00:00:00Z", commit_id: id, commit_url: `https://api.github.com/repos/${repo}/commits/${id}` });
  assert.equal(quietSinceMerge(R, [merged]), true);
  assert.equal(quietSinceMerge(R, [cross("User", R, "2026-01-02T00:00:00Z"), merged, cross("Bot", R), cross("User", "fork/api"), ref(sha("d"), "fork/api"), ref(sha("c"), R)]), true);
  assert.equal(quietSinceMerge(R, [merged, cross("User", "Acme/API")]), false);
  assert.equal(quietSinceMerge(R, [merged, ref(sha("d"), R)]), false);
  assert.equal(quietSinceMerge(R, []), false, "no merge event, no verdict");
  ctx.diagnostic("any later mention by a person or a commit of the repository disqualifies a clean candidate");

  const user = { type: "User" };
  const pull = (number: number, extra: Record<string, unknown> = {}) => ({ number, title: `Change ${number}`, merged_at: "2026-01-05T00:00:00Z", merge_commit_sha: sha("b"), user, ...extra });
  const found = (number: number, extra: Record<string, unknown> = {}) => ({ number, title: `Change ${number}`, body: "", user, pull_request: { merged_at: "2026-01-06T00:00:00Z" }, ...extra });
  const revert = (number: number, body: string, merged_at = "2026-01-07T00:00:00Z") => found(number, { title: 'Revert "x"', body, pull_request: { merged_at } });
  const asked: string[] = [];
  const get = async (path: string): Promise<unknown> => {
    const p = decodeURIComponent(path);
    asked.push(p);
    if (p.includes("in:title revert")) return { items: [revert(50, "Reverts #1"), revert(51, "Reverts #2", "2026-04-01T00:00:00Z"), revert(52, "Reverts #3"), revert(53, "Reverts #4"), revert(54, "Reverts #1")] };
    if (p.startsWith("search/commits")) return { items: [{ sha: sha("e"), html_url: "", commit: { message: `Revert "Change 5"\n\nThis reverts commit ${sha("5")}.`, committer: { date: "2026-01-08T00:00:00Z" } } }] };
    if (p.includes("merged:")) return { items: [found(1), found(5), found(20), found(21), found(22), found(23, { user: { type: "Bot" } }), found(24, { title: "Revert cache" })] };
    if (p === `repos/${R}/pulls/3`) throw new Error("gh api: gh: Not Found (HTTP 404)");
    if (p === `repos/${R}/pulls/4`) return pull(4, { user: { type: "Bot" } });
    if (p === `repos/${R}/commits/${sha("5")}/pulls`) return [pull(6), pull(5, { merge_commit_sha: sha("5") })];
    const n = Number(/pulls\/(\d+)$/.exec(p)?.[1]);
    if (n) return pull(n);
    return p.includes("/issues/20/") ? [merged, cross("User", R)] : [merged];
  };
  const opts = { reverted: 5, cleanPer: 1, days: 30, now: Date.parse("2026-06-01T00:00:00Z"), searchGapMs: 0 };
  const rows = await buildSet(R, opts, get);
  const by = (label: string) => rows.filter((r) => r.label === label).map((r) => r.pr).sort();
  assert.deepEqual(by("reverted"), [1, 5], "#2 was reverted after 30 days, #3 is no pull request, #4 is a bot's");
  assert.deepEqual(by("clean"), [21, 22], "never a reverted, mentioned, bot or revert pull request, and none twice");
  assert.ok(rows.every((r) => r.repo === R && r.note && r.title && r.mergedAt));
  assert.match(rows.find((r) => r.pr === 5)?.note || "", /reverted by eeeeeeeeeeee after 3\.0 days/);
  assert.ok(asked.every((p) => /^(search|repos)\//.test(p)));
  assert.deepEqual(await buildSet(R, opts, get), rows, "the same history gives the same set");
  assert.deepEqual(await buildSet(R, { ...opts, now: Date.parse("2026-01-20T00:00:00Z") }, get), [], "too recent to call");
  await assert.rejects(buildSet(R, opts, async () => { throw new Error("gh api: HTTP 403 rate limit"); }), /rate limit/);
  ctx.diagnostic("the set holds only pull requests whose label the history states");
});
