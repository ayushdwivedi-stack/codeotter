// Code search on Azure DevOps and Bitbucket Data Center.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

type Body = Record<string, unknown>;
type Sent = { method: string; url: string; auth?: string; redirect?: RequestInit["redirect"]; body?: Body };
type Route = [method: string, url: string, reply: (url: string, body: Body | undefined) => Response | object];

test("Azure DevOps and Bitbucket Data Center code search", async (ctx) => {
  const home = mkdtempSync(join(tmpdir(), "codeotter-search-"));
  Object.assign(process.env, {
    CODEOTTER_HOME: home, PATH: dirname(process.execPath), CODEOTTER_UPDATE_CHECK: "0",
    AZURE_DEVOPS_TOKEN: "pat", AZURE_DEVOPS_ORGS: "contoso", BITBUCKET_DC_URL: "https://bb.corp.test", BITBUCKET_DC_TOKEN: "dc",
  });
  delete process.env.PB_URL;
  const realFetch = globalThis.fetch;
  let routes: Route[] = [];
  let sent: Sent[] = [];
  globalThis.fetch = async (url: string | URL | Request, init: RequestInit = {}) => {
    const method = init.method || "GET";
    const body: Body | undefined = init.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ method, url: String(url), auth: (init.headers as Record<string, string> | undefined)?.authorization, redirect: init.redirect, body });
    const hit = routes.find(([m, u]) => m === method && String(url).startsWith(u));
    if (!hit) return new Response("not found", { status: 404 });
    const out = hit[2](String(url), body);
    return out instanceof Response ? out : Response.json(out);
  };
  const reset = (r: Route[]) => { routes = r; sent = []; };
  try {
    const { makeForge } = await import("../core/forges.ts");
    const rel = await import("../core/related.ts");

    const SEARCH = "https://almsearch.dev.azure.com/contoso/Web%20Shop/_apis/search/codesearchresults?api-version=7.1";
    const az = makeForge("azure", { kind: "azure", label: "Azure DevOps", fixed: true, url: "https://dev.azure.com", token: "pat", orgs: ["contoso"] });
    const azHits = (name = "api") => ({ count: 4, results: [
      { fileName: "use.ts", path: "/src/use.ts", repository: { name }, matches: { content: [{ charOffset: 10, length: 10, line: 12, codeSnippet: "import x\nconst t = totalPrice(items);" }] } },
      { fileName: "o.ts", path: "/src/o.ts", repository: { name: "other" }, matches: { content: [{ charOffset: 1, length: 10, line: 3 }] } },
      { fileName: "x", path: "/../etc/passwd", repository: { name: "api" } },
      { fileName: "b.ts", path: "/lib/b.ts", repository: { name: "API" }, matches: { content: [{ charOffset: 3, length: 10 }] } },
      null,
    ] });
    reset([["POST", SEARCH, () => azHits()]]);
    assert.deepEqual(await az.searchCode("azure~contoso/Web Shop/api", "totalPrice", 5), [
      { path: "src/use.ts", line: 12, snippet: "const t = totalPrice(items);" },
      { path: "lib/b.ts", line: 0, snippet: "" },
    ], "other repositories and unsafe paths dropped; a match without a line keeps line 0");
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].body, { searchText: "totalPrice", $skip: 0, $top: 5, filters: { Project: ["Web Shop"], Repository: ["api"] }, includeFacets: false });
    assert.equal(sent[0].auth, `Basic ${Buffer.from(":pat").toString("base64")}`);
    assert.equal(sent[0].redirect, "manual", "redirects are never followed with the token");
    reset([["POST", SEARCH, () => azHits()]]);
    assert.equal((await az.searchCode("azure~contoso/Web Shop/api", "totalPrice", 1))?.length, 1, "limit");
    for (const status of [400, 404]) {
      reset([["POST", SEARCH, () => new Response("Code Search is not installed", { status })]]);
      assert.equal(await az.searchCode("azure~contoso/Web Shop/api", "totalPrice"), null, `${status}: no Code Search extension`);
    }
    reset([["POST", SEARCH, () => new Response("boom", { status: 500 })]]);
    await assert.rejects(az.searchCode("azure~contoso/Web Shop/api", "totalPrice"), /failed \(500\)/);
    reset([["POST", SEARCH, () => new Response(null, { status: 302, headers: { location: "https://evil.example/x" } })]]);
    await assert.rejects(az.searchCode("azure~contoso/Web Shop/api", "totalPrice"), /failed \(302\)/);
    assert.equal(sent.length, 1, "a redirect is not followed");
    const noToken = makeForge("azure", { kind: "azure", label: "Azure DevOps", fixed: true, url: "https://dev.azure.com", token: "", orgs: ["contoso"] });
    reset([]);
    await assert.rejects(noToken.searchCode("azure~contoso/Web Shop/api", "totalPrice"), /Configure an access token/);
    assert.equal(sent.length, 0, "nothing is sent without a token");
    ctx.diagnostic("Azure DevOps: Code Search POST on almsearch.dev.azure.com, project + repository filters, PAT, null without the extension");

    const DC_SEARCH = "https://bb.corp.test/rest/search/latest/search";
    const dc = makeForge("bitbucketdc", { kind: "bitbucketdc", label: "Bitbucket Data Center", url: "https://bb.corp.test", token: "dc" });
    const repo = (key: string, slug: string) => ({ slug, project: { key } });
    const dcHits = { scope: { type: "REPOSITORY" }, code: { category: "primary", isLastPage: true, count: 3, start: 0, values: [
      { repository: repo("PROJ", "app"), file: "src/checkout.ts", hitCount: 1, hitContexts: [[{ line: 9, text: "import x" }, { line: 10, text: "const t = <em>totalPrice</em>(a &amp;&amp; b, &quot;s&quot;, &lt;T&gt;);" }]] },
      { repository: repo("OTHER", "app"), file: "src/x.ts", hitContexts: [[{ line: 1, text: "<em>totalPrice</em>" }]] },
      { repository: repo("proj", "APP"), file: "lib/y.ts", hitContexts: [] },
      { repository: repo("PROJ", "app"), file: "../secret", hitContexts: [[{ line: 1, text: "<em>totalPrice</em>" }]] },
    ] } };
    reset([["POST", DC_SEARCH, () => dcHits]]);
    assert.deepEqual(await dc.searchCode("bitbucketdc~PROJ/app", "totalPrice", 5), [
      { path: "src/checkout.ts", line: 10, snippet: 'const t = totalPrice(a && b, "s", <T>);' },
      { path: "lib/y.ts", line: 0, snippet: "" },
    ], "the <em> line, HTML removed; other repositories and unsafe paths dropped");
    assert.deepEqual(sent[0].body, { query: '"totalPrice" project:PROJ repo:app', entities: { code: {} }, limits: { primary: 5, secondary: 0 } });
    assert.equal(sent[0].auth, "Bearer dc");
    assert.equal(sent[0].url, DC_SEARCH, "the configured origin only");
    reset([["POST", DC_SEARCH, () => new Response("no search", { status: 404 })]]);
    assert.equal(await dc.searchCode("bitbucketdc~PROJ/app", "totalPrice"), null, "404: the server has no search");
    reset([["POST", DC_SEARCH, () => new Response("search unavailable", { status: 503 })]]);
    await assert.rejects(dc.searchCode("bitbucketdc~PROJ/app", "totalPrice"), /failed \(503\)/);
    ctx.diagnostic("Bitbucket Data Center: search REST API on the configured origin, project and repo filters, null on 404");

    reset([
      ["POST", SEARCH, (_u, b) => ((b?.filters as { Repository?: string[] })?.Repository?.[0] === "web" ? azHits("web") : new Response("no", { status: 404 }))],
      ["POST", DC_SEARCH, (_u, b) => (String(b?.query).includes("repo:web") ? { code: { values: [{ repository: repo("PROJ", "web"), file: "src/checkout.ts", hitContexts: [[{ line: 10, text: "const t = <em>totalPrice</em>(items);" }]] }] } } : new Response("no", { status: 404 }))],
    ]);
    const r = await rel.relatedImpact(["azure~contoso/Web Shop/web", "azure~contoso/Web Shop/old", "bitbucketdc~PROJ/web", "bitbucketdc~PROJ/old"], ["totalPrice"], "a".repeat(40));
    assert.deepEqual(Object.fromEntries(r.related.map((x) => [x.repo, [x.status, x.callers]])), {
      "azure~contoso/Web Shop/web": ["ok", 1], "azure~contoso/Web Shop/old": ["unsupported", 0],
      "bitbucketdc~PROJ/web": ["ok", 1], "bitbucketdc~PROJ/old": ["unsupported", 0],
    });
    assert.ok(r.relatedFormatted.includes("[azure~contoso/Web Shop/web] src/use.ts:12 uses 'totalPrice'"));
    assert.ok(r.relatedFormatted.includes("[bitbucketdc~PROJ/web] src/checkout.ts:10 uses 'totalPrice'"));
    assert.ok(sent.every((s) => s.url === SEARCH || s.url === DC_SEARCH));
    ctx.diagnostic("relatedImpact: Azure DevOps and Bitbucket Data Center usages in the prompt; missing search reported as unsupported");
  } finally {
    globalThis.fetch = realFetch;
  }
});
