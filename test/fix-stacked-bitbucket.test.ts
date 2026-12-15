// /fix stacked on Bitbucket Cloud and Data Center: core/fix.ts and the real adapters run against in-memory stand-ins for
// the two REST APIs (branches, multipart commits, pull requests), through a stubbed fetch. Covers the first run, a re-run on
// the open fix PR, fork refusals and what the commit APIs cannot carry. Nothing leaves the machine.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ReviewRecord } from "../core/review.ts";

type Json = Record<string, unknown>;
interface Part { name: string; filename?: string; value: string }
interface Sent { method: string; url: string; auth: string; type: string; redirect?: string; json?: Json; parts?: Part[] }

// The multipart body as it goes over the wire.
async function partsOf(form: FormData): Promise<{ type: string; parts: Part[] }> {
  const res = new Response(form);
  const type = res.headers.get("content-type") || "";
  const boundary = type.split("boundary=")[1];
  const parts = (await res.text()).split(`--${boundary}`).slice(1, -1).map((p) => {
    const cut = p.indexOf("\r\n\r\n");
    const head = p.slice(0, cut);
    return { name: / name="([^"]*)"/.exec(head)?.[1] || "", filename: /filename="([^"]*)"/.exec(head)?.[1], value: p.slice(cut + 4, -2) };
  });
  return { type, parts };
}

