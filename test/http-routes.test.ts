// The HTTP app through app.request(): no server, no port. A temp CODEOTTER_HOME with file storage, PATH cut down to node's
// own directory so neither a local PocketBase nor gh is found, and outbound fetch refused.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

test("http routes", async (ctx) => {
  const home = mkdtempSync(join(tmpdir(), "codeotter-http-"));
  Object.assign(process.env, { CODEOTTER_HOME: home, PATH: dirname(process.execPath), REPO: "acme/api", CODEOTTER_UPDATE_CHECK: "0" });
  delete process.env.PB_URL;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => { throw new Error(`unexpected fetch ${url}`); };
  ctx.after(() => { globalThis.fetch = realFetch; rmSync(home, { recursive: true, force: true }); });

  const { initializeCore } = await import("../core/server.ts");
  const { app } = await import("../core/app.ts");
  await initializeCore();
  const json = async (res: Response): Promise<[number, Record<string, unknown>]> => [res.status, (await res.json()) as Record<string, unknown>];

  {
    const [status, body] = await json(await app.request("/healthz"));
    assert.equal(status, 200);
    assert.deepEqual(body.storage, { kind: "files", ok: true });
  }
  ctx.diagnostic("healthz reports file storage");

  {
    const res = await app.request("/api/me", { headers: { "sec-fetch-site": "cross-site" } });
    assert.deepEqual(await json(res), [403, { error: "Cross-site request refused" }]);
    assert.equal((await app.request("/score?pr=1", { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
    assert.equal((await app.request("/api/me", { headers: { "sec-fetch-site": "same-origin" } })).status, 200);
  }
  ctx.diagnostic("cross-site requests to /api and /score are refused");

  {
    assert.deepEqual(await json(await app.request("/api/nope")), [404, { error: "Not found" }]);
    assert.deepEqual(await json(await app.request("/api/learnings")), [404, { error: "Not found" }], "GET on a POST-only route");
    assert.deepEqual(await json(await app.request("/api/settings/nope")), [500, { error: "No settings page nope" }]);
    assert.deepEqual(await json(await app.request("/api/settings/repos/x")), [405, { error: "POST only" }]);
    assert.deepEqual(await json(await app.request("/api/settings/git/test", { method: "POST" })), [500, { error: "No action test on git" }]);
  }
  ctx.diagnostic("unknown /api paths are JSON 404s; unknown settings pages and GET on actions are refused");

  {
    const big = JSON.stringify({ rule: "x".repeat(1_100_000) });
    const res = await app.request("/api/learnings", { method: "POST", body: big, headers: { "content-type": "application/json" } });
    assert.deepEqual(await json(res), [413, { error: "Request body too large" }]);
  }
  ctx.diagnostic("API bodies over 1 MB are refused with 413");

  {
    assert.deepEqual(await json(await app.request("/webhooks/github")), [405, { error: "POST only" }]);
    const res = await app.request("/webhooks/github", { method: "POST", body: "{}", headers: { "x-github-event": "ping", "x-github-delivery": "d1" } });
    assert.deepEqual(await json(res), [503, { error: "No github webhook secret configured (Admin / Git providers)" }]);
    assert.deepEqual(await json(await app.request("/webhooks/forgejo", { method: "POST", body: "{}" })), [404, { error: "Forgejo is not configured" }]);
    assert.equal((await app.request("/webhooks/gitlab", { method: "POST", body: "{}" })).status, 404, "unknown source");
  }
  ctx.diagnostic("webhooks: POST only, unconfigured sources and missing secrets refused before any work");

  {
    // file storage has no accounts: the single operator is owner, so gated routes answer
    const [status, body] = await json(await app.request("/api/reviews?org=acme"));
    assert.equal(status, 200);
    assert.equal(body.store, "files");
    assert.deepEqual(await json(await app.request("/api/reviews?org=acme/shop")), [500, { error: "Bad organization" }]);
    const settings = await app.request("/api/settings/repos");
    assert.equal(settings.status, 200);
    assert.ok(Array.isArray(((await settings.json()) as { sections?: unknown }).sections));
  }
  ctx.diagnostic("gated routes answer the operator in file mode; ?org= is validated");

  {
    // onboarding's language model list is PROVIDERS minus local models, so it cannot drift from Settings
    const { PROVIDERS } = await import("../core/providers.ts");
    const [status, body] = await json(await app.request("/api/onboarding"));
    assert.equal(status, 200);
    const list = body.llmProviders as { id: string; label: string }[];
    assert.deepEqual(list.map((p) => p.id), Object.keys(PROVIDERS).filter((k) => !PROVIDERS[k].local));
    for (const id of ["gemini", "groq", "deepseek", "ollama", "custom"]) assert.ok(list.some((p) => p.id === id), id);
    assert.equal(list.find((p) => p.id === "openai")?.label, "OpenAI (ChatGPT)");
  }
  ctx.diagnostic("onboarding status lists the hosted language model providers");

  {
    // analytics events in file mode: one JSON line each in CODEOTTER_HOME/analytics.jsonl
    const post = await app.request("/api/learnings?org=acme", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prUrl: "https://github.com/acme/api/pull/3", title: "noise" }) });
    assert.equal(post.status, 200);
    const [status, body] = await json(await app.request("/api/analytics?org=acme&days=7"));
    assert.equal(status, 200);
    const totals = (body.sections as { id: string; items?: { label: string; hint?: string }[] }[]).find((s) => s.id === "totals");
    assert.equal(totals?.items?.find((i) => i.label === "Acceptance rate")?.hint, "0 applied · 0 posted · 1 dismissed");
  }
  ctx.diagnostic("analytics reads events from the JSON-file store");

  {
    const res = await app.request("/api/hf-avatar?owner=qwen");
    assert.equal(res.status, 302);
    assert.match(res.headers.get("location") ?? "", /cdn-avatars\.huggingface\.co/);
    assert.equal(res.headers.get("cache-control"), "public, max-age=86400");
    const fav = await app.request("/favicon.svg");
    assert.equal(fav.status, 200);
    assert.equal(fav.headers.get("content-type"), "image/svg+xml; charset=utf-8");
  }
  ctx.diagnostic("avatar redirect keeps its cache header; favicon is served");

  {
    // the Model provider dialog lists models from what is typed: chat models only, nothing saved or audited
    const seen: string[] = [];
    globalThis.fetch = async (url, init) => {
      seen.push(`${url} ${new Headers(init?.headers).get("authorization")}`);
      return Response.json({ data: [{ id: "gpt-z" }, { id: "text-embedding-3-small" }, { id: "whisper-1" }, { id: "gpt-a" }] });
    };
    const list = (body: Record<string, unknown>) => app.request("/api/settings/model/listmodels", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const [status, body] = await json(await list({ row: "llm", provider: "openai", apiKey: "sk-typed", baseUrl: "https://api.openai.com/v1" }));
    assert.equal(status, 200);
    assert.deepEqual((body.options as { value: string }[]).map((o) => o.value), ["gpt-a", "gpt-z"]);
    assert.deepEqual(seen, ["https://api.openai.com/v1/models Bearer sk-typed"]);
    const [, none] = await json(await list({ row: "llm", provider: "openai", apiKey: "", baseUrl: "https://api.openai.com/v1" }));
    assert.deepEqual(none.options, []);
    assert.equal(seen.length, 1);
    globalThis.fetch = async () => Response.json({ error: "bad key" }, { status: 401 });
    const [bad, err] = await json(await list({ row: "llm", provider: "openai", apiKey: "sk-wrong", baseUrl: "https://api.openai.com/v1" }));
    assert.equal(bad, 500);
    assert.match(String(err.error), /listed no models/);
    globalThis.fetch = async (url) => { throw new Error(`unexpected fetch ${url}`); };
  }
  ctx.diagnostic("listmodels lists chat models from a typed key without saving it");

  {
    // a running review's transcript: what happened so far, then each update, then done
    const { agentLog } = await import("../core/agent.ts");
    const { activeReviews } = await import("../core/review.ts");
    const url = "https://github.com/acme/api/pull/9";
    const log = agentLog();
    log.add({ type: "text", text: "Looking at " });
    let finish = () => {};
    const promise = new Promise<void>((r) => { finish = r; });
    const running = { done: false, state: {}, log, promise } as unknown as Parameters<typeof activeReviews.set>[1];
    activeReviews.set(url, running);
    const res = await app.request(`/api/review-stream?pr=${encodeURIComponent(url)}&org=acme`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const text = new TextDecoder();
    let seen = text.decode((await reader.read()).value);
    log.append(0, "a.ts");
    finish();
    for (let part = await reader.read(); !part.done; part = await reader.read()) seen += text.decode(part.value);
    activeReviews.delete(url);
    assert.deepEqual(seen.split("\n\n").filter((e) => e.startsWith("data: {")).map((e) => JSON.parse(e.slice(6)) as unknown), [{ i: 0, entry: { type: "text", text: "Looking at " } }, { i: 0, delta: "a.ts" }]);
    assert.match(seen, /event: done/);
    assert.match(await (await app.request(`/api/review-stream?pr=${encodeURIComponent(url)}&org=acme`)).text(), /^event: done/, "nothing is running");
    assert.notEqual((await app.request(`/api/review-stream?pr=${encodeURIComponent(url)}&org=other`)).status, 200, "another organization");
  }
  ctx.diagnostic("the review stream replays, follows and ends");
});
