// CLI errors for a missing API key.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

type McpReply = { id?: number; result?: { isError?: boolean; content?: { text?: string }[] } };

test("CLI and MCP: a missing API key names the variable or the .env file", async (ctx) => {
  const cli = fileURLToPath(new URL("../tui/codeotter.ts", import.meta.url));
  const temp = mkdtempSync(join(tmpdir(), "codeotter-missing-key-"));
  const restore: [string, string | undefined][] = [];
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
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: temp, USERPROFILE: temp,
      CODEOTTER_HOME: home, CODEOTTER_CONNECTION_FILE: join(temp, "connection.json"), CODEOTTER_UPDATE_CHECK: "0", PB_URL: "",
    };

    const withFlags: [string, string[], string][] = [
      ["T1 anthropic with --model", ["--provider", "anthropic", "--model", "claude-sonnet-5-5"], "No API key for anthropic: set ANTHROPIC_API_KEY or pass --key"],
      ["T1 anthropic", ["--provider", "anthropic"], "No API key for anthropic: set ANTHROPIC_API_KEY or pass --key"],
      ["T2 openai", ["--provider", "openai"], "No API key for openai: set OPENAI_API_KEY or pass --key"],
      ["T2 custom endpoint, no key variable", ["--provider", "custom", "--model", "fixture", "--base-url", "https://example.invalid/v1"], "No API key for custom: pass --key"],
    ];
    for (const [label, args, want] of withFlags) {
      const run = spawnSync(process.execPath, [cli, "review", ...args], { cwd: repo, env, encoding: "utf8", timeout: 60000 });
      assert.equal(run.status, 1, `${label}: exit code (stderr: ${run.stderr})`);
      assert.ok(run.stderr.split(/\r?\n/).includes(`Review failed: ${want}`), `${label}: expected "Review failed: ${want}" in stderr, got: ${run.stderr}`);
      assert.doesNotMatch(run.stderr, /pass --provider and --model|open Settings/, `${label}: the advice to pass flags that were already passed is gone`);
    }
    ctx.diagnostic(`T1, T2: ${withFlags.length} runs of \`codeotter review\` with flags and no key exit 1 and name the variable or --key.`);

    const diff = ["diff --git a/app.js b/app.js", "--- a/app.js", "+++ b/app.js", "@@ -1 +1 @@", "-const value = 1;", "+const value = 2;", ""].join("\n");
    const mcpReview = (codeotterHome: string): string => {
      const input = [
        { jsonrpc: "2.0", id: 1, method: "initialize" },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "codeotter_review_diff", arguments: { diff, title: "Missing key" } } },
      ].map((message) => JSON.stringify(message)).join("\n") + "\n";
      const run = spawnSync(process.execPath, [cli, "mcp"], { cwd: repo, env: { ...env, CODEOTTER_HOME: codeotterHome }, encoding: "utf8", input, timeout: 60000 });
      assert.equal(run.status, 0, `MCP server exits cleanly at end of input: ${run.stderr}`);
      const replies = run.stdout.trim().split("\n").map((line): McpReply => JSON.parse(line));
      const reply = replies.find((r) => r.id === 2);
      assert.equal(reply?.result?.isError, true, `codeotter_review_diff answers with a tool error: ${run.stdout}`);
      return reply?.result?.content?.[0]?.text ?? "";
    };
    const noFlags = mcpReview(home);
    for (const part of [join(home, ".env"), "LLM_BASE_URL", "LLM_MODEL", "LLM_API_KEY"]) assert.ok(noFlags.includes(part), `T3: the message names ${part}, got: ${noFlags}`);
    assert.doesNotMatch(noFlags, /open Settings/, "T3: there is no Settings page in the CLI to open");
    ctx.diagnostic("T3: codeotter_review_diff with no key answers isError and names $CODEOTTER_HOME/.env, LLM_BASE_URL, LLM_MODEL and LLM_API_KEY.");

    const configured = join(temp, "configured");
    mkdirSync(configured);
    writeFileSync(join(configured, "config.json"), JSON.stringify({ llm: { provider: "anthropic", model: "claude-sonnet-5-5" } }));
    assert.equal(mcpReview(configured), "No model configured: open Settings / Model provider, or pass --provider and --model", "T5: saved settings keep the Settings text");
    ctx.diagnostic("T5: with a saved model and no key the message is unchanged.");

    for (const name of ["CODEOTTER_HOME", "CODEOTTER_UPDATE_CHECK", "PB_URL"]) restore.push([name, process.env[name]]);
    Object.assign(process.env, { CODEOTTER_HOME: home, CODEOTTER_UPDATE_CHECK: "0", PB_URL: "" });
    const { resolveModelConfig } = await import("../tui/codeotter.ts");
    const keyEnvs: Record<string, string> = {
      anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", gemini: "GEMINI_API_KEY", openrouter: "OPENROUTER_API_KEY",
      minimax: "MINIMAX_API_KEY", groq: "GROQ_API_KEY", deepseek: "DEEPSEEK_API_KEY",
    };
    for (const [provider, variable] of Object.entries(keyEnvs)) {
      restore.push([variable, process.env[variable]]);
      process.env[variable] = `key-from-${variable}`;
      const config = resolveModelConfig({ provider });
      assert.equal(config.keyEnv, variable, `T4: ${provider} names ${variable}`);
      assert.equal(config.apiKey, `key-from-${variable}`, `T4: ${provider} reads its key from ${variable}`);
    }
    for (const provider of ["ollama", "custom"]) assert.equal(resolveModelConfig({ provider }).keyEnv, undefined, `T4: ${provider} has no key variable`);
    ctx.diagnostic(`T4: ${Object.keys(keyEnvs).length} providers name the variable they read; ollama and custom name none.`);
  } finally {
    for (const [name, value] of restore.reverse()) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(temp, { recursive: true, force: true });
  }
});
