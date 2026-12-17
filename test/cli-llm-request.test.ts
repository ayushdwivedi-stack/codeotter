// The CLI's own model call.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REASONING_IDS, startStrictOpenAI } from "./helpers/openai-strict.ts";

test("CLI model call: default models and request body", async (ctx) => {
  const home = mkdtempSync(join(tmpdir(), "codeotter-cli-llm-"));
  Object.assign(process.env, { CODEOTTER_HOME: home, CODEOTTER_UPDATE_CHECK: "0", PB_URL: "" });
  const { requestLlm, resolveModelConfig } = await import("../tui/codeotter.ts");
  const mock = await startStrictOpenAI(() => "ok");
  const problems: string[] = [];
  let calls = 0;
  try {
    const check = async (provider: string, model: string | undefined, want: { model: string; temperature?: number }) => {
      const label = `${provider} ${model ?? "(default model)"}`;
      const before = mock.requests.length;
      const config = resolveModelConfig({ provider, ...(model ? { model } : {}), baseUrl: mock.baseUrl, key: "test" });
      try {
        const text = await requestLlm("hello", config);
        if (text !== "ok") problems.push(`${label}: the answer was ${JSON.stringify(text)}`);
      } catch (error) {
        problems.push(`${label}: ${(error as Error).message}`);
      }
      calls++;
      const sent = mock.requests.slice(before);
      if (sent.length !== 1) return void problems.push(`${label}: expected one request, got ${sent.length}`);
      const body = sent[0].body;
      const keys = Object.keys(body).sort().join();
      const wantKeys = ["messages", "model", ...(want.temperature === undefined ? [] : ["temperature"])].sort().join();
      if (body.model !== want.model || body.temperature !== want.temperature || keys !== wantKeys) {
        problems.push(`${label}: sent model=${String(body.model)} temperature=${String(body.temperature)} keys=${keys}; expected model=${want.model} temperature=${want.temperature} keys=${wantKeys}`);
      }
    };

    const anthropicDefault = resolveModelConfig({ provider: "anthropic", key: "test" }).model;
    if (anthropicDefault !== "claude-sonnet-5-5") problems.push(`anthropic (default model): the id was ${anthropicDefault}, expected claude-sonnet-5-5`);
    await check("openai", undefined, { model: "gpt-6.2-sol" });
    await check("openrouter", undefined, { model: "anthropic/claude-sonnet-5" });
    await check("ollama", undefined, { model: "qwen2.5-coder:latest", temperature: 0.1 });
    for (const id of REASONING_IDS) await check("openai", id, { model: id });
    for (const id of ["openai/gpt-6.2-sol", "openai/o3-pro"]) await check("openrouter", id, { model: id });
    await check("custom", "claude-sonnet-5-5", { model: "claude-sonnet-5-5" });
    for (const id of ["gpt-4o", "gpt-4.1", "openai/gpt-4o-mini", "gpt-oss-120b", "qwen2.5-coder:latest", "MiniMax-M3"]) await check("openai", id, { model: id, temperature: 0.1 });
  } finally {
    await mock.close();
    rmSync(home, { recursive: true, force: true });
  }
  assert.deepEqual(problems, [], "CLI request differs for:\n" + problems.join("\n"));
  ctx.diagnostic(`${calls} requestLlm calls: default models for openai, openrouter, ollama and anthropic; ${REASONING_IDS.length} reasoning ids with no temperature; 6 other ids with 0.1`);
});
