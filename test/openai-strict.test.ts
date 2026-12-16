// OpenAI answers HTTP 400 to sampling parameters on GPT-5 and later, o-series and gpt-chat models. This runs against a stand-in
// that rejects them the same way (test/helpers/openai-strict.ts), in two parts:
//   1. the stand-in itself: every row of its table, the same bodies accepted for older ids, a plain request accepted for all;
//   2. the CLI end to end: `codeotter review --provider openai`, with and without --model, must get 200 on every request.
// CODEOTTER_TEST_BIN points part 2 at another launcher, e.g. an installed release, to show that release fails here.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promptOf, REASONING_IDS, reviewAnswer, startStrictOpenAI, strictOpenAI } from "./helpers/openai-strict.ts";
import type { ChatBody, SeenRequest } from "./helpers/openai-strict.ts";

const messages = [{ role: "user", content: "hi" }];
// Written out here, not read from the stand-in: what OpenAI names for each parameter, with the value that triggers it.
const ROWS: { extra: ChatBody; param: string; code: string; message: string }[] = [
  { extra: { temperature: 0.2 }, param: "temperature", code: "unsupported_value", message: "Unsupported value: 'temperature' does not support 0.2 with this model. Only the default (1) value is supported." },
  { extra: { top_p: 0.5 }, param: "top_p", code: "unsupported_value", message: "Unsupported value: 'top_p' does not support 0.5 with this model. Only the default (1) value is supported." },
  { extra: { frequency_penalty: 0.5 }, param: "frequency_penalty", code: "unsupported_value", message: "Unsupported value: 'frequency_penalty' does not support 0.5 with this model. Only the default (0) value is supported." },
  { extra: { presence_penalty: 0.5 }, param: "presence_penalty", code: "unsupported_value", message: "Unsupported value: 'presence_penalty' does not support 0.5 with this model. Only the default (0) value is supported." },
  { extra: { logprobs: true }, param: "logprobs", code: "unsupported_parameter", message: "Unsupported parameter: 'logprobs' is not supported with this model." },
  { extra: { top_logprobs: 3 }, param: "top_logprobs", code: "unsupported_parameter", message: "Unsupported parameter: 'top_logprobs' is not supported with this model." },
  { extra: { logit_bias: { 50256: -100 } }, param: "logit_bias", code: "unsupported_parameter", message: "Unsupported parameter: 'logit_bias' is not supported with this model." },
  { extra: { stop: ["\n"] }, param: "stop", code: "unsupported_parameter", message: "Unsupported parameter: 'stop' is not supported with this model." },
  { extra: { max_tokens: 16000 }, param: "max_tokens", code: "unsupported_parameter", message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." },
];
type ErrorJson = { error?: { message?: string; type?: string; param?: string | null; code?: string | null } };

// One request as the log line shows it: the model, the sorted body keys and the status.
const line = (r: SeenRequest) => `${String(r.body.model)} [${Object.keys(r.body).sort().join(",")}] ${r.status}${r.error ? ` ${r.error}` : ""}`;

test("openai strict stand-in and the CLI against it", async (ctx) => {
  // Part 1: the stand-in's own table.
  const tableProblems: string[] = [];
  const ask = (model: string, extra: ChatBody = {}) => strictOpenAI({ model, messages, ...extra }, () => "ok");
  for (const id of ["gpt-6.2-sol", "openai/o3"]) {
    for (const row of ROWS) {
      const { status, json } = ask(id, row.extra);
      const e = (json as ErrorJson).error;
      if (status !== 400 || e?.type !== "invalid_request_error" || e.code !== row.code || e.param !== row.param || e.message !== row.message) {
        tableProblems.push(`stand-in: ${id} with ${JSON.stringify(row.extra)} should be 400 ${row.code} on '${row.param}', got ${status} ${JSON.stringify(json)}`);
      }
    }
  }
  for (const id of ["gpt-4o", "gpt-4.1"]) {
    for (const row of ROWS) if (ask(id, row.extra).status !== 200) tableProblems.push(`stand-in: ${id} with ${JSON.stringify(row.extra)} should be 200`);
  }
  for (const id of [...REASONING_IDS, ...REASONING_IDS.map((x) => `openai/${x}`), "gpt-4o", "gpt-4.1", "gpt-oss-120b", "claude-sonnet-5-5", "qwen2.5-coder:latest"]) {
    const { status, json } = ask(id);
    if (status !== 200) tableProblems.push(`stand-in: ${id} with only model and messages should be 200, got ${status} ${JSON.stringify(json)}`);
  }
  // The defaults are accepted (as is null, which OpenAI reads as not sent); the first matching row names the error.
  const defaults = ask("gpt-6.2-sol", { temperature: 1, top_p: 1, frequency_penalty: 0, presence_penalty: 0, max_completion_tokens: 16000, stop: null });
  if (defaults.status !== 200) tableProblems.push(`stand-in: gpt-6.2-sol with every default value should be 200, got ${JSON.stringify(defaults.json)}`);
  const both = (ask("gpt-6.2-sol", { max_tokens: 16000, temperature: 0.2 }).json as ErrorJson).error;
  if (both?.param !== "temperature") tableProblems.push(`stand-in: temperature and max_tokens together should name 'temperature' first, got ${JSON.stringify(both)}`);
  assert.deepEqual(tableProblems, [], "stand-in table is wrong:\n" + tableProblems.join("\n"));
  ctx.diagnostic(`stand-in: ${ROWS.length} rows x 2 reasoning ids rejected, the same bodies accepted for gpt-4o and gpt-4.1, ${REASONING_IDS.length} reasoning ids accept a plain request`);

  // Part 2: the CLI. Throwaway home and repository; provider key variables are not passed on.
  const problems: string[] = [];
  const bin = process.env.CODEOTTER_TEST_BIN || resolve("bin/codeotter.mjs");
  const temp = mkdtempSync(join(tmpdir(), "codeotter-strict-"));
  try {
    const home = join(temp, "home");
    const repo = join(temp, "repo");
    mkdirSync(home);
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("init", "-b", "main");
    git("config", "core.autocrlf", "false");
    git("config", "user.email", "test@example.test");
    git("config", "user.name", "Test");
    git("config", "commit.gpgsign", "false");
    writeFileSync(join(repo, "app.js"), "const value = 1;\n");
    git("add", ".");
    git("commit", "-m", "initial");
    writeFileSync(join(repo, "app.js"), "const value = 2;\n");
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: temp, USERPROFILE: temp, CODEOTTER_HOME: home, CODEOTTER_UPDATE_CHECK: "0", PB_URL: "" };

    const run = (baseUrl: string, model?: string) => new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
      const args = [bin, "review", "--json", "--provider", "openai", ...(model ? ["--model", model] : []), "--base-url", baseUrl, "--key", "test"];
      execFile(process.execPath, args, { cwd: repo, env, encoding: "utf8", timeout: 120000 }, (error, stdout, stderr) => done({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout, stderr }));
    });

    for (const [name, model] of [["A (--model gpt-6.2-sol)", "gpt-6.2-sol"], ["B (no --model)", undefined]] as const) {
      // One finding, so the self-check pass runs after the review pass: both go through the same body builder.
      const mock = await startStrictOpenAI(reviewAnswer("app.js"));
      let result: Awaited<ReturnType<typeof run>>;
      try {
        result = await run(mock.baseUrl, model);
      } finally {
        await mock.close();
      }
      ctx.diagnostic(`case ${name}: exit ${result.code}, ${mock.requests.length} request(s): ${mock.requests.map(line).join("; ") || "none"}`);
      const mine: string[] = [];
      if (!mock.requests.length) mine.push("no request reached the stand-in");
      for (const r of mock.requests) {
        if (r.status !== 200) mine.push(`stand-in answered ${r.status}: ${r.error}`);
        const keys = Object.keys(r.body).sort().join();
        const want = promptOf(r.body).includes("checking another reviewer") ? "messages,model,stream,stream_options" : "messages,model,stream,stream_options,tools";
        if (keys !== want) mine.push(`body keys were ${keys}, expected ${want} (${line(r)})`);
        if (model && r.body.model !== model) mine.push(`request model was ${String(r.body.model)}, expected ${model}`);
      }
      if (!model && mock.requests[0] && mock.requests[0].body.model !== "gpt-6.2-sol") mine.push(`default model was ${String(mock.requests[0].body.model)}, expected gpt-6.2-sol`);
      if (result.code !== 0) mine.push(`exit code ${result.code}: ${result.stderr.trim().slice(-400)}`);
      else {
        let scores: unknown;
        try { scores = (JSON.parse(result.stdout) as { scores?: unknown }).scores; } catch { /* reported below */ }
        if (!scores) mine.push(`stdout is not JSON with scores: ${result.stdout.slice(0, 200)}`);
      }
      for (const p of mine) problems.push(`case ${name}: ${p}`);
    }
    assert.deepEqual(problems, [], "CLI request differs:\n" + problems.join("\n"));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
