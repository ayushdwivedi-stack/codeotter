// Outbound limits (core/outbound.ts): the circuit breaker opens after consecutive service failures and half-opens after
// the cool-down, client errors keep it closed, a caller's cancel does not count, Retry-After and rate-limit headers pause
// the key, spacing holds starts apart, and limits resolve by key, then family. fetch is stubbed.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("outbound limits", async (ctx) => {
  const home = mkdtempSync(join(tmpdir(), "codeotter-outbound-"));
  Object.assign(process.env, { CODEOTTER_HOME: home, CODEOTTER_UPDATE_CHECK: "0" });
  const realFetch = globalThis.fetch;
  let reply: () => Response | Promise<Response> = () => new Response("{}");
  let calls = 0;
  globalThis.fetch = async () => { calls++; return reply(); };
  ctx.after(() => { globalThis.fetch = realFetch; rmSync(home, { recursive: true, force: true }); });

  const { guarded, guardedFetch, setLimit, limitFor, resetOutbound, pauseUntil, DEFAULT_LIMIT } = await import("../core/outbound.ts");
  const url = "https://git.example.test/api";

  ctx.diagnostic("limits resolve by key, then family, then default");
  setLimit("gitlab", { failures: 3 });
  setLimit("gitlab:https://gl.example.test", { coolMs: 5 });
  assert.deepEqual(limitFor("gitlab:https://gl.example.test"), { ...DEFAULT_LIMIT, failures: 3, coolMs: 5 });
  assert.deepEqual(limitFor("gitlab:https://other.test"), { ...DEFAULT_LIMIT, failures: 3 });
  assert.deepEqual(limitFor("github"), DEFAULT_LIMIT);
  setLimit("gitlab", null);
  setLimit("gitlab:https://gl.example.test", null);

  ctx.diagnostic("breaker opens after N 5xx answers, fails fast, half-opens after the cool-down");
  setLimit("t", { failures: 2, coolMs: 50 });
  reply = () => new Response("down", { status: 502 });
  assert.equal((await guardedFetch("t:a", "Svc", url)).status, 502);
  assert.equal((await guardedFetch("t:a", "Svc", url)).status, 502);
  calls = 0;
  await assert.rejects(guardedFetch("t:a", "Svc", url), /Svc is failing \(2 errors in a row\)/);
  assert.equal(calls, 0, "an open breaker sends nothing");
  await guardedFetch("t:b", "Other", url).catch(() => {});
  assert.equal(calls, 1, "keys are independent");
  await new Promise((r) => setTimeout(r, 60));
  reply = () => new Response("{}");
  assert.equal((await guardedFetch("t:a", "Svc", url)).status, 200, "the probe goes through");
  assert.equal((await guardedFetch("t:a", "Svc", url)).status, 200, "a good probe closes the breaker");

  ctx.diagnostic("a failed probe reopens at once");
  reply = () => new Response("down", { status: 500 });
  await guardedFetch("t:c", "C", url);
  await guardedFetch("t:c", "C", url);
  await new Promise((r) => setTimeout(r, 60));
  await guardedFetch("t:c", "C", url);
  await assert.rejects(guardedFetch("t:c", "C", url), /C is failing/);

  ctx.diagnostic("4xx answers mean the service is up; network errors count; a cancel does not");
  reply = () => new Response("nope", { status: 404 });
  for (let i = 0; i < 5; i++) assert.equal((await guardedFetch("t:d", "D", url)).status, 404);
  reply = () => { throw new TypeError("fetch failed"); };
  await assert.rejects(guardedFetch("t:e", "E", url), /fetch failed/);
  await assert.rejects(guardedFetch("t:e", "E", url), /fetch failed/);
  await assert.rejects(guardedFetch("t:e", "E", url), /E is failing/);
  const abort = () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); };
  for (let i = 0; i < 3; i++) await assert.rejects(guarded("t:f", "F", async () => abort()), /aborted/);
  assert.equal(await guarded("t:f", "F", async () => "up"), "up", "cancels never open the breaker");

  ctx.diagnostic("Retry-After and a spent rate limit pause the key; a long pause fails fast");
  const now = 1_000_000_000_000;
  assert.equal(pauseUntil(new Response("", { status: 429, headers: { "retry-after": "7" } }), now), now + 7000);
  assert.equal(pauseUntil(new Response("", { status: 200, headers: { "retry-after": "7" } }), now), 0, "Retry-After counts only on 403/429/503");
  assert.equal(pauseUntil(new Response("", { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 + 30) } }), now), now + 30000);
  assert.equal(pauseUntil(new Response("", { headers: { "ratelimit-remaining": "0", "ratelimit-reset": "12" } }), now), now + 12000);
  assert.equal(pauseUntil(new Response("", { headers: { "x-ratelimit-remaining": "4", "x-ratelimit-reset": "12" } }), now), 0);
  setLimit("p", { maxWaitMs: 1000 });
  reply = () => new Response("", { status: 429, headers: { "retry-after": "120" } });
  await guardedFetch("p:a", "P", url);
  calls = 0;
  await assert.rejects(guardedFetch("p:a", "P", url), /P rate limit: try again in 12\d s/);
  assert.equal(calls, 0);
  reply = () => new Response("", { status: 429, headers: { "retry-after": "0.1" } });
  await guardedFetch("p:b", "P", url);
  reply = () => new Response("{}");
  const t0 = Date.now();
  await guardedFetch("p:b", "P", url);
  assert.ok(Date.now() - t0 >= 80, "a short pause is waited out");

  ctx.diagnostic("spacing holds request starts apart");
  setLimit("s", { minGapMs: 40 });
  const t1 = Date.now();
  await Promise.all([guardedFetch("s:a", "S", url), guardedFetch("s:a", "S", url), guardedFetch("s:a", "S", url)]);
  assert.ok(Date.now() - t1 >= 75, "three starts span two gaps");

  ctx.diagnostic("reset clears all state");
  resetOutbound();
  reply = () => new Response("{}");
  assert.equal((await guardedFetch("t:c", "C", url)).status, 200);
});
