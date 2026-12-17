// Review requests and merge times per git server.
import assert from "node:assert/strict";
import { test } from "node:test";
import { makeForge, ownReview } from "../core/forges.ts";
import type { ForgeConfig } from "../core/forges.ts";

type Route = [url: string, reply: (url: string) => unknown];

test("review requests and merged pull requests from the git server adapters", async (ctx) => {
  const realFetch = globalThis.fetch;
  let routes: Route[] = [];
  let sent: string[] = [];
  globalThis.fetch = async (url: string | URL | Request, init: RequestInit = {}) => {
    const u = String(url);
    sent.push(`${init.method || "GET"} ${u}`);
    const hit = routes.find(([p]) => u.startsWith(p));
    return hit ? Response.json(hit[1](u)) : new Response("not found", { status: 404 });
  };
  const reset = (r: Route[]) => { routes = r; sent = []; };
  ctx.after(() => { globalThis.fetch = realFetch; });

  assert.equal(ownReview("🦦 **CodeOtter Inline Suggestions** (2 committable fixes)"), true);
  assert.equal(ownReview("CodeOtter inline suggestions"), true);
  assert.equal(ownReview("LGTM"), false);

  {
    const g = makeForge("gitea", { kind: "gitea", label: "Gitea", url: "https://gitea.test", token: "t" } satisfies ForgeConfig);
    const pull = (n: number, extra: object) => ({ number: n, title: `p${n}`, head: { ref: `b${n}`, sha: `s${n}` }, base: { ref: "main" }, created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-02T00:00:00Z", ...extra });
    reset([["https://gitea.test/api/v1/repos/acme/api/pulls?state=open", (u) => (u.includes("page=1") ? [
      pull(1, { requested_reviewers: [{ login: "alice" }, null], requested_reviewers_teams: [{ id: 3, name: "core" }] }),
      pull(2, { requested_reviewers: null }),
      pull(3, {}),
    ] : [])]]);
    const open = await g.openPrs("gitea~acme/api");
    assert.deepEqual(open.map((p) => p.reviewRequests), [["alice", "core"], [], undefined]);
    assert.equal(open[0].reviewedBy, undefined, "the list does not say who reviewed");
    assert.equal(sent.length, 2, "the list only, no request per pull request");
    reset([["https://gitea.test/api/v1/repos/acme/api/pulls?state=closed", () => [pull(4, { merged: true, merged_at: "2026-11-03T00:00:00Z" }), pull(5, { merged: false, state: "closed" })]]]);
    const merged = await g.mergedPrs("gitea~acme/api");
    assert.deepEqual(merged.map((p) => [p.number, p.mergedAt, p.state]), [[4, "2026-11-03T00:00:00Z", "MERGED"]], "closed without merging is left out");
    assert.match(sent[0], /sort=recentupdate&limit=50&page=1$/, "one page of the most recent");
  }
  ctx.diagnostic("Gitea: requested reviewers and teams, merged list");

  {
    const bb = makeForge("bitbucket", { kind: "bitbucket", label: "Bitbucket", fixed: true, url: "https://bitbucket.org", token: "tok", user: "me@example.com" } satisfies ForgeConfig);
    const API = "https://api.bitbucket.org/2.0/repositories/team/app/pullrequests";
    const u = (id: string, nickname: string) => ({ account_id: id, nickname });
    reset([[`${API}?state=OPEN`, () => ({ values: [
      { id: 1, author: u("a0", "dev"), state: "OPEN", reviewers: [u("a1", "alice"), u("a2", "bob")], participants: [{ user: u("a1", "alice"), role: "REVIEWER", approved: true, state: "approved" }, { user: u("a2", "bob"), role: "REVIEWER", approved: false, state: null }, { user: u("a3", "carol"), role: "PARTICIPANT", state: "changes_requested" }, { user: u("a0", "dev"), role: "PARTICIPANT", approved: true }] },
      { id: 2, author: u("a0", "dev"), state: "OPEN", reviewers: [], participants: [] },
      { id: 3, author: u("a0", "dev"), state: "OPEN" },
    ] })]]);
    const open = await bb.openPrs("bitbucket~team/app");
    assert.match(sent[0], /fields=%2Bvalues\.reviewers%2C%2Bvalues\.participants/);
    assert.deepEqual(open[0].reviewRequests, ["bob"]);
    assert.deepEqual(open[0].reviewedBy, ["alice", "carol"], "approvals and change requests; the author's own approval does not count");
    assert.deepEqual([open[1].reviewRequests, open[1].reviewedBy], [[], []]);
    assert.deepEqual([open[2].reviewRequests, open[2].reviewedBy], [undefined, undefined]);
    reset([[`${API}?state=MERGED`, () => ({ values: [{ id: 9, state: "MERGED", created_on: "2026-11-01T00:00:00Z", updated_on: "2026-11-04T00:00:00Z" }] })]]);
    const merged = await bb.mergedPrs("bitbucket~team/app");
    assert.equal(merged[0].mergedAt, "2026-11-04T00:00:00Z");
  }
  ctx.diagnostic("Bitbucket Cloud: pending reviewers and who reviewed from participants");

  {
    const dc = makeForge("bitbucketdc", { kind: "bitbucketdc", label: "Bitbucket Data Center", url: "https://bb.corp", token: "dc" } satisfies ForgeConfig);
    const API = "https://bb.corp/rest/api/latest/projects/PROJ/repos/app/pull-requests";
    reset([[`${API}?state=OPEN`, () => ({ isLastPage: true, values: [{ id: 1, state: "OPEN", reviewers: [{ user: { slug: "alice" }, status: "APPROVED", approved: true }, { user: { slug: "bob" }, status: "UNAPPROVED" }, { user: { slug: "carol" }, status: "NEEDS_WORK" }] }] })]]);
    const [pr] = await dc.openPrs("bitbucketdc~PROJ/app");
    assert.deepEqual([pr.reviewRequests, pr.reviewedBy], [["bob"], ["alice", "carol"]]);
    reset([[`${API}?state=MERGED`, () => ({ isLastPage: true, values: [{ id: 2, state: "MERGED", createdDate: Date.parse("2026-11-01T00:00:00Z"), closedDate: Date.parse("2026-11-02T12:00:00Z") }] })]]);
    assert.equal((await dc.mergedPrs("bitbucketdc~PROJ/app"))[0].mergedAt, "2026-11-02T12:00:00.000Z");
  }
  ctx.diagnostic("Bitbucket Data Center: reviewer status");

  {
    const az = makeForge("azure", { kind: "azure", label: "Azure DevOps", fixed: true, url: "https://dev.azure.com", token: "pat", orgs: ["contoso"] } satisfies ForgeConfig);
    const G = "https://dev.azure.com/contoso/Web%20Shop/_apis/git/repositories/api/pullrequests";
    reset([[`${G}?searchCriteria.status=active`, () => ({ value: [{ pullRequestId: 7, status: "active", createdBy: { uniqueName: "dev@contoso.com" }, reviewers: [
      { uniqueName: "alice@contoso.com", vote: 10 }, { uniqueName: "bob@contoso.com", vote: 0 }, { displayName: "[Web Shop]\\Reviewers", isContainer: true, vote: 0 }, { uniqueName: "dev@contoso.com", vote: 10 }, { uniqueName: "carol@contoso.com", vote: -10 },
    ] }] })]]);
    const [pr] = await az.openPrs("azure~contoso/Web Shop/api");
    assert.deepEqual(pr.reviewRequests, ["bob@contoso.com", "[Web Shop]\\Reviewers"]);
    assert.deepEqual(pr.reviewedBy, ["alice@contoso.com", "carol@contoso.com"]);
    reset([[`${G}?searchCriteria.status=completed`, () => ({ value: [{ pullRequestId: 8, status: "completed", creationDate: "2026-11-01T00:00:00Z", closedDate: "2026-11-01T06:00:00Z" }] })]]);
    const merged = await az.mergedPrs("azure~contoso/Web Shop/api");
    assert.equal(merged[0].mergedAt, "2026-11-01T06:00:00Z");
    assert.match(sent[0], /\$top=50/);
  }
  ctx.diagnostic("Azure DevOps: votes");

  {
    const gl = makeForge("gitlab", { kind: "gitlab", label: "GitLab", url: "https://gitlab.example", token: "glpat" } satisfies ForgeConfig);
    const P = "https://gitlab.example/api/v4/projects/acme%2Fapi/merge_requests";
    reset([[`${P}?state=opened`, () => [{ iid: 1, state: "opened", reviewers: [{ username: "alice" }] }, { iid: 2, state: "opened", reviewers: [] }]]]);
    const open = await gl.openPrs("gitlab~acme/api");
    assert.deepEqual(open.map((p) => p.reviewRequests), [["alice"], []]);
    reset([[`${P}?state=merged`, () => [{ iid: 3, state: "merged", created_at: "2026-11-01T00:00:00Z", merged_at: "2026-11-01T10:00:00Z" }]]]);
    assert.equal((await gl.mergedPrs("gitlab~acme/api"))[0].mergedAt, "2026-11-01T10:00:00Z");
  }
  ctx.diagnostic("GitLab: assigned reviewers and merge time");
});
