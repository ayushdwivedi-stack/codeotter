// OpenAI-compatible chat requests: Claude 4 and later carry max_tokens 16000; Claude 5, OpenAI GPT-5 and later, o-series and
// gpt-chat ids drop temperature; every other model keeps the review temperature and sends no max_tokens.
// Runs reviewDiff in a child process with fetch stubbed against throwaway storage, so nothing leaves the machine. The stub
// answers through the strict OpenAI stand-in (test/helpers/openai-strict.ts): a request OpenAI would turn down with HTTP 400 fails here too.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

// Claude 5: output budget, no temperature. claude-haiku-5-5 is the one family name the other Claude 5 ids do not cover.
const CLAUDE_5 = ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-1", "anthropic/claude-sonnet-5", "anthropic/claude-sonnet-5.5"];
// Claude 4: output budget and the review temperature.
const CLAUDE_4 = ["claude-sonnet-4-5", "claude-haiku-4-5-20251001", "anthropic/claude-sonnet-4.5"];
// OpenAI GPT-5 and later, o-series and gpt-chat: no temperature and no max_tokens (the stand-in answers HTTP 400 to either).
const NO_TEMPERATURE = ["gpt-5", "gpt-5-mini", "gpt-5.6-sol", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-luna", "openai/gpt-6.2-sol", "o3", "openai/o3-pro", "gpt-chat-latest"];
// Claude 3.x puts the version first; the rest are not Claude, or are OpenAI models that still take a temperature. All keep the request they had before the budget existed.
const UNCHANGED = ["claude-3-5-sonnet-latest", "anthropic/claude-3.5-sonnet", "gpt-4o", "gpt-4.1", "openai/gpt-4o-mini", "gpt-oss-120b", "openai/gpt-oss-20b", "chatgpt-4o-latest", "MiniMax-M3", "qwen2.5-coder:latest", "my-claude-finetune"];
// Ids whose passes are all checked again with a finding in the review, so the self-check pass (temperature 0) runs too.
const SELF_CHECK = [["gpt-6.2-sol", undefined, undefined], ["gpt-4.1", 0.2, 0]] as const;

// One chat request as the runner records it (messages replaced by their count).
type SentBody = { model?: string; max_tokens?: number; temperature?: number; messages: number };
// What one reviewDiff call sent, and the error it ended with when the stand-in turned a request down.
type Run = { bodies: SentBody[]; error?: string };

test("openai-compatible request shape", async (ctx) => {
  const temp = mkdtempSync(join(tmpdir(), "codeotter-oai-"));
  try {
    const runner = join(temp, "check.ts");
    writeFileSync(runner, `
      import http from 'node:http';
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      http.Server.prototype.listen = () => { throw Error('Unexpected HTTP server'); };
      const { strictOpenAI, reviewAnswer } = await import(${JSON.stringify(pathToFileURL(resolve("test/helpers/openai-strict.ts")).href)});
      const sent = [];
      let answer = reviewAnswer();
      globalThis.fetch = async (url, opts) => {
        if (!String(url).startsWith('https://proxy.example.test/v1/chat/completions')) throw Error('Unexpected network request ' + url);
        const body = JSON.parse(opts.body);
        sent.push(body);
        const { status, json } = strictOpenAI(body, answer);
        return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
      };
      const core = await import(${JSON.stringify(pathToFileURL(resolve("core/server.ts")).href)});
      const diff = 'diff --git a/a.js b/a.js\\n--- a/a.js\\n+++ b/a.js\\n@@ -1 +1 @@\\n-a\\n+b\\n';
      const files = [{ path: 'a.js', additions: 1, deletions: 1 }];
      const bodiesFor = async (model) => {
        sent.length = 0;
        let error;
        try {
          await core.reviewDiff({ diff, files, llm: { provider: 'custom', baseUrl: 'https://proxy.example.test/v1', apiKey: 'test-key', model } });
        } catch (e) {
          error = String(e && e.message || e).slice(0, 400);
        }
        return { bodies: sent.map((b) => ({ ...b, messages: b.messages.length })), ...(error ? { error } : {}) };
      };
      const saved = {};
      for (const model of ${JSON.stringify([...CLAUDE_5, ...CLAUDE_4, ...NO_TEMPERATURE, ...UNCHANGED])}) saved[model] = await bodiesFor(model);
      // A review that returns one finding: the self-check pass (temperature 0) runs after the review pass.
      answer = reviewAnswer('a.js');
      const selfCheck = {};
      for (const model of ${JSON.stringify(SELF_CHECK.map(([model]) => model))}) selfCheck[model] = await bodiesFor(model);
      answer = reviewAnswer();
      writeFileSync(join(process.env.CODEOTTER_HOME, 'config.json'), JSON.stringify({ review: { temperature: 0.7 } }));
      const userSet = {};
      for (const model of ['gpt-6.2-sol', 'gpt-4.1', 'claude-sonnet-4-5', 'claude-sonnet-5-5']) userSet[model] = await bodiesFor(model);
      console.log('RESULT ' + JSON.stringify({ saved, selfCheck, userSet }));
    `);
    const result = await promisify(execFile)(process.execPath, [runner], { encoding: "utf8", env: { SystemRoot: process.env.SystemRoot, PATH: "", CODEOTTER_HOME: temp, CODEOTTER_UPDATE_CHECK: "0" }, timeout: 20000 });
    const { saved, selfCheck, userSet } = JSON.parse((result.stdout.split("\n").find((line) => line.startsWith("RESULT ")) ?? "").slice("RESULT ".length)) as { saved: Record<string, Run>; selfCheck: Record<string, Run>; userSet: Record<string, Run> };

    // Collect every mismatch first so one failure lists all the model ids that are wrong.
    const problems: string[] = [];
    const expectBody = (model: string, run: Run, maxTokens: number | undefined, temperature: number | undefined, label: string) => {
      if (run.error) problems.push(`${model} (${label}): the request failed: ${run.error}`);
      if (!run.bodies.length) problems.push(`${model} (${label}): no request reached the endpoint`);
      for (const b of run.bodies) {
        const keys = Object.keys(b).sort().join();
        // every request is streamed; the review pass offers the agent its tools
        const want = ["messages", "model", "stream", "stream_options", ...(label === "self-check pass" ? [] : ["tools"]), ...(maxTokens === undefined ? [] : ["max_tokens"]), ...(temperature === undefined ? [] : ["temperature"])].sort().join();
        if (b.model !== model || b.max_tokens !== maxTokens || b.temperature !== temperature || keys !== want) {
          problems.push(`${model} (${label}): sent max_tokens=${b.max_tokens} temperature=${b.temperature} keys=${keys}; expected max_tokens=${maxTokens} temperature=${temperature} keys=${want}`);
        }
      }
    };
    for (const model of CLAUDE_5) expectBody(model, saved[model], 16000, undefined, "default");
    for (const model of CLAUDE_4) expectBody(model, saved[model], 16000, 0.2, "default");
    for (const model of NO_TEMPERATURE) expectBody(model, saved[model], undefined, undefined, "default");
    for (const model of UNCHANGED) expectBody(model, saved[model], undefined, 0.2, "default");
    // With a finding in the review the self-check pass runs as the second request, with temperature 0 where the model takes one.
    for (const [model, reviewTemperature, checkTemperature] of SELF_CHECK) {
      const { bodies, error } = selfCheck[model];
      if (bodies.length !== 2) problems.push(`${model} (self-check): expected the review and the self-check request, got ${bodies.length}`);
      expectBody(model, { bodies: bodies.slice(0, 1), error }, undefined, reviewTemperature, "review pass");
      expectBody(model, { bodies: bodies.slice(1) }, undefined, checkTemperature, "self-check pass");
    }
    // A review temperature the user chose is passed through, except to the models that refuse it.
    expectBody("gpt-6.2-sol", userSet["gpt-6.2-sol"], undefined, undefined, "temperature 0.7");
    expectBody("gpt-4.1", userSet["gpt-4.1"], undefined, 0.7, "temperature 0.7");
    expectBody("claude-sonnet-4-5", userSet["claude-sonnet-4-5"], 16000, 0.7, "temperature 0.7");
    expectBody("claude-sonnet-5-5", userSet["claude-sonnet-5-5"], 16000, undefined, "temperature 0.7");
    assert.deepEqual(problems, [], "request body differs for:\n" + problems.join("\n"));
    ctx.diagnostic(`Claude 4+: max_tokens 16000 (${CLAUDE_4.length + CLAUDE_5.length} ids); no temperature: Claude 5 (${CLAUDE_5.length} ids) and OpenAI GPT-5+/o-series/gpt-chat (${NO_TEMPERATURE.length} ids); ${UNCHANGED.length} other ids unchanged; self-check pass checked for ${SELF_CHECK.length} ids`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
