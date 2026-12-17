// Review threads on the forge adapters.
import assert from "node:assert/strict";
import { createHmac, timingSafeEqual, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { countReactions, makeForge, secretMatches } from "../core/forges.ts";
import type { ForgeComment, ForgeConfig, ThreadComment } from "../core/forges.ts";
import { serverBlocks } from "./helpers/server-blocks.ts";

type Body = Record<string, unknown>;
type Sent = { method: string; url: string; auth?: string; body?: Body };
type Route = [method: string, url: string, reply: (url: string, body: Body | undefined) => Response | object];
const REPO_RE = /^(?:(?:(?:forgejo|gitea|bitbucket|bitbucketdc)~)?[\w][\w.-]*\/[\w][\w.-]*|azure~[\w][\w.-]*\/[\w](?:[\w. -]*[\w.-])?\/[\w](?:[\w. -]*[\w.-])?|gitlab~[\w][\w.-]*(?:\/[\w][\w.-]*){1,19})$/;
const MARK = "<!-- codeotter:suggestion:src/cart.js:3 -->\n🦦 **CodeOtter [MEDIUM]** — **Tax is hard-coded**";
const REPLY = "<!-- codeotter:reply -->\nFair point, the rate comes from config.";
const ids = (threads: ThreadComment[][]) => threads.map((t) => t.map((c) => c.id));

test("Forge review threads and replies", async (ctx) => {
  process.env.CODEOTTER_HOME = mkdtempSync(join(tmpdir(), "codeotter-threads-"));
  const realFetch = globalThis.fetch;
  let routes: Route[] = [];
  let sent: Sent[] = [];
  globalThis.fetch = async (url: string | URL | Request, init: RequestInit = {}) => {
    const method = init.method || "GET";
    const body: Body | undefined = init.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ method, url: String(url), auth: (init.headers as Record<string, string> | undefined)?.authorization, body });
    const hit = routes.find(([m, u]) => m === method && String(url).startsWith(u));
    if (!hit) return new Response("not found", { status: 404 });
    const out = hit[2](String(url), body);
    return out instanceof Response ? out : Response.json(out);
  };
  const reset = (r: Route[]) => { routes = r; sent = []; };
  const posts = () => sent.filter((s) => s.method === "POST");
  const t0 = "2026-11-20T09:00:00.000Z";

  const FORGES: Record<string, ForgeConfig> = {
    gitea: { kind: "gitea", label: "Gitea", url: "https://git.example", token: "t" },
    azure: { kind: "azure", label: "Azure DevOps", fixed: true, url: "https://dev.azure.com", token: "pat", orgs: ["contoso"] },
    bitbucketdc: { kind: "bitbucketdc", label: "Bitbucket Data Center", url: "https://bb.corp", token: "dc" },
    bitbucket: { kind: "bitbucket", label: "Bitbucket", fixed: true, url: "https://bitbucket.org", token: "bb" },
  };
  const FORGE_API = Object.fromEntries(Object.keys(FORGES).map((id) => [id, makeForge(id, FORGES[id])]));
  const { gitea, azure: az, bitbucketdc: dc, bitbucket: bb } = FORGE_API;

  const GT = "https://git.example/api/v1/repos/acme/lib/pulls/4";
  const G = "https://dev.azure.com/contoso/Web%20Shop/_apis/git/repositories/api";
  const DC = "https://bb.corp/rest/api/latest/projects/PROJ/repos/app";
  const BB = "https://api.bitbucket.org/2.0/repositories/team/app";
  const AZ_REPO = "azure~contoso/Web Shop/api", DC_REPO = "bitbucketdc~PROJ/app", BB_REPO = "bitbucket~team/app";

  try {
    {
      const c = (id: number, login: string, extra: Body) => ({ id, body: `c${id}`, user: { id: login === "otter" ? 1 : 7, login }, created_at: t0, diff_hunk: "@@ +1,3 @@", ...extra });
      reset([
        ["GET", `${GT}/reviews?limit=50&page=1`, () => [{ id: 11, state: "COMMENT" }, { id: 12, state: "COMMENT" }, { id: 13, state: "PENDING" }, { id: "x" }]],
        ["GET", `${GT}/reviews?limit=50&page=2`, () => []],
        ["GET", `${GT}/reviews/11/comments`, () => [
          c(1, "otter", { body: MARK, path: "src/cart.js", position: 3 }),
          c(2, "otter", { path: "src/old.js", position: 0, original_position: 5 }),
        ]],
        ["GET", `${GT}/reviews/12/comments`, () => [
          c(4, "dev", { path: "src/old.js", position: 0, original_position: 5, created_at: "2026-11-20T10:00:00Z" }),
          c(3, "dev", { path: "src/cart.js", position: 3, created_at: "2026-11-20T10:00:00Z" }),
          c(5, "dev", { path: "src/cart.js", position: 3, created_at: "2026-11-20T10:00:00Z" }),
          c(6, "dev", { position: 3 }),
          c(7, "dev", { path: "src/x.js" }),
        ]],
        ["GET", `${GT}/reviews/13/comments`, () => { throw new Error("a pending review is not read"); }],
      ]);
      const threads = await gitea.reviewThreads!("gitea~acme/lib", 4);
      assert.deepEqual(ids(threads), [[1, 3, 5], [2, 4]], "grouped by file and line, oldest first, ties by id");
      assert.deepEqual(threads.map((t) => [t[0].path, t[0].line, t[0].hunk]), [["src/cart.js", 3, "@@ +1,3 @@"], ["src/old.js", -5, "@@ +1,3 @@"]], "an old-side comment has a negative line");
      assert.deepEqual(threads[0][1].user, { id: 7, login: "dev" });
      assert.ok(!sent.some((s) => s.url.includes("/reviews/13/")), "pending reviews are skipped");
      assert.ok(sent.every((s) => s.auth === "token t"));

      reset([["POST", `${GT}/reviews`, (_u, b) => ({ id: 20, ...b })]]);
      await gitea.replyInThread!("gitea~acme/lib", 4, threads[0][0], REPLY);
      await gitea.replyInThread!("gitea~acme/lib", 4, threads[1][0], REPLY);
      assert.deepEqual(posts().map((p) => [p.url, p.body]), [
        [`${GT}/reviews`, { event: "COMMENT", body: "", comments: [{ path: "src/cart.js", new_position: 3, old_position: 0, body: REPLY }] }],
        [`${GT}/reviews`, { event: "COMMENT", body: "", comments: [{ path: "src/old.js", new_position: 0, old_position: 5, body: REPLY }] }],
      ], "a reply is a one-comment review on the same side and line");
      ctx.diagnostic("Gitea/Forgejo: reviewThreads groups review comments by file and line; replyInThread posts on the same line");
    }

    {
      const ac = (id: number, extra: Body) => ({ id, parentCommentId: 1, content: `c${id}`, publishedDate: "2026-11-20T10:00:00Z", author: { id: "u-dev", uniqueName: "dev@contoso.com" }, ...extra });
      reset([["GET", `${G}/pullRequests/31/threads?`, () => ({ value: [
        { id: 70, comments: [ac(1, { parentCommentId: 0, content: "<!-- codeotter:scores -->" })] },
        { id: 80, status: "active", threadContext: { filePath: "/src/tax.js", rightFileStart: { line: 2, offset: 1 }, rightFileEnd: { line: 4, offset: 1 } }, comments: [
          ac(2, { content: "Why?" }),
          ac(1, { parentCommentId: 0, content: MARK, publishedDate: t0, author: { id: "u-otter", displayName: "CodeOtter" } }),
          ac(3, { content: "Policy updated", commentType: "system" }),
          ac(4, { isDeleted: true }),
        ] },
        { id: 81, threadContext: { filePath: "/src/old.js", leftFileStart: { line: 7, offset: 1 }, leftFileEnd: { line: 7, offset: 1 } }, comments: [ac(1, { parentCommentId: 0 })] },
        { id: 82, isDeleted: true, threadContext: { filePath: "/src/a.js", rightFileStart: { line: 1 } }, comments: [ac(1, {})] },
        { id: 83, threadContext: { filePath: "/../etc/passwd", rightFileStart: { line: 1 } }, comments: [ac(1, {})] },
        { id: 84, threadContext: { filePath: "/src/a.js" }, comments: [ac(1, {})] },
      ] })]]);
      const threads = await az.reviewThreads!(AZ_REPO, 31);
      assert.deepEqual(ids(threads), [["80:1", "80:2"], ["81:1"]], "inline threads only; system and deleted comments dropped; oldest first");
      assert.deepEqual(threads.map((t) => [t[0].path, t[0].line, t[0].thread]), [["src/tax.js", 4, "80"], ["src/old.js", -7, "81"]], "the range end line; a left-side thread is negative");
      assert.deepEqual([threads[0][0].user, threads[0][1].user], [{ id: "u-otter", login: "CodeOtter" }, { id: "u-dev", login: "dev@contoso.com" }]);

      reset([["POST", `${G}/pullRequests/31/threads/80/comments?`, () => ({ id: 5 })]]);
      await az.replyInThread!(AZ_REPO, 31, threads[0][0], REPLY);
      assert.deepEqual([posts()[0].url, posts()[0].body], [`${G}/pullRequests/31/threads/80/comments?api-version=7.1`, { parentCommentId: 1, content: REPLY, commentType: 1 }]);
      assert.throws(() => az.replyInThread!(AZ_REPO, 31, { ...threads[0][0], id: "80" }, "x"), /Invalid Azure DevOps comment id/);
      assert.throws(() => az.replyInThread!(AZ_REPO, 31, { ...threads[0][0], id: "../1:2" }, "x"), /Invalid Azure DevOps comment id/);

      const pr = { pullRequestId: 31, repository: { webUrl: "https://dev.azure.com/contoso/Web%20Shop/_git/api" } };
      const links = { threads: { href: "https://dev.azure.com/contoso/_apis/git/repositories/r1/pullRequests/31/threads/80" } };
      const event = (comment: Body) => az.route!("ms.vss-code.git-pullrequest-comment-event", { resource: { pullRequest: pr, comment: { publishedDate: t0, _links: links, ...comment } } });
      const reply = event({ id: 2, parentCommentId: 1, content: "Why?" });
      assert.deepEqual([reply?.repo, reply?.comment?.id, reply?.inThread], [AZ_REPO, "80:2", true], "a reply is a thread-reply candidate, with the thread's id form");
      assert.equal(event({ id: 1, parentCommentId: 0, content: "/review" })?.inThread, undefined, "a thread's first comment is not");
      ctx.diagnostic("Azure DevOps: reviewThreads from threadContext threads; replyInThread posts under the first comment; replies routed inThread");
    }

    {
      const dcc = (id: number, extra: Body = {}) => ({ id, text: `c${id}`, createdDate: Date.parse("2026-11-20T10:00:00Z") + id, author: { slug: "dev", id: 7 }, comments: [], ...extra });
      const nestedReply = dcc(42, { comments: [dcc(43)] });
      reset([["GET", `${DC}/pull-requests/9/activities?limit=100&start=0`, () => ({ isLastPage: true, values: [
        { action: "COMMENTED", commentAnchor: { path: "src/cart.js", line: 3, lineType: "ADDED", fileType: "TO" }, comment: nestedReply },
        { action: "COMMENTED", commentAnchor: { path: "src/cart.js", line: 3, lineType: "ADDED", fileType: "TO" }, comment: dcc(40, { text: MARK, createdDate: Date.parse(t0), author: { slug: "codeotter", id: 1 }, comments: [dcc(41), nestedReply, null] }) },
        { action: "COMMENTED", commentAnchor: { path: "src/cart.js", line: 3, fileType: "TO" }, comment: dcc(40, { text: "older copy" }) },
        { action: "COMMENTED", commentAnchor: { path: "src/old.js", line: 5, lineType: "REMOVED", fileType: "FROM" }, comment: dcc(50) },
        { action: "COMMENTED", comment: dcc(60) },
        { action: "COMMENTED", commentAnchor: { path: "src/a.js" }, comment: dcc(61) },
        { action: "OPENED" },
      ] })]]);
      const threads = await dc.reviewThreads!(DC_REPO, 9);
      assert.deepEqual(ids(threads), [[40, 41, 42, 43], [50]], "a root with every nested reply; activities naming a comment twice count once");
      assert.deepEqual(threads.map((t) => [t[0].path, t[0].line, t[0].body.slice(0, 20)]), [["src/cart.js", 3, MARK.slice(0, 20)], ["src/old.js", -5, "c50"]], "the newest copy of a comment; a FROM-side anchor is negative");
      assert.deepEqual(threads[0][1].user, { id: 7, login: "dev" });

      reset([["POST", `${DC}/pull-requests/9/comments`, () => ({ id: 44 })]]);
      await dc.replyInThread!(DC_REPO, 9, threads[0][0], REPLY);
      assert.deepEqual([posts()[0].url, posts()[0].body, posts()[0].auth], [`${DC}/pull-requests/9/comments`, { text: REPLY, parent: { id: 40 } }, "Bearer dc"]);
      assert.throws(() => dc.replyInThread!(DC_REPO, 9, { ...threads[0][0], id: "x" }, "x"), /Invalid comment id/);
      ctx.diagnostic("Bitbucket Data Center: reviewThreads from anchored activities and nested replies; replyInThread with parent.id");
    }

    {
      const bc = (id: number, extra: Body = {}) => ({ id, content: { raw: `c${id}` }, created_on: `2026-11-20T10:00:0${id % 10}Z`, user: { account_id: "acc-dev", nickname: "dev" }, ...extra });
      reset([["GET", `${BB}/pullrequests/5/comments?pagelen=50`, () => ({ values: [
        bc(92, { parent: { id: 91 }, inline: { path: "src/cart.js", to: 3 } }),
        bc(90, { content: { raw: MARK }, created_on: t0, inline: { path: "src/cart.js", to: 3, from: null }, user: { account_id: "acc-otter", nickname: "otter" } }),
        bc(91, { parent: { id: 90 }, inline: { path: "src/cart.js", to: 3 } }),
        bc(93, { parent: { id: 90 }, deleted: true }),
        bc(95, { inline: { path: "src/old.js", to: null, from: 8 } }),
        bc(96),
        bc(97, { parent: { id: 96 } }),
        bc(98, { parent: { id: 1 }, inline: { path: "src/cart.js", to: 3 } }),
      ] })]]);
      const threads = await bb.reviewThreads!(BB_REPO, 5);
      assert.deepEqual(ids(threads), [[90, 91, 92], [95]], "chains grouped under their inline root; deleted, PR-level and orphaned comments dropped");
      assert.deepEqual(threads.map((t) => [t[0].path, t[0].line]), [["src/cart.js", 3], ["src/old.js", -8]]);
      assert.deepEqual(threads[0][0].user, { id: "acc-otter", login: "otter" });

      reset([["POST", `${BB}/pullrequests/5/comments`, () => ({ id: 99 })]]);
      await bb.replyInThread!(BB_REPO, 5, threads[0][0], REPLY);
      assert.deepEqual([posts()[0].url, posts()[0].body], [`${BB}/pullrequests/5/comments`, { content: { raw: REPLY }, parent: { id: 90 } }]);
      ctx.diagnostic("Bitbucket Cloud: reviewThreads follows parent.id to the inline root; replyInThread with parent.id");
    }

    {
      const block = serverBlocks("pr-events", "webhooks", "thread-replies");
      const settings = new Map<string, unknown>([["review", { commands: true }], ["githubApp", {}], ["azureWebhook", { secret: "az-secret" }], ["bitbucketdcWebhook", { secret: "dc-secret" }], ["bitbucketWebhook", { secret: "bb-secret" }]]);
      const calls: unknown[][] = [];
      const prompts: string[] = [];
      const stubs: Record<string, unknown> = {
        SHA_RE: /^[0-9a-f]{7,40}$/i, REPO_RE, FORGES, FORGE_API, secretMatches,
        forgeOf: (r: string) => FORGE_API[/^([a-z]+)~/.exec(r)?.[1] ?? ""],
        APP_URL: "https://otter.example", PORT: 4747, IS_SERVER: false,
        createHmac, timingSafeEqual, randomBytes,
        spawn: () => { throw new Error("no spawn in tests"); },
        createGitHubAppJwt: () => "jwt", forgetGithubRepos: () => {},
        store: { getSetting: async (k: string) => settings.get(k) ?? null, setSetting: async (k: string, v: unknown) => { settings.set(k, v); } },
        triageConfig: async () => ({ auto: false }),
        reviewConfig: async () => ({ auto: false, commands: true }),
        repoOf: (pr: { url: string }) => String(pr.url), ghEnv: () => process.env,
        repos: async () => [AZ_REPO, DC_REPO, BB_REPO], openPrs: async () => [],
        forgeId: (r: string) => /^([a-z]+)~/.exec(r)?.[1] || "", isForgeRepo: (r: string) => /^[a-z]+~/.test(r), nativeRepo: (r: string) => r.replace(/^[a-z]+~/, ""),
        hunkAt: () => "",
        oneLine: (x: unknown, max: number) => String(x ?? "").replace(/\s+/g, " ").trim().slice(0, max),
        isObj: (x: unknown) => !!x && typeof x === "object" && !Array.isArray(x),
        proseOf: (x: unknown, max: number) => String(x ?? "").trim().slice(0, max),
        triagePr: async () => {},
        score: async () => { throw new Error("no reviews here"); },
        syncPrComments: async () => {},
        normalizeForgePr: () => ({}),
        parseCommand: (body: unknown) => (/^\/review/.test(String(body)) ? { cmd: "review", arg: "" } : null),
        commentPrNumber: (c: { prNumber?: unknown }) => Number(c?.prNumber) || 0,
        commandEnabled: (cmd: string, rc: { commands?: boolean; overrides?: boolean }) => (cmd === "override" ? !!rc.overrides : !!rc.commands),
        commenterTrusted: async (_repo: string, c: ForgeComment) => { calls.push(["trusted", c.user?.login]); return true; },
        runCommand: async (repo: string, c: ForgeComment) => { calls.push(["command", repo, c.id]); },
        llmConfig: async () => ({ provider: "test", model: "stub" }),
        askJson: async (_c: unknown, text: string) => { prompts.push(text); return { answer: "Fair point, the rate comes from config.", dismissed: false, learning: "" }; },
        getRepoLearnings: async () => [], setRepoLearnings: async (_r: string, l: string[]) => l,
        ghAsync: async () => { throw new Error("no gh for forge repositories"); },
        ghAsApp: async () => { throw new Error("no gh for forge repositories"); },
        audit: async (_actor: unknown, action: string, target: string, detail: { command?: string }) => { calls.push(["audit", action, target, detail.command]); },
        orgOfRepo: (r: string) => r.split("/")[0],
        withActor: (_actor: unknown, fn: () => unknown) => fn(),
        prUrlFor: (repo: string, n: number) => `${repo}#${n}`,
        countReactions,
        noteReply: async () => {},
        collectFeedback: async () => 0,
      };
      const names = Object.keys(stubs);
      const q = new Function(...names, `${block}; return { handleWebhook, pending: () => PR_QUEUE.size || REPLY_QUEUE.size || prDraining };`)(...names.map((n) => stubs[n])) as {
        handleWebhook: (src: string, h: Record<string, string | undefined>, raw: Buffer) => Promise<{ status: number; body: unknown }>; pending: () => unknown;
      };
      const settle = async () => { for (let i = 0; i < 200 && q.pending(); i++) await new Promise((r) => setTimeout(r, 5)); await new Promise((r) => setTimeout(r, 30)); };
      const signed = (src: string, event: string, body: unknown, secret: string) => {
        const raw = Buffer.from(JSON.stringify(body));
        const delivery = src === "bitbucketdc" ? "x-request-id" : "x-request-uuid";
        return q.handleWebhook(src, { "x-event-key": event, [delivery]: randomBytes(8).toString("hex"), "x-hub-signature": `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}` }, raw);
      };
      const now = new Date().toISOString();

      reset([
        ["GET", "https://dev.azure.com/contoso/_apis/connectionData?", () => ({ authenticatedUser: { id: "u-otter" } })],
        ["GET", `${G}/pullRequests/31/threads?`, () => ({ value: [{ id: 80, status: "active", threadContext: { filePath: "/src/cart.js", rightFileStart: { line: 3 }, rightFileEnd: { line: 3 } }, comments: [
          { id: 1, parentCommentId: 0, content: MARK, publishedDate: t0, author: { id: "u-otter" } },
          { id: 2, parentCommentId: 1, content: "Why? The rate is config-driven.", publishedDate: now, author: { id: "u-dev", uniqueName: "dev@contoso.com" } },
        ] }] })],
        ["POST", `${G}/pullRequests/31/threads/80/comments?`, () => ({ id: 3 })],
      ]);
      const azPr = { pullRequestId: 31, repository: { webUrl: "https://dev.azure.com/contoso/Web%20Shop/_git/api" } };
      const azLinks = { threads: { href: "https://dev.azure.com/contoso/_apis/git/repositories/r1/pullRequests/31/threads/80" } };
      const azSend = (id: string, comment: Body) => q.handleWebhook("azure", { "x-codeotter-secret": "az-secret" }, Buffer.from(JSON.stringify({ id, eventType: "ms.vss-code.git-pullrequest-comment-event", resource: { pullRequest: azPr, comment: { publishedDate: now, author: { id: "u-dev", uniqueName: "dev@contoso.com" }, _links: azLinks, ...comment } } })));
      assert.equal((await azSend("evt-1", { id: 2, parentCommentId: 1, content: "Why? The rate is config-driven." })).status, 202);
      await settle();
      assert.deepEqual(posts().map((p) => [p.url, p.body]), [[`${G}/pullRequests/31/threads/80/comments?api-version=7.1`, { parentCommentId: 1, content: REPLY, commentType: 1 }]]);
      assert.match(prompts.at(-1) || "", /Tax is hard-coded[\s\S]*Latest reply from dev@contoso\.com:\nWhy\? The rate is config-driven\./);
      assert.deepEqual(calls.filter((c) => c[0] !== "audit"), [["trusted", "dev@contoso.com"]]);
      assert.ok(calls.some((c) => c[0] === "audit" && c[1] === "command.run" && c[3] === "reply"));
      calls.length = 0;
      await azSend("evt-2", { id: 4, parentCommentId: 1, content: "/review" });
      await settle();
      assert.deepEqual(calls, [["trusted", "dev@contoso.com"], ["command", AZ_REPO, "80:4"]], "a command in a reply still runs as a command");
      calls.length = 0;
      ctx.diagnostic("Azure DevOps: a reply's comment event reaches the queue and is answered in its thread");

      reset([
        ["GET", `${DC}/pull-requests/9/activities?`, () => ({ isLastPage: true, values: [{ action: "COMMENTED", commentAnchor: { path: "src/cart.js", line: 3, fileType: "TO" }, comment: { id: 40, text: MARK, createdDate: Date.parse(t0), author: { slug: "codeotter" }, comments: [
          { id: 41, text: "Why?", createdDate: Date.now(), author: { slug: "dev", id: 7 }, comments: [] },
        ] } }] })],
        ["POST", `${DC}/pull-requests/9/comments`, () => ({ id: 42 })],
      ]);
      const dcPr = { id: 9, state: "OPEN", toRef: { repository: { slug: "app", project: { key: "PROJ" } } } };
      assert.equal((await signed("bitbucketdc", "pr:comment:added", { pullRequest: dcPr, comment: { id: 41, text: "Why?", author: { slug: "dev" }, createdDate: Date.now() }, commentParentId: 40 }, "dc-secret")).status, 202);
      await settle();
      assert.deepEqual(posts().map((p) => [p.url, p.body]), [[`${DC}/pull-requests/9/comments`, { text: REPLY, parent: { id: 40 } }]]);
      assert.deepEqual(calls.filter((c) => c[0] !== "audit"), [["trusted", "dev"]]);
      calls.length = 0;
      ctx.diagnostic("Bitbucket Data Center: pr:comment:added with a parent reaches the queue and is answered with parent.id");

      reset([
        ["GET", "https://api.bitbucket.org/2.0/user", () => ({ account_id: "acc-otter", nickname: "otter" })],
        ["GET", `${BB}/pullrequests/5/comments?`, () => ({ values: [
          { id: 90, content: { raw: MARK }, created_on: t0, inline: { path: "src/cart.js", to: 3 }, user: { account_id: "acc-otter", nickname: "otter" } },
          { id: 91, parent: { id: 90 }, content: { raw: "Why?" }, created_on: now, inline: { path: "src/cart.js", to: 3 }, user: { account_id: "acc-dev", nickname: "dev" } },
        ] })],
        ["POST", `${BB}/pullrequests/5/comments`, () => ({ id: 92 })],
      ]);
      const repository = { full_name: "team/app", links: { html: { href: "https://bitbucket.org/team/app" } } };
      const bbPr = { id: 5, state: "OPEN", destination: { branch: { name: "main" }, repository }, source: { branch: { name: "feat" }, repository } };
      assert.equal((await signed("bitbucket", "pullrequest:comment_created", { pullrequest: bbPr, repository, comment: { id: 91, parent: { id: 90 }, content: { raw: "Why?" }, user: { account_id: "acc-dev", nickname: "dev" }, created_on: now } }, "bb-secret")).status, 202);
      await settle();
      assert.deepEqual(posts().map((p) => [p.url, p.body]), [[`${BB}/pullrequests/5/comments`, { content: { raw: REPLY }, parent: { id: 90 } }]]);
      assert.deepEqual(calls.filter((c) => c[0] !== "audit"), [["trusted", "dev"]]);
      ctx.diagnostic("Bitbucket Cloud: a reply's comment_created event reaches the queue and is answered with parent.id");
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});