test("/fix stacked on Bitbucket Cloud and Data Center", async (ctx) => {
  const home = mkdtempSync(join(tmpdir(), "codeotter-fix-bitbucket-"));
  mkdirSync(join(home, "scores"));
  process.env.CODEOTTER_HOME = home;
  delete process.env.PB_URL;
  Object.assign(process.env, { BITBUCKET_TOKEN: "tok", BITBUCKET_USER: "", BITBUCKET_DC_URL: "https://bb.corp", BITBUCKET_DC_TOKEN: "dc" });
  const realFetch = globalThis.fetch;
  let sent: Sent[] = [];
  let serve: (s: Sent) => unknown = () => undefined;
  globalThis.fetch = async (url, init = {}) => {
    const h = new Headers(init.headers);
    const s: Sent = { method: init.method || "GET", url: String(url), auth: h.get("authorization") || "", type: h.get("content-type") || "", redirect: init.redirect };
    if (init.body instanceof FormData) {
      assert.equal(s.type, "", "fetch names the multipart boundary, not CodeOtter");
      Object.assign(s, await partsOf(init.body));
    } else if (init.body) s.json = JSON.parse(String(init.body)) as Json;
    sent.push(s);
    const out = serve(s);
    if (out === undefined) throw new Error(`unexpected fetch ${s.method} ${s.url}`);
    return out instanceof Response ? out : typeof out === "string" ? new Response(out) : Response.json(out);
  };
  ctx.after(() => { globalThis.fetch = realFetch; rmSync(home, { recursive: true, force: true }); });
  const { fixStacked } = await import("../core/fix.ts");
  const { makeForge } = await import("../core/forges.ts");
  const { store } = await import("../core/store.ts");

  const HEAD = "abc1234def5678abc1234def5678abc1234def56";
  const BRANCH = "codeotter/fix-7-abc1234";
  const gone = () => new Response("{}", { status: 404 });
  const writes = () => sent.filter((s) => s.method !== "GET");
  const original: Record<string, string> = { "src/cart.js": "const a = 1;\r\nconst tax = 2;\r\n", "message": "one\ntwo\n" };
  const fixedText: Record<string, string> = { "src/cart.js": "const a = 1;\r\nconst tax = 1;\r\n", "message": "one\nTWO ✓\n" };
  const review = (url: string) => store.put({
    pr: { url, number: 7, headRefOid: HEAD }, headSha: HEAD,
    review: { findings: [
      { file: "src/cart.js", line: 2, severity: "high", title: "Tax applied twice", detail: "", suggestion: "const tax = 1;" },
      { file: "message", line: 2, severity: "low", title: "Shout", detail: "", suggestion: "TWO ✓" },
    ] },
  } as unknown as ReviewRecord);
  // commits made so far: id -> its files
  const sha = (n: number) => String(n).repeat(40);

  // ---------------------------------------------------------------------------------------------------------------
  // Bitbucket Cloud
  {
    const repo = "bitbucket~team/app", url = "https://bitbucket.org/team/app/pull-requests/7";
    const API = "https://api.bitbucket.org/2.0/repositories/team/app";
    const own = { full_name: "team/app", links: { html: { href: "https://bitbucket.org/team/app" } } };
    const fork = { full_name: "dev/app", links: { html: { href: "https://bitbucket.org/dev/app" } } };
    const trees = new Map([[HEAD, { ...original }]]);
    let tip = "", source: unknown = own, attributes: string[] = [], moved = false;
    const prs: Json[] = [{ id: 3, state: "OPEN", source: { branch: { name: BRANCH }, repository: fork }, destination: { branch: { name: "fix-tax" }, repository: own } }];
    const cloud = (s: Sent): unknown => {
      const path = s.url.slice(API.length);
      const key = `${s.method} ${path}`;
      if (!s.url.startsWith(`${API}/`)) return undefined;
      if (key === "GET /pullrequests/7") return { id: 7, title: "fix totals", state: "OPEN", source: { branch: { name: "fix-tax" }, repository: source, commit: { hash: HEAD.slice(0, 12) } }, destination: { branch: { name: "main" }, repository: own } };
      if (path.startsWith("/pullrequests/7/diffstat")) return { values: [] };
      if (path.startsWith("/pullrequests/7/commits")) return { values: [{ hash: HEAD, message: "m" }] };
      if (key === "POST /pullrequests/7/comments") return { id: 1 };
      if (path.startsWith("/pullrequests?state=OPEN")) return { values: prs };
      if (key === `GET /refs/branches/${BRANCH}`) return tip ? { target: { hash: tip } } : gone();
      const src = /^\/src\/([0-9a-f]{40})\/([^?]+)(\?format=meta)?$/.exec(path);
      if (src) {
        const text = trees.get(src[1])?.[src[2]];
        return text === undefined ? gone() : src[3] ? { type: "commit_file", attributes } : text;
      }
      if (key === "POST /src") {
        const field = (n: string) => s.parts?.find((p) => p.name === n && !p.filename)?.value || "";
        if (moved || (tip && field("parents") !== tip)) return new Response("{}", { status: 409 });
        const next = sha(trees.size);
        trees.set(next, { ...trees.get(field("parents")), ...Object.fromEntries((s.parts || []).filter((p) => p.filename).map((p) => [p.name.slice(1), p.value])) });
        tip = next;
        return new Response(null, { status: 201, headers: { location: `${API}/commit/${next}` } });
      }
      if (key === "POST /pullrequests") { prs.push({ id: 8, ...s.json, reviewers: [{ uuid: "{u-1}", nickname: "lead" }], source: { branch: { name: BRANCH }, repository: own }, destination: { branch: { name: "fix-tax" }, repository: own } }); return prs.at(-1); }
      if (key === "GET /pullrequests/8") return prs.at(-1);
      if (key === "PUT /pullrequests/8") return {};
      return undefined;
    };
    serve = cloud;
    await review(url);
    const res = await fixStacked(url, repo);
    assert.deepEqual([res.url, res.updated, res.applied, res.skipped], ["https://bitbucket.org/team/app/pull-requests/8", false, 2, 0]);
    assert.deepEqual(writes().map((s) => `${s.method} ${s.url}`), [`POST ${API}/src`, `POST ${API}/pullrequests`, `POST ${API}/pullrequests/7/comments`]);
    const [commit, open] = writes();
    assert.match(commit.type, /^multipart\/form-data; boundary=/);
    assert.deepEqual(commit.parts?.map((p) => [p.name, p.filename]), [["message", undefined], ["branch", undefined], ["parents", undefined], ["/src/cart.js", "cart.js"], ["/message", "message"]], "files are file parts with a leading slash, so one named message is not the commit message");
    assert.deepEqual(commit.parts?.slice(1).map((p) => p.value), [BRANCH, HEAD, fixedText["src/cart.js"], Buffer.from(fixedText.message).toString()], "the new branch starts at the PR's head commit; line endings and UTF-8 are kept");
    assert.match(String(commit.parts?.[0].value), /^fix: CodeOtter suggestions for #7\r\n\r\n- finding 1: Tax applied twice/);
    assert.deepEqual([open.json?.title, open.json?.source, open.json?.destination, open.json?.close_source_branch], ["CodeOtter fixes for #7: fix totals", { branch: { name: BRANCH } }, { branch: { name: "fix-tax" } }, true]);
    assert.match(String(open.json?.description), /- finding 1 \[HIGH\] `src\/cart\.js:L2`: Tax applied twice/);
    assert.ok(sent.every((s) => s.auth === "Bearer tok" && s.redirect === "manual" && s.url.startsWith("https://api.bitbucket.org/")));
    ctx.diagnostic("Cloud: one multipart commit on a new branch from the head commit, then a PR into the head branch");

    // same fixes again: nothing to commit, the open PR is edited and keeps its reviewers
    sent = [];
    assert.equal((await fixStacked(url, repo)).updated, true);
    assert.deepEqual(writes().map((s) => `${s.method} ${s.url}`), [`PUT ${API}/pullrequests/8`, `POST ${API}/pullrequests/7/comments`]);
    assert.deepEqual(Object.keys(writes()[0].json || {}), ["title", "description", "reviewers"]);
    assert.deepEqual(writes()[0].json?.reviewers, [{ uuid: "{u-1}" }]);
    // one file changed on the fix branch since: a commit on its tip with that file only
    const at = tip;
    trees.set(at, { ...trees.get(at), message: "one\nother\n" });
    sent = [];
    assert.equal((await fixStacked(url, repo)).url, "https://bitbucket.org/team/app/pull-requests/8");
    assert.deepEqual(writes().map((s) => `${s.method} ${s.url}`), [`POST ${API}/src`, `PUT ${API}/pullrequests/8`, `POST ${API}/pullrequests/7/comments`]);
    assert.deepEqual(writes()[0].parts?.slice(1).map((p) => [p.name, p.value]), [["branch", BRANCH], ["parents", at], ["/message", fixedText.message]]);
    ctx.diagnostic("Cloud: a re-run adds to the fix branch and updates the open fix PR");

    for (const [from, why] of [[fork, "a fork"], [null, "a deleted fork"]] as const) {
      source = from;
      sent = [];
      await assert.rejects(fixStacked(url, repo), /lives in a fork/, why);
      assert.equal(writes().length, 0, `${why}: nothing is written`);
    }
    source = own;
    const ops = makeForge("bitbucket", { kind: "bitbucket", label: "Bitbucket", fixed: true, url: "https://bitbucket.org", token: "tok" }).stacked;
    const c = { branch: BRANCH, headSha: HEAD, headBranch: "fix-tax", files: [{ path: "src/cart.js", content: "new\n" }], message: "m" };
    sent = [];
    for (const path of ["../x", "a//b", 'a"b', "a\nb"]) await assert.rejects(ops.commit(repo, { ...c, files: [{ path, content: "" }] }), /Invalid file path/);
    await assert.rejects(ops.commit(repo, { ...c, branch: "main" }), /Invalid head commit or branch/);
    await assert.rejects(ops.commit(repo, { ...c, headSha: "abc1234" }), /Invalid head commit or branch/);
    assert.equal(sent.length, 0, "refused before any request");
    for (const a of ["executable", "link"]) {
      attributes = [a];
      await assert.rejects(ops.commit(repo, c), /src\/cart\.js is executable or a symbolic link/);
    }
    assert.equal(writes().length, 0);
    attributes = [];
    moved = true;
    await assert.rejects(ops.commit(repo, c), /Bitbucket POST repositories\/team\/app\/src failed \(409\)/);
    serve = (s) => (s.method === "POST" ? new Response(null, { status: 302, headers: { location: "https://evil.example/" } }) : cloud(s));
    sent = [];
    await assert.rejects(ops.commit(repo, c), /failed \(302\)/);
    assert.ok(sent.every((s) => s.url.startsWith(API)), "a redirect is not followed");
    ctx.diagnostic("Cloud: forks, unsafe paths, executables, a moved branch and redirects are refused");
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Bitbucket Data Center
  {
    const repo = "bitbucketdc~PROJ/app", url = "https://bb.corp/projects/PROJ/repos/app/pull-requests/7";
    const API = "https://bb.corp/rest/api/latest/projects/PROJ/repos/app";
    const own = { slug: "app", project: { key: "PROJ" } }, fork = { slug: "app", project: { key: "~dev" } };
    const trees = new Map([[HEAD, { ...original }]]);
    let tip = "", source: unknown = own;
    const prs: Json[] = [{ id: 3, state: "OPEN", fromRef: { displayId: BRANCH, repository: fork }, toRef: { displayId: "fix-tax", repository: own } }];
    serve = (s) => {
      const path = s.url.slice(API.length);
      const key = `${s.method} ${path}`;
      if (!s.url.startsWith(`${API}/`)) return undefined;
      if (key === "GET /pull-requests/7") return { id: 7, title: "fix totals", state: "OPEN", fromRef: { displayId: "fix-tax", latestCommit: HEAD, repository: source }, toRef: { displayId: "main", repository: own } };
      if (path.startsWith("/pull-requests/7/diff")) return { diffs: [] };
      if (path.startsWith("/pull-requests/7/commits")) return { values: [{ id: HEAD, message: "m" }], isLastPage: true };
      if (key === "POST /pull-requests/7/comments") return { id: 1 };
      if (path.startsWith("/pull-requests?state=OPEN&at=refs%2Fheads%2Ffix-tax")) return { values: prs, isLastPage: true };
      // the text filter matches longer names too
      if (path.startsWith("/branches?filterText=codeotter%2Ffix-7-abc1234")) return { values: [{ displayId: `${BRANCH}-old`, latestCommit: sha(9) }, ...(tip ? [{ displayId: BRANCH, latestCommit: tip }] : [])], isLastPage: true };
      if (key === "POST /branches") { tip = String(s.json?.startPoint); return { displayId: s.json?.name, latestCommit: tip }; }
      const raw = /^\/raw\/([^?]+)\?at=([0-9a-f]{40})$/.exec(path);
      if (raw) return trees.get(raw[2])?.[raw[1]] ?? gone();
      const edit = s.method === "PUT" && /^\/browse\/(.+)$/.exec(path);
      if (edit) {
        const field = (n: string) => s.parts?.find((p) => p.name === n)?.value;
        const now = trees.get(tip)?.[edit[1]];
        if (field("content") === now || field("sourceCommitId") !== (now === undefined ? undefined : tip)) return new Response("{}", { status: 409 });
        const next = sha(trees.size);
        trees.set(next, { ...trees.get(tip), [edit[1]]: String(field("content")) });
        tip = next;
        return { id: next };
      }
      if (key === "POST /pull-requests") { prs.push({ id: 8, version: 4, reviewers: [{ user: { name: "lead", slug: "lead" } }], fromRef: { displayId: BRANCH, repository: own }, toRef: { displayId: "fix-tax", repository: own } }); return prs.at(-1); }
      if (key === "GET /pull-requests/8") return prs.at(-1);
      if (key === "PUT /pull-requests/8") return {};
      return undefined;
    };
    sent = [];
    await review(url);
    const res = await fixStacked(url, repo);
    assert.deepEqual([res.url, res.updated, res.applied, res.skipped], ["https://bb.corp/projects/PROJ/repos/app/pull-requests/8", false, 2, 0]);
    assert.deepEqual(writes().map((s) => `${s.method} ${s.url}`), [`POST ${API}/branches`, `PUT ${API}/browse/src/cart.js`, `PUT ${API}/browse/message`, `POST ${API}/pull-requests`, `POST ${API}/pull-requests/7/comments`]);
    const [branch, first, second, open] = writes();
    assert.deepEqual(branch.json, { name: BRANCH, startPoint: HEAD });
    assert.match(first.type, /^multipart\/form-data; boundary=/);
    assert.deepEqual(first.parts?.map((p) => [p.name, p.filename]), [["content", "cart.js"], ["message", undefined], ["branch", undefined], ["sourceCommitId", undefined]]);
    assert.deepEqual([first.parts?.[0].value, first.parts?.[2].value, first.parts?.[3].value], [fixedText["src/cart.js"], BRANCH, HEAD]);
    assert.deepEqual([second.parts?.[0].value, second.parts?.[3].value], [fixedText.message, sha(1)], "each file's commit builds on the one before");
    assert.deepEqual([open.json?.title, open.json?.fromRef, open.json?.toRef], ["CodeOtter fixes for #7: fix totals", { id: `refs/heads/${BRANCH}`, repository: own }, { id: "refs/heads/fix-tax", repository: own }]);
    assert.match(String(open.json?.description), /- finding 2 \[LOW\] `message:L2`: Shout/);
    assert.ok(sent.every((s) => s.auth === "Bearer dc" && s.redirect === "manual" && s.url.startsWith("https://bb.corp/")));
    ctx.diagnostic("Data Center: a branch at the head commit, one multipart edit per file, then a PR into the head branch");

    sent = [];
    assert.equal((await fixStacked(url, repo)).updated, true);
    assert.deepEqual(writes().map((s) => `${s.method} ${s.url}`), [`PUT ${API}/pull-requests/8`, `POST ${API}/pull-requests/7/comments`], "an edit that changes nothing would be a 409");
    assert.deepEqual(Object.keys(writes()[0].json || {}), ["version", "title", "description", "reviewers"]);
    assert.deepEqual([writes()[0].json?.version, writes()[0].json?.reviewers], [4, [{ user: { name: "lead" } }]]);
    // the fix branch lacks one of the files (the PR added it later): it is created there, with no source commit
    const at = tip;
    trees.set(at, { "src/cart.js": fixedText["src/cart.js"] });
    sent = [];
    await fixStacked(url, repo);
    assert.deepEqual(writes().map((s) => `${s.method} ${s.url}`), [`PUT ${API}/browse/message`, `PUT ${API}/pull-requests/8`, `POST ${API}/pull-requests/7/comments`]);
    assert.deepEqual(writes()[0].parts?.map((p) => p.name), ["content", "message", "branch"]);
    ctx.diagnostic("Data Center: a re-run adds to the fix branch and updates the open fix PR");

    for (const [from, why] of [[fork, "a fork"], [undefined, "a deleted fork"]] as const) {
      source = from;
      sent = [];
      await assert.rejects(fixStacked(url, repo), /lives in a fork/, why);
      assert.equal(writes().length, 0, `${why}: nothing is written`);
    }
    const ops = makeForge("bitbucketdc", { kind: "bitbucketdc", label: "Bitbucket Data Center", url: "https://bb.corp", token: "dc" }).stacked;
    const c = { branch: BRANCH, headSha: HEAD, headBranch: "fix-tax", files: [{ path: "../x", content: "" }], message: "m" };
    sent = [];
    await assert.rejects(ops.commit(repo, c), /Invalid file path/);
    await assert.rejects(ops.commit(repo, { ...c, branch: "main" }), /Invalid head commit or branch/);
    assert.equal(sent.length, 0, "refused before any request");
    ctx.diagnostic("Data Center: forks, unsafe paths and other branches are refused");
  }
});
