// The ranked review queue.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

const GITEA = "https://gitea.test";
const PB = "http://pb.test";

test("review next: ranking, groups, SLA, org scope and developer filtering", async (ctx) => {
  const home = mkdtempSync(join(tmpdir(), "codeotter-next-"));
  Object.assign(process.env, { CODEOTTER_HOME: home, PR_SCORER_DATA: join(home, ".local"), PATH: dirname(process.execPath), REPO: "acme/api", CODEOTTER_UPDATE_CHECK: "0", PB_URL: PB, GITEA_URL: GITEA, GITEA_TOKEN: "t" });
  delete process.env.PR_SCORER_RECOVERY;
  const now = Date.now();
  const ago = (h: number) => new Date(now - h * 36e5).toISOString();

  type Pull = { number: number; title: string; body?: string; head: { ref: string; sha: string }; base: { ref: string }; additions: number; deletions: number; changed_files: number; draft?: boolean; created_at: string; updated_at: string; requested_reviewers?: { login: string }[] | null; merged?: boolean; merged_at?: string };
  const pull = (number: number, head: string, extra: Partial<Pull> = {}): Pull => ({ number, title: `pr ${number}`, head: { ref: head, sha: `sha${number}` }, base: { ref: "main" }, additions: 100, deletions: 20, changed_files: 3, created_at: ago(10), updated_at: ago(10), ...extra });
  const pulls: Record<string, Pull[]> = {
    "acme/api": [
      pull(1, "feat/auth-1", { additions: 400, updated_at: ago(2), requested_reviewers: [{ login: "alice" }] }),
      pull(2, "feat/auth-2", { base: { ref: "feat/auth-1" }, updated_at: ago(1), requested_reviewers: [{ login: "alice" }, { login: "bob" }] }),
      pull(3, "chore/deps", { created_at: ago(100), updated_at: ago(100), requested_reviewers: null }),
      pull(4, "wip/spike", { draft: true, updated_at: ago(200), created_at: ago(200) }),
      pull(6, "fix/login", { body: "Fixes #40", additions: 10, deletions: 2 }),
      pull(7, "fix/login-copy", { title: "Copy for #40", additions: 5, deletions: 0 }),
    ],
    "acme/secret": [pull(9, "secret/thing")],
    "other/tool": [pull(5, "tool/x")],
  };
  const url = (repo: string, n: number) => `${GITEA}/${repo}/pulls/${n}`;
  const db = {
    users: [{ id: "u-owner", role: "owner", name: "olive" }, { id: "u-dev", role: "developer", name: "devon" }],
    tokens: { towner: "u-owner", tdev: "u-dev" } as Record<string, string>,
    settings: {
      repos: ["gitea~acme/api", "gitea~acme/secret", "gitea~other/tool"],
      onboardingComplete: true,
      access: { "u-dev": ["gitea~acme/api"] },
      triageResults: { [url("acme/api", 1)]: { url: url("acme/api", 1), repo: "gitea~acme/api", number: 1, title: "pr 1", headSha: "sha1", at: ago(1), risk: 90, blast: 60, verdict: "attention", stopAt: 75, model: "s1", seconds: 1 } },
    } as Record<string, unknown>,
    reviews: [] as { pr: { url: string } }[],
  };
  const realFetch = globalThis.fetch;
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  globalThis.fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const u = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    const method = (init.method || "GET").toUpperCase();
    if (u.origin === PB) {
      const p = u.pathname;
      const f = /^(\w+)="(.*)"$/.exec(u.searchParams.get("filter") || "");
      const body = typeof init.body === "string" && init.body ? JSON.parse(init.body) as { key?: string; value?: unknown } : {};
      if (p === "/api/health") return json({ code: 200 });
      if (p === "/api/collections/_superusers/auth-with-password") return json({ token: "su" });
      if (p === "/api/collections/users/auth-refresh") {
        const auth = new Headers(init.headers).get("authorization") || "";
        const rec = db.users.find((x) => x.id === db.tokens[auth]);
        return rec ? json({ token: auth, record: rec }) : json({ message: "invalid" }, 401);
      }
      if (p === "/api/collections/users/records") return json({ items: db.users, totalPages: 1 });
      if (p === "/api/collections/users/auth-methods" || p === "/api/collections/users") return json({ oauth2: { enabled: true, providers: [{ name: "github" }] } });
      if (p.startsWith("/api/collections/_externalAuths/records")) return json({ items: [], totalPages: 1 });
      if (p.startsWith("/api/collections/reviews/records")) return json({ items: db.reviews.filter((r) => !f || r.pr.url === f[2]).map((r, i) => ({ id: String(i), data: r })), totalPages: 1 });
      if (p.startsWith("/api/collections/audit/records") || p.startsWith("/api/collections/analytics/records")) return json({ items: [], totalPages: 1 });
      if (p === "/api/collections/settings/records" && method === "GET") return json({ items: f && f[2] in db.settings ? [{ id: f[2], key: f[2], value: db.settings[f[2]] }] : [] });
      if (p.startsWith("/api/collections/settings/records")) { db.settings[String(body.key)] = body.value; return json({}); }
      return json({ message: `fake pb: ${method} ${p}` }, 404);
    }
    if (u.origin === GITEA) {
      const m = /^\/api\/v1\/repos\/([^/]+\/[^/]+)\/pulls$/.exec(u.pathname);
      if (m && method === "GET" && u.searchParams.get("state") === "closed") return json(m[1] === "acme/api" ? [
        pull(20, "old/a", { created_at: ago(30), merged: true, merged_at: ago(20) }),
        pull(21, "old/b", { created_at: ago(30), merged: true, merged_at: ago(10) }),
        pull(22, "old/c", { created_at: ago(30) }),
      ] : []);
      if (m && method === "GET") return json(u.searchParams.get("page") === "1" ? pulls[m[1]] || [] : []);
      return json({ message: "not found" }, 404);
    }
    throw new Error(`unexpected fetch ${u.href}`);
  };
  ctx.after(() => { globalThis.fetch = realFetch; rmSync(home, { recursive: true, force: true }); });

  const { rankQueue, branchPrefix, duration, byReviewer, queueSetting, reviewerParam, reviewerWorkload, slaCounts, NO_REVIEWER, WEIGHTS } = await import("../core/review-next.ts");
  const { ghPrRows } = await import("../core/git.ts");
  const { reviewTimes } = await import("../core/analytics.ts");
  const { initializeCore } = await import("../core/server.ts");
  const { app } = await import("../core/app.ts");
  await initializeCore();

  assert.equal(branchPrefix("feat/auth-1"), "feat/auth");
  assert.equal(branchPrefix("feat/auth-12"), "feat/auth");
  assert.equal(branchPrefix("fix-12"), "", "no slash: an issue number, not a series");
  assert.equal(branchPrefix("release/1.2"), "");
  assert.equal(branchPrefix("team/auth/api"), "team/auth");
  assert.equal(branchPrefix("main"), "");
  assert.deepEqual([duration(0.5), duration(5), duration(50), duration(72)], ["<1h", "5h", "2d 2h", "3d"]);
  ctx.diagnostic("branch prefixes and durations");

  type Open = Parameters<typeof rankQueue>[0][number];
  const pr = (n: number, o: Partial<Open> = {}): Open => ({ url: `https://github.com/acme/api/pull/${n}`, number: n, title: `t${n}`, body: "", updatedAt: ago(1), createdAt: ago(1), additions: 100, deletions: 0, changedFiles: 2, isDraft: false, baseRefName: "main", headRefName: `b${n}`, headRefOid: `s${n}`, ...o });
  const reviewed = (n: number, o: { risk?: number; blast?: number; verdict?: string; gates?: { id: string; label: string; yes: number; pass: boolean; mode?: "warn" | "block" }[]; sha?: string; at?: string }) => ({
    pr: { url: `https://github.com/acme/api/pull/${n}` }, headSha: o.sha ?? `s${n}`, at: o.at ?? ago(0.5),
    review: { verdict: o.verdict ?? "comment", scores: { quality: 50, correctness_risk: o.risk ?? 0, test_coverage: 50, readability: 50, pr_hygiene: 50 }, findings: [], summary: "", walkthrough: [] },
    blast: { score: o.blast ?? 0 }, gates: o.gates ?? [], linkedIssues: [],
  }) as unknown as Parameters<typeof rankQueue>[1]["reviews"][number];
  {
    const items = rankQueue([pr(1), pr(2, { updatedAt: ago(240), createdAt: ago(240) }), pr(3), pr(4, { isDraft: true }), pr(5, { headRefOid: "new" })], {
      reviews: [
        reviewed(1, { risk: 20, blast: 10, verdict: "approve" }),
        reviewed(3, { risk: 80, blast: 70, verdict: "request_changes", gates: [{ id: "a", label: "A", yes: 0.1, pass: false, mode: "block" }, { id: "b", label: "B", yes: 0.2, pass: false }, { id: "c", label: "C", yes: 0.9, pass: true }] }),
        reviewed(4, { risk: 50, blast: 50 }),
        reviewed(5, { risk: 50, blast: 50 }),
      ],
      triage: {}, sla: {}, now,
    });
    const by = (n: number) => items.find((i) => i.pr.number === n)!;
    assert.deepEqual(items.map((i) => i.pr.number), [3, 2, 5, 1, 4], JSON.stringify(items.map((i) => [i.pr.number, i.priority, i.parts])));
    assert.equal(by(3).priority, Math.round(32 + 14 + 12 + 8 + 10 + 0.3));
    assert.deepEqual(by(3).gates, { total: 3, failed: 2, blocked: 1 });
    assert.equal(by(2).scored, false, "no review, no triage: unscored, never a made-up score");
    assert.equal(by(2).risk, null);
    assert.equal(by(2).priority, 30, "unscored ranks by waiting time only (capped)");
    assert.equal(by(5).outdated, true, "scores from another head commit are marked");
    assert.equal(by(4).priority < 0, true, "a draft sinks");
    assert.deepEqual(items.map((i) => i.rank), [1, 2, 3, 4, 5]);
  }
  ctx.diagnostic("priority: model scores, gates and verdict plus waiting time, size and draft; unscored ranks by wait");

  {
    const items = rankQueue([
      pr(1, { headRefName: "feat/a-1" }), pr(2, { headRefName: "feat/a-2", baseRefName: "feat/a-1" }), pr(3, { headRefName: "other", baseRefName: "feat/a-2" }),
      pr(4, { body: "Closes #12", headRefName: "x" }), pr(5, { title: "Docs for #12", headRefName: "y" }),
      pr(6, { headRefName: "team/ui/one" }), pr(7, { headRefName: "team/ui/two" }), pr(8, { headRefName: "solo" }),
    ], { reviews: [reviewed(5, { risk: 90, blast: 90 })], triage: {}, sla: {}, now });
    const g = (n: number) => items.find((i) => i.pr.number === n)!.group;
    assert.equal(g(1)?.id, g(2)?.id);
    assert.equal(g(2)?.id, g(3)?.id, "a PR based on another open PR's head joins its stack");
    assert.equal(g(1)?.size, 3);
    assert.equal(g(1)?.label, "stack on feat/a-1", "a stack names the group before a shared prefix");
    assert.equal(g(4)?.label, "#12");
    assert.equal(g(4)?.id, g(5)?.id);
    assert.equal(g(6)?.label, "team/ui/*");
    assert.equal(g(8), null);
    const order = items.map((i) => i.pr.number);
    assert.deepEqual(order.slice(0, 2), [5, 4], "a group follows its top member");
    assert.equal(Math.abs(order.indexOf(6) - order.indexOf(7)), 1, "group members sit together");
  }
  ctx.diagnostic("groups: linked issue, stacked bases, branch prefix; members adjacent");

  {
    const items = rankQueue([pr(1, { createdAt: ago(30), updatedAt: ago(1) }), pr(2, { createdAt: ago(5) }), pr(3, { createdAt: ago(30), isDraft: true }), pr(4, { url: "https://github.com/beta/x/pull/4", createdAt: ago(30) })], { reviews: [], triage: {}, sla: { acme: 24 }, now });
    const by = (n: number) => items.find((i) => i.pr.number === n)!;
    assert.equal(by(1).overdue, true, "SLA counts from when the PR was opened");
    assert.equal(by(2).overdue, false);
    assert.equal(by(3).overdue, false, "drafts are never overdue");
    assert.equal(by(4).overdue, false, "another organization's SLA");
    assert.equal(items[0].pr.number, 1);
  }
  ctx.diagnostic("SLA per organization: overdue from the opening time, drafts exempt");

  {
    const sla = { acme: 40 };
    const items = rankQueue([
      pr(1, { createdAt: ago(31) }),
      pr(2, { createdAt: ago(31), reviewedBy: ["carol"] }),
      pr(3, { createdAt: ago(50), url: "https://github.com/acme/web/pull/3" }),
      pr(4, { createdAt: ago(50), url: "https://github.com/acme/off/pull/4" }),
      pr(5, { createdAt: ago(41) }),
    ], { reviews: [], triage: {}, sla, repoQueue: { "acme/web": { slaHours: 72 }, "acme/off": { slaHours: 0 } }, now });
    const by = (n: number) => items.find((i) => i.pr.number === n)!;
    assert.deepEqual([by(1).atRisk, by(1).overdue, by(1).slaHours], [true, false, 40]);
    assert.ok(by(1).parts.some(([l, v]) => l === "75% of the 40h SLA" && v === WEIGHTS.atRisk));
    assert.deepEqual([by(2).atRisk, by(2).overdue], [false, false], "a submitted review ends the SLA clock");
    assert.deepEqual([by(3).slaHours, by(3).atRisk, by(3).overdue], [72, false, false]);
    assert.deepEqual([by(4).slaHours, by(4).overdue], [0, false]);
    assert.equal(by(5).overdue, true);
    assert.deepEqual(slaCounts([pr(1, { createdAt: ago(31) }), pr(5, { createdAt: ago(41) }), pr(6, { createdAt: ago(41), isDraft: true })], { sla, now }), { overdue: 1, atRisk: 1 });
  }
  ctx.diagnostic("SLA: at risk from 75%, met by the first review, per-repository override (0: off)");

  {
    const open = [
      pr(1, { reviewRequests: [], reviewedBy: [], author: { login: "alice" } }),
      pr(2, { reviewRequests: ["Alice", "bob"], reviewedBy: ["carol"], createdAt: ago(41) }),
      pr(3, { reviewRequests: ["bob"] }),
      pr(4, { reviewRequests: [], reviewedBy: ["carol"] }),
      pr(5),
      pr(6, { reviewRequests: [], isDraft: true }),
    ];
    const items = rankQueue(open, { reviews: [], triage: {}, sla: { acme: 40 }, repoQueue: { "acme/api": { reviewers: ["alice", "dave"] } }, now });
    const by = (n: number) => items.find((i) => i.pr.number === n)!;
    assert.deepEqual([by(1).unassigned, by(1).suggested], [true, ["dave"]]);
    assert.equal(by(1).priority - by(5).priority, WEIGHTS.unassigned, "no reviewer weighs in");
    assert.deepEqual([by(2).requested, by(2).reviewedBy, by(2).unassigned], [["Alice", "bob"], ["carol"], false]);
    assert.equal(by(2).overdue, false, "reviewed by carol: not overdue");
    assert.equal(by(4).unassigned, false);
    assert.deepEqual([by(5).unassigned, by(5).requested, by(5).reviewedBy], [false, null, null]);
    assert.equal(by(6).unassigned, false);
    assert.deepEqual(byReviewer(open, "alice").map((p) => p.number), [2], "case-insensitive, pending requests only");
    assert.deepEqual(byReviewer(open, "BOB").map((p) => p.number), [2, 3]);
    assert.deepEqual(byReviewer(open, NO_REVIEWER).map((p) => p.number), [1]);
    assert.deepEqual(byReviewer(open, "").length, 6);
    assert.deepEqual(reviewerWorkload(items).map((w) => [w.reviewer, w.pending]), [["bob", 2], ["Alice", 1]]);
    assert.equal(reviewerParam(" bob "), "bob");
    assert.throws(() => reviewerParam("a\nb"));
    assert.throws(() => reviewerParam("x".repeat(201)));
  }
  ctx.diagnostic("reviewers: no reviewer weighted and suggested, pending requests, filter, workload");

  {
    assert.deepEqual(queueSetting({ slaHours: "", reviewers: "@alice\nbob\n\nAlice, carol" }), { reviewers: ["alice", "bob", "carol"] });
    assert.deepEqual(queueSetting({ slaHours: 0, reviewers: "" }), { slaHours: 0 });
    assert.deepEqual(queueSetting({ slaHours: 24 }), { slaHours: 24 });
    assert.throws(() => queueSetting({ slaHours: 1.5 }), /whole hours/);
    assert.throws(() => queueSetting({ slaHours: -1 }), /whole hours/);
    assert.throws(() => queueSetting({ reviewers: Array.from({ length: 21 }, (_, i) => `r${i}`).join("\n") }), /at most 20/);
  }
  ctx.diagnostic("repository queue settings: validation");

  {
    const rows = ghPrRows([{
      number: 1, url: "https://github.com/acme/api/pull/1", author: { login: "dev" },
      reviewRequests: [{ __typename: "User", login: "alice" }, { __typename: "Team", name: "Core", slug: "core" }],
      latestReviews: [{ author: { login: "bob" }, state: "APPROVED", submittedAt: ago(2) }, { author: { login: "codeotter" }, state: "COMMENTED", body: "🦦 **CodeOtter Inline Suggestion** (1 committable fix)", submittedAt: ago(5) }, { author: { login: "dev" }, state: "COMMENTED", submittedAt: ago(4) }, { author: { login: "eve" }, state: "PENDING" }],
    }, {
      number: 2, url: "https://github.com/acme/api/pull/2", author: { login: "dev" }, createdAt: ago(30), mergedAt: ago(1),
      reviews: [{ author: { login: "bob" }, state: "COMMENTED", submittedAt: ago(20) }, { author: { login: "bob" }, state: "APPROVED", submittedAt: ago(3) }, { author: { login: "carol" }, state: "APPROVED", submittedAt: ago(10) }],
    }, { number: 3, url: "https://github.com/acme/api/pull/3" }]);
    assert.deepEqual(rows[0].reviewRequests, ["alice", "core"]);
    assert.deepEqual(rows[0].reviewedBy, ["bob"], "CodeOtter's own review, the author's and a pending one do not count");
    assert.equal(rows[0].firstReviewAt, undefined, "latestReviews cannot date the first review");
    assert.equal("latestReviews" in rows[0], false, "review bodies are not passed on");
    assert.deepEqual(rows[1].reviewedBy, ["bob", "carol"]);
    assert.equal(rows[1].firstReviewAt, ago(20));
    assert.deepEqual([rows[2].reviewRequests, rows[2].reviewedBy], [undefined, undefined]);
    const t = reviewTimes([
      { createdAt: ago(30), firstReviewAt: ago(20), mergedAt: ago(1) },
      { createdAt: ago(30), mergedAt: ago(10) },
      { createdAt: ago(30), firstReviewAt: ago(26), mergedAt: ago(20) },
      { createdAt: ago(900), mergedAt: ago(800) },
    ], now - 100 * 36e5);
    assert.deepEqual(t, { merged: 3, reviewed: 2, firstReviewHours: 7, mergeHours: 20 }, "medians over the period");
  }
  ctx.diagnostic("GitHub review fields from gh, review-time medians");

  type Item = { repo: string; pr: { number: number }; scored: boolean; risk: number | null; overdue: boolean; atRisk: boolean; unassigned: boolean; requested: string[] | null; group: { label: string } | null };
  type Reply = { sections: { id: string; title: string; rows: unknown[][]; items?: { label: string; hint?: string }[]; filter?: { value: string; options: { value: string }[] } }[]; items: Item[]; sla?: { overdue: number; atRisk: number } };
  const get = async (path: string, token?: string) => {
    const res = await app.request(path, { headers: token ? { cookie: `pr_auth=${token}` } : {} });
    return { status: res.status, body: (await res.json()) as Reply };
  };
  {
    const r = await get("/api/review-next?org=gitea~acme", "towner");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([...new Set(r.body.items.map((i) => i.repo))].sort(), ["gitea~acme/api", "gitea~acme/secret"]);
    assert.equal(r.body.items[0].pr.number, 1, "triage risk 90 puts #1 first");
    assert.equal(r.body.items[0].risk, 90);
    assert.equal(r.body.items[1].pr.number, 2, "its stacked PR follows");
    assert.equal(r.body.items.find((i) => i.pr.number === 3)?.scored, false);
    assert.equal(r.body.items.find((i) => i.pr.number === 6)?.group?.label, "#40");
    assert.equal(r.body.sections[0].title, "Review next");
    const other = await get("/api/review-next?org=gitea~other", "towner");
    assert.deepEqual(other.body.items.map((i) => i.repo), ["gitea~other/tool"]);
    assert.equal((await get("/api/review-next?org=bad%20org", "towner")).status >= 400, true);
  }
  ctx.diagnostic("/api/review-next ranks only the active organization's open pull requests");

  {
    const r = await get("/api/review-next?org=gitea~acme", "towner");
    const by = (n: number) => r.body.items.find((i) => i.pr.number === n)!;
    assert.deepEqual(by(1).requested, ["alice"]);
    assert.equal(by(3).unassigned, true, "requested_reviewers null: nobody");
    assert.equal(by(6).requested, null, "no key: the server did not say");
    const next = r.body.sections.find((s) => s.id === "next")!;
    assert.deepEqual(next.filter?.options.map((o) => o.value), ["", "~none", "alice", "bob"]);
    const workload = r.body.sections.find((s) => s.id === "workload")!;
    assert.deepEqual(workload.rows.map((row) => [typeof row[0] === "object" ? (row[0] as { text: string }).text : row[0], row[1]]), [["No reviewer", 1], ["alice", 2], ["bob", 1]]);
    const alice = await get("/api/review-next?org=gitea~acme&reviewer=alice", "towner");
    assert.deepEqual(alice.body.items.map((i) => i.pr.number), [1, 2]);
    assert.equal(alice.body.sections.find((s) => s.id === "next")?.filter?.value, "alice");
    assert.deepEqual((await get("/api/review-next?org=gitea~acme&reviewer=~none", "towner")).body.items.map((i) => i.pr.number), [3]);
    assert.deepEqual((await get("/api/review-next?org=gitea~acme&reviewer=nobody", "towner")).body.items, []);
    const home = await get("/api/home?org=gitea~acme&reviewer=bob", "towner");
    assert.equal(home.status, 200);
    assert.deepEqual(home.body.sections.find((s) => s.id === "next")?.rows.map((row) => (row[1] as { text: string }).text.split(" ")[0]), ["#2"]);
    assert.ok(home.body.sections.some((s) => s.id === "workload"));
  }
  ctx.diagnostic("reviewers on the endpoint and Home: requests, the reviewer filter, the workload table");

  {
    const r = await get("/api/review-next?org=gitea~acme", "tdev");
    assert.equal(r.status, 200);
    assert.deepEqual([...new Set(r.body.items.map((i) => i.repo))], ["gitea~acme/api"]);
    assert.ok(!JSON.stringify(r.body).includes("secret"));
    assert.deepEqual((await get("/api/review-next", "tdev")).body.items.map((i) => i.repo).filter((x) => x !== "gitea~acme/api"), [], "no org: still only assigned repositories");
    assert.equal((await get("/api/review-next")).status, 403, "signed out");
    const h = await get("/api/home?org=gitea~acme", "tdev");
    const next = h.body.sections.find((s) => s.id === "next");
    assert.ok(next && next.rows.length === 6, JSON.stringify(next));
    assert.ok(!JSON.stringify(h.body).includes("secret"));
  }
  ctx.diagnostic("developers see only assigned repositories, on the endpoint and on Home");

  {
    assert.equal((await app.request("/api/settings/queue?org=gitea~acme", { headers: { cookie: "pr_auth=tdev" } })).status, 403);
    const save = await app.request("/api/settings/queue?org=gitea~acme", { method: "POST", headers: { cookie: "pr_auth=towner", "content-type": "application/json" }, body: JSON.stringify({ queue: { slaHours: 48 } }) });
    assert.equal(save.status, 200, await save.text());
    assert.deepEqual(db.settings.reviewSla, { "gitea~acme": 48 });
    const page = (await (await app.request("/api/settings/queue?org=gitea~acme", { headers: { cookie: "pr_auth=towner" } })).json()) as { values: { queue: { slaHours: number } } };
    assert.equal(page.values.queue.slaHours, 48);
    const r = await get("/api/review-next?org=gitea~acme", "towner");
    assert.deepEqual(r.body.items.filter((i) => i.overdue).map((i) => i.pr.number), [3], "opened 100h ago; the 200h draft is exempt");
    const bad = await app.request("/api/settings/queue?org=gitea~acme", { method: "POST", headers: { cookie: "pr_auth=towner", "content-type": "application/json" }, body: JSON.stringify({ queue: { slaHours: -1 } }) });
    assert.equal(bad.status >= 400, true);
    await app.request("/api/settings/queue?org=gitea~acme", { method: "POST", headers: { cookie: "pr_auth=towner", "content-type": "application/json" }, body: JSON.stringify({ queue: { slaHours: 0 } }) });
    assert.deepEqual(db.settings.reviewSla, {});
  }
  ctx.diagnostic("Review queue settings: admin only, per organization, 0 turns the SLA off");

  {
    const post = (path: string, token: string, body: unknown) => app.request(path, { method: "POST", headers: { cookie: `pr_auth=${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    await post("/api/settings/queue?org=gitea~acme", "towner", { queue: { slaHours: 120 } });
    let board = await get("/api/reviews?org=gitea~acme", "towner");
    assert.deepEqual(board.body.sla, { overdue: 0, atRisk: 1 });
    assert.equal((await post("/api/settings/repo?org=gitea~acme&repo=gitea~acme/secret", "tdev", { queue: { slaHours: 5 } })).status, 403);
    const save = await post("/api/settings/repo?org=gitea~acme&repo=gitea~acme/secret", "towner", { queue: { slaHours: 5, reviewers: "erin\nfrank" } });
    assert.equal(save.status, 200, await save.text());
    assert.deepEqual((db.settings.repoSettings as Record<string, { queue?: unknown }>)["gitea~acme/secret"].queue, { slaHours: 5, reviewers: ["erin", "frank"] });
    assert.equal((await post("/api/settings/repo?org=gitea~acme&repo=gitea~acme/secret", "towner", { queue: { slaHours: "x" } })).status >= 400, true);
    board = await get("/api/reviews?org=gitea~acme", "towner");
    assert.deepEqual(board.body.sla, { overdue: 1, atRisk: 1 });
    assert.deepEqual((await get("/api/reviews?org=gitea~acme", "tdev")).body.sla, { overdue: 0, atRisk: 1 }, "a developer counts only assigned repositories");
    const r = await get("/api/review-next?org=gitea~acme", "towner");
    const secret = r.body.items.find((i) => i.repo === "gitea~acme/secret")!;
    assert.equal(secret.overdue, true);
    const page = (await (await app.request("/api/settings/repo?org=gitea~acme&repo=gitea~acme/secret", { headers: { cookie: "pr_auth=towner" } })).json()) as { values: { queue: { slaHours: number; reviewers: string } } };
    assert.deepEqual(page.values.queue, { slaHours: 5, reviewers: "erin\nfrank" });
    const ws = (await (await app.request("/api/settings/queue?org=gitea~acme", { headers: { cookie: "pr_auth=towner" } })).json()) as { values: { repos: { rows: { id: string; cells: Record<string, unknown> }[] } } };
    const row = ws.values.repos.rows.find((x) => x.id === "gitea~acme/secret")!;
    assert.deepEqual([(row.cells.sla as { text: string }).text, row.cells.reviewers], ["5h", "erin, frank"]);
    assert.equal(ws.values.repos.rows.find((x) => x.id === "gitea~acme/api")?.cells.sla, "120h");
    assert.ok(!ws.values.repos.rows.some((x) => x.id.startsWith("gitea~other/")), "the active organization's repositories only");
    await post("/api/settings/repo?org=gitea~acme&repo=gitea~acme/secret", "towner", { queue: { slaHours: "", reviewers: "" } });
    assert.equal((db.settings.repoSettings as Record<string, { queue?: unknown }>)["gitea~acme/secret"].queue, undefined);
  }
  ctx.diagnostic("per-repository SLA and suggested reviewers: Repository settings, the workspace table, the sidebar alert counts");

  {
    type Analytics = { sections: { id: string; rows: unknown[][] }[] };
    const res = await app.request("/api/analytics?org=gitea~acme&days=7", { headers: { cookie: "pr_auth=towner" } });
    const times = ((await res.json()) as Analytics).sections.find((s) => s.id === "times")!;
    const api = times.rows.find((row) => (row[0] as { path: string }).path === "/repo/gitea~acme/api")!;
    assert.equal(api[1], 2, "two merged, the closed one left out");
    assert.equal(api[2], "", "Gitea's list does not date the first review");
    assert.equal((api[3] as { text: string }).text, "15h", "median of 10h and 20h");
    const dev = ((await (await app.request("/api/analytics?org=gitea~acme&days=7", { headers: { cookie: "pr_auth=tdev" } })).json()) as Analytics).sections.find((s) => s.id === "times")!;
    assert.equal(dev.rows.length, 1, "a developer sees assigned repositories only");
  }
  ctx.diagnostic("Analytics: review times per repository from merged pull requests");
});
