#!/usr/bin/env node
// 🦦 CodeOtter CLI — Autonomous Dual-Engine AI Code Review, Scoring Gauges & Pre-Merge Gate Enforcement.
// Reviews run through core/server.ts (same engines and rules as the web app). Blessed is lazy-loaded only for the TUI.

import { execFileSync } from "node:child_process";
import { readFileSync, existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import { refusesTemperature } from "../core/sampling.ts";
import { text, isSeverity } from "./review-output.ts";
import { clearConnection, clientCommands, connectionFile, maskToken, probeConnection, readConnection, remoteTarget, saveConnection } from "./mcp-connection.ts";
import { isTestFile } from "../core/test-files.ts";

export type DiffFile = { path: string; additions: number; deletions: number };
export type DiffOptions = { staged?: boolean; base?: string | null; files?: readonly string[] | null };
export type ModelFlags = { provider?: string | null; model?: string | null; baseUrl?: string | null; key?: string | null };
// keyEnv: the variable this provider's key is read from, so core can name it when the key is missing. None for ollama and custom.
export type ModelConfig = { provider: string; baseUrl: string; apiKey: string; model: string; keyEnv?: string };
export type ReviewOptions = ModelFlags & { files?: DiffFile[]; title?: string; body?: string; guide?: string | null; signal?: AbortSignal | null };
export type OutsideCaller = { file: string; line: string; symbol: string; code: string };
export type OutsideImpact = { outsideCallers: number; uniqueFiles: number; callers: OutsideCaller[] };
export type ReviewGateResult = { id: string; label: string; pass: boolean; explanation: string };
export type ReviewFindingResult = { file: string; line: number | null; severity: string; title: string; detail: string; suggestion: string };
// runReview's result: core/server.ts reviewDiff() plus the local outside-caller scan.
export type LocalReview = {
  title: string;
  summary: string;
  files: DiffFile[];
  scores: Record<string, number>;
  blast: { score: number | undefined; lines: number; outsideCallers: number; outsideFiles: number };
  outsideImpact: OutsideImpact;
  gates: ReviewGateResult[];
  findings: ReviewFindingResult[];
  walkthrough: { file: string; change: string }[];
};
type ErrorLike = { message?: string; cause?: { code?: unknown }; stderr?: unknown };

// An explicit installation must not inherit another checkout's .env credentials.
const envFiles = process.env.CODEOTTER_HOME
  ? [join(process.env.CODEOTTER_HOME, ".env")]
  : [join(process.cwd(), ".env"), join(import.meta.dirname, "..", ".env")];
for (const envFile of envFiles) {
  if (existsSync(envFile) && typeof process.loadEnvFile === "function") {
    try { process.loadEnvFile(envFile); } catch {}
  }
}

const VERSION: string = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")).version;

// --- ANSI Colors & Formatting Helpers ---
// Node's own rule: FORCE_COLOR=1, 2, 3, true or an empty value turns colour on even when the
// output is not a terminal (CI logs) and even when NO_COLOR is set; any other value turns it off.
// Without FORCE_COLOR, colour needs a terminal and no NO_COLOR.
function colorEnabled(): boolean {
  const forced = process.env.FORCE_COLOR;
  if (forced !== undefined) return ["1", "2", "3", "true", ""].includes(forced);
  return Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
}
const isTTY = colorEnabled();
const c = {
  reset: isTTY ? "\x1b[0m" : "",
  bold: isTTY ? "\x1b[1m" : "",
  dim: isTTY ? "\x1b[2m" : "",
  underline: isTTY ? "\x1b[4m" : "",
  red: isTTY ? "\x1b[31m" : "",
  green: isTTY ? "\x1b[32m" : "",
  yellow: isTTY ? "\x1b[33m" : "",
  blue: isTTY ? "\x1b[34m" : "",
  magenta: isTTY ? "\x1b[35m" : "",
  cyan: isTTY ? "\x1b[36m" : "",
  white: isTTY ? "\x1b[37m" : "",
  bgRed: isTTY ? "\x1b[41m" : "",
  bgGreen: isTTY ? "\x1b[42m" : "",
  bgYellow: isTTY ? "\x1b[43m" : "",
  bgBlue: isTTY ? "\x1b[44m" : "",
  gray: isTTY ? "\x1b[90m" : "",
};

function scoreColor(score: unknown, isRisk = false) {
  const s = Number(score) || 0;
  if (isRisk) {
    if (s <= 30) return c.green;
    if (s <= 60) return c.yellow;
    return c.red;
  }
  if (s >= 75) return c.green;
  if (s >= 50) return c.yellow;
  return c.red;
}

function renderGauge(score: unknown, max = 100, width = 16, isRisk = false) {
  const s = Math.max(0, Math.min(max, Number(score) || 0));
  const filled = Math.round((s / max) * width);
  const empty = width - filled;
  const bar = "█".repeat(filled) + "░".repeat(empty);
  const color = scoreColor(s, isRisk);
  return `${color}${bar}${c.reset} ${c.bold}${String(s).padStart(3)}/100${c.reset}`;
}

const S1_SCORES = {
  quality: ["Broken or wrong", "Works but sloppy", "Acceptable", "Clean and idiomatic", "Exemplary"],
  correctness_risk: ["No realistic way to break anything", "Low risk", "Moderate risk of regressions", "High risk of regressions", "Very likely to break production"],
  test_coverage: ["No tests for the change", "Minimal tests", "Partial coverage", "Good coverage", "Thorough coverage"],
  readability: ["Hard to follow", "Below average", "Readable", "Clear", "Very clear"],
  pr_hygiene: ["Unclear title and description, mixed concerns", "Weak description or scope", "Adequate", "Well described and focused", "Exemplary title, description and scope"],
  blast_radius: ["Isolated change with no downstream effect", "Small local impact", "Moderate impact on nearby modules", "Wide impact across several areas", "System-wide or critical-path impact"],
};


const HOTSPOTS: [string, RegExp][] = [
  ["auth", /auth|login|session|jwt|oauth|permission|credential|password/i],
  ["crypto", /crypto|cipher|secret|token|signing|hash/i],
  ["payment", /billing|stripe|payment|invoice|checkout|price/i],
  ["migration", /migration|schema|db\/migrate|alembic|prisma\/schema/i],
  ["security", /sanitize|csrf|cors|policy|rate[-_]?limit|firewall/i],
  ["infra", /docker|k8s|kubernetes|terraform|helm|workflow|\.github\//i],
  ["lockfile", /package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|Gemfile\.lock/i],
];

// --- Git & Diff Utilities ---
function isGitRepo() {
  try {
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function getRepoRoot() {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    return process.cwd();
  }
}

function getLocalGuidelines(repoRoot = getRepoRoot()) {
  const guides: string[] = [];
  for (const filename of ["AGENTS.md", "CLAUDE.md"]) {
    const fullPath = join(repoRoot, filename);
    if (existsSync(fullPath)) {
      try {
        const content = readFileSync(fullPath, "utf8").trim();
        if (content) guides.push(`--- ${filename} ---\n${content}`);
      } catch {}
    }
  }
  return guides.length ? guides.join("\n\n") : null;
}

// `paths` limits the diff to those files (`git diff ... -- <paths>`); `options.files` is accepted as well.
function getGitDiff(options: DiffOptions = {}, paths: readonly string[] | null | undefined = options.files): string {
  const args = ["diff", "--no-color", "--no-ext-diff", "--no-textconv"];
  if (options.staged) {
    args.push("--cached");
  } else if (options.base) {
    const base = execFileSync("git", ["rev-parse", "--verify", "--end-of-options", `${options.base}^{commit}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    args.push(`${base}...HEAD`);
  }
  const files = Array.isArray(paths) ? paths.filter((p) => typeof p === "string" && p.trim()) : [];
  if (files.length) {
    args.push("--", ...files);
  }
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 10 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

// git quotes a path in `diff --git` when it holds a non-ASCII byte, `"`, `\` or a control character,
// and writes the bytes as `\` plus three octal digits (`core.quotePath`, on by default).
function gitPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const body = raw.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < body.length; i++) {
    const char = body[i];
    if (char !== "\\") {
      bytes.push(...Buffer.from(char, "utf8"));
      continue;
    }
    const escape = body[i + 1];
    if (escape !== undefined && /[0-7]/.test(escape)) {
      bytes.push(parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else if (escape === "n") {
      bytes.push(0x0a);
      i++;
    } else if (escape === "t") {
      bytes.push(0x09);
      i++;
    } else if (escape !== undefined) {
      bytes.push(...Buffer.from(escape, "utf8"));
      i++;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function takeGitPath(header: string): [string, string] | null {
  if (header.startsWith('"')) {
    let end = 1;
    while (end < header.length && header[end] !== '"') end += header[end] === "\\" ? 2 : 1;
    if (end >= header.length) return null;
    return [header.slice(0, end + 1), header.slice(end + 1).trimStart()];
  }
  const space = header.indexOf(" ");
  return space < 0 ? [header, ""] : [header.slice(0, space), header.slice(space + 1).trimStart()];
}

function parseDiff(diffText: string): DiffFile[] {
  const files: DiffFile[] = [];
  let currentFile: DiffFile | null = null;
  let inHunk = false;
  const lines = diffText.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      const split = takeGitPath(line.slice("diff --git ".length));
      const target = split && takeGitPath(split[1]);
      if (target) {
        currentFile = { path: gitPath(target[0]).replace(/^b\//, ""), additions: 0, deletions: 0 };
        files.push(currentFile);
      }
    } else if (currentFile) {
      if (line.startsWith("@@")) {
        inHunk = true;
        continue;
      }
      if (!inHunk && (line.startsWith("+++ ") || line.startsWith("--- "))) {
        continue;
      }
      if (line.startsWith("+")) {
        currentFile.additions++;
      } else if (line.startsWith("-")) {
        currentFile.deletions++;
      }
    }
  }
  return files;
}

function computeBlastRadius(files: DiffFile[], outsideCallers = 0, outsideFiles = 0) {
  const lines = files.reduce((n, f) => n + f.additions + f.deletions, 0);
  const dirs = new Set(files.map((f) => f.path.split("/").slice(0, 3).join("/")));
  const hot = HOTSPOTS.filter(([, re]) => files.some((f) => re.test(f.path))).map(([n]) => n);
  const tests = files.filter((f) => isTestFile(f.path)).length;
  return {
    files: files.length,
    lines,
    dirs: dirs.size,
    hotspots: hot,
    testFiles: tests,
    outsideCallers,
    outsideFiles,
  };
}

// Smart Context: Extract exported symbols and trace callers outside diff
function extractSymbolsFromDiff(diffText: string): string[] {
  const symbols = new Set<string>();
  const exportPattern = /(?:export\s+(?:async\s+)?function\s+([a-zA-Z0-9_$]+)|export\s+(?:const|let|var)\s+([a-zA-Z0-9_$]+)|export\s+class\s+([a-zA-Z0-9_$]+)|export\s+type\s+([a-zA-Z0-9_$]+)|export\s+interface\s+([a-zA-Z0-9_$]+)|def\s+([a-zA-Z0-9_]+)|class\s+([a-zA-Z0-9_]+)|func\s+(?:\([^\)]+\)\s+)?([a-zA-Z0-9_]+))/g;
  let m: RegExpExecArray | null;
  while ((m = exportPattern.exec(diffText)) !== null) {
    const name = m[1] || m[2] || m[3] || m[4] || m[5] || m[6] || m[7] || m[8];
    if (name && name.length > 2 && !["default", "export", "async", "const", "class"].includes(name)) {
      symbols.add(name);
    }
  }
  return Array.from(symbols).slice(0, 15);
}

function findOutsideImpact(symbols: string[], modifiedFiles: DiffFile[], repoRoot = getRepoRoot()): OutsideImpact {
  if (!symbols.length || !isGitRepo()) return { outsideCallers: 0, uniqueFiles: 0, callers: [] };
  const callers: OutsideCaller[] = [];
  const modifiedSet = new Set(modifiedFiles.map((f) => f.path.replace(/\\/g, "/")));

  for (const sym of symbols) {
    try {
      const grepOut = execFileSync("git", ["grep", "-n", "-w", sym], { cwd: repoRoot, encoding: "utf8", maxBuffer: 1024 * 1024 });
      for (const line of grepOut.split("\n")) {
        if (!line.trim()) continue;
        const [file, lineNum, ...codeParts] = line.split(":");
        const normFile = (file || "").replace(/\\/g, "/");
        if (normFile && !modifiedSet.has(normFile) && !isTestFile(normFile)) {
          callers.push({ file: normFile, line: lineNum, symbol: sym, code: codeParts.join(":").trim() });
          if (callers.length >= 20) break;
        }
      }
    } catch {}
    if (callers.length >= 20) break;
  }

  const uniqueFiles = new Set(callers.map((c) => c.file)).size;
  return { outsideCallers: callers.length, uniqueFiles, callers };
}

// --- LLM Model & Provider Dispatcher ---
function resolveProvider(flags: ModelFlags = {}): string {
  if (flags.provider) return flags.provider;
  if (flags.model?.includes("claude") || process.env.ANTHROPIC_API_KEY) return "anthropic";
  if (flags.model?.includes("gpt") || process.env.OPENAI_API_KEY) return "openai";
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) return "gemini";
  if (process.env.MINIMAX_API_KEY) return "minimax";
  if (process.env.OPENROUTER_API_KEY) return "openrouter";
  if (process.env.GROQ_API_KEY) return "groq";
  if (process.env.DEEPSEEK_API_KEY) return "deepseek";
  return "ollama";
}

// Accepted --provider names. `custom` is the "Custom OpenAI-compatible" provider:
// it goes through resolveModelConfig's `default:` branch together with --base-url.
const KNOWN_PROVIDERS = [
  "anthropic",
  "openai",
  "gemini",
  "minimax",
  "openrouter",
  "groq",
  "deepseek",
  "ollama",
  "custom",
];

// OLLAMA_HOST in Ollama's own format: host[:port] with or without a scheme, no /v1 (Ollama's default port is 11434; a scheme with no port is 80/443).
// The CLI talks to Ollama's OpenAI-compatible route, so this returns the base URL ending in /v1. 0.0.0.0 is a bind address: reach it as 127.0.0.1.
// A value that is not a URL comes back as given, and fetch names it in its own error.
function ollamaBaseUrl(value: string | undefined): string {
  const raw = (value || "").trim();
  if (!raw) return "http://localhost:11434/v1";
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
  try {
    const url = new URL(scheme ? raw : `http://${raw}`);
    // URL drops a default port ("host:80" reads as no port), so ask the text whether one was given.
    if (!scheme && !/:\d+$/.test(raw.split(/[/?#]/)[0])) url.port = "11434";
    if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";
    const path = url.pathname.replace(/\/+$/, "");
    url.pathname = path.endsWith("/v1") ? path : `${path}/v1`;
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return raw;
  }
}

function resolveModelConfig(flags: ModelFlags = {}): ModelConfig {
  const provider = resolveProvider(flags);
  let baseUrl = flags.baseUrl || "";
  let apiKey = flags.key || "";
  let model = flags.model || "";
  let keyEnv: string | undefined;

  switch (provider) {
    case "anthropic":
      baseUrl = baseUrl || "https://api.anthropic.com";
      keyEnv = "ANTHROPIC_API_KEY";
      apiKey = apiKey || process.env.ANTHROPIC_API_KEY || "";
      model = model || "claude-sonnet-5-5";
      break;
    case "openai":
      baseUrl = baseUrl || "https://api.openai.com/v1";
      keyEnv = "OPENAI_API_KEY";
      apiKey = apiKey || process.env.OPENAI_API_KEY || "";
      model = model || "gpt-6.2-sol";
      break;
    case "gemini":
      baseUrl = baseUrl || "https://generativelanguage.googleapis.com/v1beta/openai";
      keyEnv = "GEMINI_API_KEY";
      apiKey = apiKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "";
      model = model || "gemini-2.5-flash";
      break;
    case "openrouter":
      baseUrl = baseUrl || "https://openrouter.ai/api/v1";
      keyEnv = "OPENROUTER_API_KEY";
      apiKey = apiKey || process.env.OPENROUTER_API_KEY || "";
      model = model || "anthropic/claude-sonnet-5";
      break;
    case "minimax":
      baseUrl = baseUrl || "https://api.minimax.io/v1";
      keyEnv = "MINIMAX_API_KEY";
      apiKey = apiKey || process.env.MINIMAX_API_KEY || "";
      model = model || "MiniMax-M2.5";
      break;
    case "groq":
      baseUrl = baseUrl || "https://api.groq.com/openai/v1";
      keyEnv = "GROQ_API_KEY";
      apiKey = apiKey || process.env.GROQ_API_KEY || "";
      model = model || "openai/gpt-oss-120b";
      break;
    case "deepseek":
      baseUrl = baseUrl || "https://api.deepseek.com/v1";
      keyEnv = "DEEPSEEK_API_KEY";
      apiKey = apiKey || process.env.DEEPSEEK_API_KEY || "";
      model = model || "deepseek-flash";
      break;
    case "ollama":
      baseUrl = baseUrl || ollamaBaseUrl(process.env.OLLAMA_HOST);
      apiKey = apiKey || "ollama";
      model = model || "qwen2.5-coder:latest";
      break;
    default:
      baseUrl = baseUrl || "http://localhost:11434/v1";
      apiKey = apiKey || "";
      model = model || "default";
      break;
  }

  return { provider, baseUrl, apiKey, model, ...(keyEnv ? { keyEnv } : {}) };
}

async function requestLlm(prompt: string, config: ModelConfig, signal?: AbortSignal | null): Promise<string> {
  const { provider, baseUrl, apiKey, model } = config;

  try {
    if (provider === "anthropic") {
      const url = `${baseUrl.replace(/\/+$/, "")}/v1/messages`;
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model,
          max_tokens: 16000,
          messages: [{ role: "user", content: prompt }],
        }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(180000)]) : AbortSignal.timeout(180000),
      });
      if (!res.ok) throw new Error(`Anthropic error (${res.status}): ${(await res.text()).slice(0, 300)}`);
      const data = await res.json() as { content?: { type?: string; text?: string }[] };
      return data.content?.filter((b) => b.type === "text").map((b) => b.text).join("") || "";
    }

    // OpenAI-compatible Chat Completions
    const url = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (apiKey && apiKey !== "ollama") headers.authorization = `Bearer ${apiKey}`;

    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        // GPT-5 and later, o-series and Claude 5 ids answer HTTP 400 to a temperature, so they get none.
        ...(refusesTemperature(model) ? {} : { temperature: 0.1 }),
      }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(180000)]) : AbortSignal.timeout(180000),
    });

    if (!res.ok) throw new Error(`${provider} error (${res.status}): ${(await res.text()).slice(0, 300)}`);
    const data = await res.json() as { choices?: { message?: { content?: string } }[] };
    return data.choices?.[0]?.message?.content || "";
  } catch (err) {
    const e = err as ErrorLike;
    if (e.cause?.code === "ECONNREFUSED" || e.message?.includes("fetch failed")) {
      throw new Error(
        `Cannot connect to model provider '${provider}' at ${baseUrl}.\n` +
        `  • Provide an API key via environment variable (e.g. OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY)\n` +
        `  • Or specify flags: --provider <name> --model <model> --key <api_key>\n` +
        `  • Or start a local Ollama instance on http://localhost:11434`
      );
    }
    throw err;
  }
}

// --- Review Engine: the server's engines, so System One owns scores and gates when it is configured ---
const SEVERITY: Record<string, string | undefined> = { high: "critical", medium: "warning", low: "suggestion", nit: "note" };
async function runReview(diff: string, options: ReviewOptions = {}): Promise<LocalReview> {
  const { files = parseDiff(diff), title = "Local Workspace Review", body = "", guide = getLocalGuidelines() } = options;
  // Explicit flags pick the language model; otherwise the installation's configured engines are used.
  const explicit = options.provider || options.model || options.baseUrl || options.key;
  const { reviewDiff } = await import("../core/server.ts");
  const r = await reviewDiff({ title, body, diff, files, guide, llm: explicit ? resolveModelConfig(options) : null, signal: options.signal || null });
  const symbols = extractSymbolsFromDiff(diff);
  const outsideImpact = findOutsideImpact(symbols, files);
  return {
    ...r,
    blast: { ...r.blast, outsideCallers: outsideImpact.outsideCallers, outsideFiles: outsideImpact.uniqueFiles },
    outsideImpact,
    gates: r.gates.map((g) => { const gate: { explanation?: string; yes?: unknown } = g; return { id: g.id, label: g.label, pass: !!g.pass, explanation: gate.explanation || (typeof gate.yes === "number" ? `${Math.round(gate.yes * 100)}% yes` : "") }; }),
    findings: r.findings.map((f: { file?: unknown; line?: unknown; severity?: string; title?: unknown; detail?: unknown; suggestion?: unknown }) => ({
      file: text(f.file), line: typeof f.line === "number" && Number.isInteger(f.line) && f.line > 0 ? f.line : null,
      severity: (f.severity && SEVERITY[f.severity]) || (isSeverity(f.severity) ? f.severity : "note"),
      title: text(f.title), detail: text(f.detail), suggestion: text(f.suggestion),
    })),
  };
}

// --- Terminal UI Formatter ---
function renderScorecard(result: LocalReview) {
  const { scores, blast, gates, summary, walkthrough, findings } = result;

  console.log(`\n${c.bold}${c.cyan}🦦 CodeOtter Review${c.reset}\n`);

  // Scores Table
  console.log(`${c.bold}┌─ Quality & Risk Scores ─────────────────────────────┐${c.reset}`);
  console.log(`│ Quality Score:       ${renderGauge(scores.quality)} │`);
  console.log(`│ Blast Radius:        ${renderGauge(blast.score, 100, 16, true)} │`);
  console.log(`│ Correctness Risk:    ${renderGauge(scores.correctness_risk, 100, 16, true)} │`);
  console.log(`│ Test Coverage:       ${renderGauge(scores.test_coverage)} │`);
  console.log(`│ Readability:         ${renderGauge(scores.readability)} │`);
  console.log(`│ PR Hygiene:          ${renderGauge(scores.pr_hygiene)} │`);
  console.log(`${c.bold}└─────────────────────────────────────────────────────┘${c.reset}\n`);

  // Pre-Merge Gates
  if (gates && gates.length) {
    console.log(`${c.bold}🛡️  Pre-Merge Safety Gates:${c.reset}`);
    for (const g of gates) {
      const icon = g.pass ? `${c.green}✅ PASSED${c.reset}` : `${c.red}❌ FAILED${c.reset}`;
      console.log(`  ${icon}  ${c.bold}${g.label.padEnd(22)}${c.reset} ${c.dim}${g.explanation || ""}${c.reset}`);
    }
    console.log();
  }

  // Summary
  if (summary) {
    console.log(`${c.bold}📝 Summary:${c.reset}`);
    console.log(`  ${summary}\n`);
  }

  // Walkthrough
  if (walkthrough && walkthrough.length) {
    console.log(`${c.bold}📂 File Walkthrough (${walkthrough.length} files):${c.reset}`);
    for (const w of walkthrough) {
      console.log(`  • ${c.cyan}${w.file}${c.reset}: ${c.dim}${w.change}${c.reset}`);
    }
    console.log();
  }

  // Findings
  if (findings && findings.length) {
    console.log(`${c.bold}🔍 Review Findings (${findings.length}):${c.reset}\n`);
    for (const f of findings) {
      const sevColors: Record<string, string> = {
        critical: `${c.bgRed}${c.white}${c.bold} CRITICAL ${c.reset}`,
        warning: `${c.bgYellow}${c.white}${c.bold} WARNING ${c.reset}`,
        suggestion: `${c.bgBlue}${c.white}${c.bold} SUGGESTION ${c.reset}`,
        note: `${c.gray}${c.bold} NOTE ${c.reset}`,
      };
      const badge = sevColors[f.severity] || sevColors.note;
      const loc = f.file ? `${c.underline}${f.file}${f.line ? `:${f.line}` : ""}${c.reset}` : "";

      console.log(`  ${badge} ${c.bold}${f.title}${c.reset} ${c.dim}(${loc})${c.reset}`);
      if (f.detail) console.log(`  ${c.dim}${f.detail}${c.reset}`);
      if (f.suggestion) {
        console.log(`\n  ${c.green}+ Suggested fix:${c.reset}`);
        console.log(f.suggestion.split("\n").map((l) => `    ${c.green}${l}${c.reset}`).join("\n"));
      }
      console.log();
    }
  } else {
    console.log(`${c.green}✨ No defects or risks found in this diff! Clean changes.${c.reset}\n`);
  }
}

// --- GitHub/Forge PR Comment Formatter ---
function formatMarkdownComment(result: LocalReview, _prUrl = "") {
  const { scores, blast, gates, summary, findings } = result;
  const lines = [
    `<!-- codeotter:scores -->`,
    `### 🦦 CodeOtter — AI Review & Scorecard`,
    "",
    `| Metric | Score | Assessment |`,
    `| :--- | :---: | :--- |`,
    `| **Quality** | **${scores.quality}** / 100 | ${S1_SCORES.quality[Math.min(4, Math.round(scores.quality / 25))]} |`,
    `| **Blast Radius** | **${blast.score}** / 100 | ${S1_SCORES.blast_radius[Math.min(4, Math.round(Number(blast.score) / 25))]} |`,
    `| **Correctness Risk** | **${scores.correctness_risk}** / 100 | ${S1_SCORES.correctness_risk[Math.min(4, Math.round(scores.correctness_risk / 25))]} |`,
    `| **Test Coverage** | **${scores.test_coverage}** / 100 | ${S1_SCORES.test_coverage[Math.min(4, Math.round(scores.test_coverage / 25))]} |`,
    `| **Readability** | **${scores.readability}** / 100 | ${S1_SCORES.readability[Math.min(4, Math.round(scores.readability / 25))]} |`,
    `| **PR Hygiene** | **${scores.pr_hygiene}** / 100 | ${S1_SCORES.pr_hygiene[Math.min(4, Math.round(scores.pr_hygiene / 25))]} |`,
    "",
  ];

  if (gates && gates.length) {
    lines.push("#### 🛡️ Pre-Merge Gate Status", "| Gate | Status | Details |", "| :--- | :---: | :--- |");
    for (const g of gates) {
      lines.push(`| **${g.label}** | ${g.pass ? "✅ Passed" : "❌ Failed"} | ${g.explanation || ""} |`);
    }
    lines.push("");
  }

  if (summary) {
    lines.push("#### 📝 Summary", summary, "");
  }

  if (findings && findings.length) {
    lines.push(`#### 🔍 Key Findings (${findings.length})`);
    for (const f of findings) {
      lines.push(`- **[${(f.severity || "note").toUpperCase()}]** \`${f.file}${f.line ? `:${f.line}` : ""}\`: **${f.title}**`);
      if (f.detail) lines.push(`  ${f.detail}`);
      if (f.suggestion) {
        const indentedSuggestion = f.suggestion
          .split(/\r?\n/)
          .map((line) => `  ${line}`)
          .join("\n");
        lines.push("  ```suggestion", indentedSuggestion, "  ```");
      }
    }
    lines.push("");
  }

  lines.push("---", "*Generated autonomously by [CodeOtter](https://github.com/dharmeshgurnani/CodeOtter)*");
  return lines.join("\n");
}

// --- `pr --post-comment`: one scores comment per PR, updated in place ---
const SCORES_MARKER = "<!-- codeotter:scores -->";

// What `pr --post-comment` posts: the scorecard, then the attribution line every
// CodeOtter PR comment ends with (CODEOTTER_HIDE_ATTRIBUTION=1 leaves it out).
// core/config.ts loads lazily, like the rest of core, so other commands never read it.
async function prCommentBody(result: LocalReview, prUrl = ""): Promise<string> {
  const { attribution } = await import("../core/config.ts");
  return formatMarkdownComment(result, prUrl) + attribution();
}

// Runs gh with argv and optional stdin; a comment body always goes on stdin, never in argv.
export type GhRunner = (args: string[], input?: string) => string;
const ghRun: GhRunner = (args, input) =>
  execFileSync("gh", args, { encoding: "utf8", input, maxBuffer: 50 * 1024 * 1024, stdio: ["pipe", "pipe", "inherit"] });

// Host and owner/repo of a PR URL, checked before they reach gh argv; null when the URL is not a PR URL.
function prLocation(prUrl: string): { host: string; repo: string } | null {
  let url: URL;
  try {
    url = new URL(prUrl);
  } catch {
    return null;
  }
  const parts = /^\/([\w][\w.-]*)\/([\w][\w.-]*)\/pull\/\d+\/?$/.exec(url.pathname);
  if (url.protocol !== "https:" || !parts || !/^[a-z0-9][a-z0-9.-]*$/i.test(url.hostname)) return null;
  return { host: url.hostname.toLowerCase(), repo: `${parts[1]}/${parts[2]}` };
}

type IssueComment = { id: number; login: string; body: string };
function issueCommentOf(json: string): IssueComment | null {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const { id, login, body } = value as Record<string, unknown>;
  return typeof id === "number" && typeof login === "string" && typeof body === "string" ? { id, login, body } : null;
}

// Updates the scores comment this token posted earlier, else creates one. Only a comment
// that starts with the marker and was written by the same login is edited: a marker in
// another account's comment (a person, or the CodeOtter server's app) is never touched.
// When the token's login cannot be read, it creates a comment and edits nothing.
function upsertScoresComment(pr: { number: number; url: string }, body: string, gh: GhRunner = ghRun): { action: "created" | "updated"; id: number; url: string } {
  const where = prLocation(pr.url);
  const hostArgs = where && where.host !== "github.com" ? ["--hostname", where.host] : [];
  const repo = where ? where.repo : "{owner}/{repo}";
  let viewer = "";
  try {
    viewer = gh(["api", ...hostArgs, "graphql", "-f", "query=query{viewer{login}}", "--jq", ".data.viewer.login"]).trim();
  } catch {
    viewer = "";
  }
  let target: IssueComment | null = null;
  if (viewer) {
    const listed = gh(["api", ...hostArgs, "--paginate", `repos/${repo}/issues/${pr.number}/comments?per_page=100`, "--jq", ".[] | {id, login: .user.login, body} | @json"]);
    for (const line of listed.split("\n")) {
      const comment = line.trim() ? issueCommentOf(line) : null;
      if (!comment || !comment.body.trimStart().startsWith(SCORES_MARKER)) continue;
      // REST names an app's account "<slug>[bot]" where GraphQL may leave the suffix off; app names cannot copy another account's login.
      if (comment.login === viewer || comment.login === `${viewer}[bot]`) {
        target = comment;
        break;
      }
    }
  } else {
    console.error("Could not read the token's GitHub login, so a new scores comment is posted and no comment is edited.");
  }
  const saved = target
    ? gh(["api", ...hostArgs, "--method", "PATCH", `repos/${repo}/issues/comments/${target.id}`, "--input", "-"], JSON.stringify({ body }))
    : gh(["api", ...hostArgs, "--method", "POST", `repos/${repo}/issues/${pr.number}/comments`, "--input", "-"], JSON.stringify({ body }));
  let reply: unknown = null;
  try {
    reply = JSON.parse(saved);
  } catch {
    reply = null;
  }
  const fields = reply && typeof reply === "object" ? (reply as Record<string, unknown>) : {};
  const id = typeof fields.id === "number" ? fields.id : target ? target.id : 0;
  return { action: target ? "updated" : "created", id, url: typeof fields.html_url === "string" ? fields.html_url : pr.url };
}

// The --fail-on-gate / --min-score check shared by `ci`, `review --fail-on-gate` and `pr --fail-on-gate`.
// Gates come only from a System One model; without one, this is the Quality check.
function gateFailures(result: LocalReview, minScore: number): string[] {
  const failures: string[] = [];
  if (result.scores.quality < minScore) failures.push(`Quality score (${result.scores.quality}) is below minimum threshold (${minScore})`);
  for (const g of result.gates) if (!g.pass) failures.push(`Gate failed: ${g.label} (${g.explanation})`);
  return failures;
}

// --- MCP (Model Context Protocol) Server Mode ---
function startMcpServer(options: { url?: string | null; org?: string | null; local?: boolean } = {}) {
  // The client closed the pipe (EPIPE): nothing left to answer, leave quietly.
  process.stdout.on("error", () => process.exit(0));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });

  // --local serves this checkout even when a connection is saved (codeotter connect).
  const remote = options.local ? null : remoteTarget(options);
  const remoteEndpoint = remote?.endpoint || "";
  const remoteToken = remote?.token || "";

  function send(response: unknown) {
    process.stdout.write(JSON.stringify(response) + "\n");
  }

  let localHandlerPromise: Promise<typeof import("../core/mcp.ts")> | null = null;
  const loadMcp = () => (localHandlerPromise ||= import("../core/mcp.ts"));

  const localOps = {
    reviewDiff: ({ diff, title, body, guide }: { diff: string; title?: string; body?: string; guide?: string | null }) =>
      runReview(diff, { title, body, guide: guide ?? getLocalGuidelines() }),
    reviewLocal: async ({ staged, base, files, title, body }: { staged?: boolean; base?: string; files?: string[]; title?: string; body?: string }) => {
      if (!isGitRepo()) throw new Error("Not a git repository.");
      const diff = getGitDiff({ staged, base }, files);
      if (!diff.trim()) throw new Error("No changes detected in local git diff.");
      const { title: scopeLabel } = reviewScope({ staged, base }, "working tree");
      return runReview(diff, { title: title || `Workspace Changes (${scopeLabel})`, body: body || "" });
    },
    blastRadius: async ({ staged, base, files }: { staged?: boolean; base?: string; files?: string[] }) => {
      if (!isGitRepo()) throw new Error("Not a git repository.");
      const diff = getGitDiff({ staged, base }, files);
      if (!diff.trim()) return { empty: true, files: [], blast: computeBlastRadius([]), outsideImpact: { outsideCallers: 0, uniqueFiles: 0, callers: [] }, symbols: [] };
      const parsed = parseDiff(diff);
      const symbols = extractSymbolsFromDiff(diff);
      const outsideImpact = findOutsideImpact(symbols, parsed);
      const blast = computeBlastRadius(parsed, outsideImpact.outsideCallers, outsideImpact.uniqueFiles);
      return { empty: false, files: parsed, symbols, blast, outsideImpact, guide: getLocalGuidelines() ? "detected" : null };
    },
    checkGates: async ({ staged, base, files, minScore = 60 }: { staged?: boolean; base?: string; files?: string[]; minScore?: number }) => {
      if (!isGitRepo()) throw new Error("Not a git repository.");
      const diff = getGitDiff({ staged, base }, files);
      if (!diff.trim()) return { passed: true, empty: true, minScore, failedGates: [], scores: null, summary: "No changes detected." };
      const { title: scopeLabel } = reviewScope({ staged, base }, "working tree");
      const result = await runReview(diff, { title: `Pre-Merge Gate Check (${scopeLabel})` });
      const failedGates = result.gates.filter((g) => !g.pass);
      const quality = Number(result.scores.quality) || 0;
      const lowScore = quality < minScore;
      return {
        passed: failedGates.length === 0 && !lowScore,
        minScore,
        quality,
        lowScore,
        failedGates,
        scores: result.scores,
        blast: result.blast,
        findingsCount: result.findings.length,
        findings: result.findings,
        summary: result.summary,
      };
    },
    reviewPr: async ({ pr, repo }: { pr: string; repo?: string }) => {
      const repoArgs = repo ? ["-R", repo] : [];
      const prJson = execFileSync("gh", ["pr", "view", ...repoArgs, "--json", "number,title,body,files,headRefName,baseRefName,url", "--", pr], { encoding: "utf8" });
      const prData: { number: number; title: string; body: string; url: string } = JSON.parse(prJson);
      const diff = execFileSync("gh", ["pr", "diff", ...repoArgs, "--", pr], { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 });
      return runReview(diff, { title: `PR #${prData.number}: ${prData.title}`, body: prData.body });
    },
  };

  async function forwardRemote(raw: unknown) {
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
    if (remoteToken) headers.authorization = `Bearer ${remoteToken}`;
    const res = await fetch(remoteEndpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(raw),
      redirect: "error",
      signal: AbortSignal.timeout(180000),
    });
    if (res.status === 202) return null;
    const textBody = await res.text();
    if (!res.ok) {
      const id = raw && typeof raw === "object" && !Array.isArray(raw) && "id" in raw ? (raw as { id?: unknown }).id ?? null : null;
      return { jsonrpc: "2.0", id, error: { code: -32603, message: `Remote MCP server error (${res.status}): ${textBody.slice(0, 300)}` } };
    }
    return textBody ? JSON.parse(textBody) : null;
  }

  // Serialise incoming stdin lines so responses stay deterministic and never interleave stdout writes.
  let queue: Promise<void> = Promise.resolve();
  rl.on("line", (line) => {
    queue = queue.then(async () => {
      let id: unknown;
      try {
        if (!line.trim()) return;
        let req: unknown;
        try {
          req = JSON.parse(line);
        } catch {
          return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        }
        if (req && typeof req === "object" && !Array.isArray(req) && "id" in req) {
          id = (req as { id?: unknown }).id;
        }
        const reply = remoteEndpoint
          ? await forwardRemote(req)
          : await (await loadMcp()).handleMcpMessage(req, { mode: "local", ops: localOps });
        if (reply !== null) send(reply);
      } catch (err) {
        send({ jsonrpc: "2.0", id: id === undefined ? null : id, error: { code: -32603, message: (err as ErrorLike | null)?.message || String(err) } });
      }
    });
  });
}

// --- MCP connection: codeotter connect / disconnect ---
// Reads a token typed at the terminal without echoing it.
function readSecret(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const write = (rl as unknown as { _writeToOutput?: (s: string) => void });
    let asked = false;
    write._writeToOutput = (s: string) => { if (!asked) { process.stdout.write(s); asked = true; } };
    rl.question(question, (answer) => { rl.close(); process.stdout.write("\n"); resolve(answer.trim()); });
  });
}

async function connectCommand(urlArg: string | undefined, flags: { token: string | null; org: string | null }) {
  const saved = readConnection();
  if (!urlArg) {
    if (!saved) {
      console.log(`Not connected. ${c.bold}codeotter connect <server-url> --token <token>${c.reset}`);
      console.log(`${c.dim}Create a token in the web app: Settings / Workspace / MCP connections.${c.reset}`);
      return;
    }
    console.log(`${c.bold}Server${c.reset}  ${saved.url}${saved.org ? `  ${c.dim}org${c.reset} ${saved.org}` : ""}`);
    console.log(`${c.bold}Token${c.reset}   ${maskToken(saved.token)}  ${c.dim}${connectionFile()}${c.reset}`);
    try {
      const p = await probeConnection(saved);
      console.log(`${c.green}Connected${c.reset}: ${p.server} ${p.version}, ${p.tools} tools`);
    } catch (err) {
      console.error(`${c.red}Not reachable: ${(err as Error).message}${c.reset}`);
      process.exitCode = 1;
    }
    return;
  }
  let token = flags.token === "-" ? readFileSync(0, "utf8").trim() : flags.token || (process.env.CODEOTTER_TOKEN || "").trim();
  if (!token && process.stdin.isTTY) token = await readSecret("MCP token (Settings / MCP connections, blank for none): ");
  const conn = { url: urlArg, token, org: flags.org ?? saved?.org ?? "" };
  let probe;
  try {
    probe = await probeConnection(conn);
  } catch (err) {
    console.error(`${c.red}Could not connect: ${(err as Error).message}${c.reset}`);
    process.exit(1);
  }
  const stored = saveConnection(conn);
  console.log(`${c.green}Connected${c.reset} to ${stored.url}${stored.org ? ` (org ${stored.org})` : ""}: ${probe.server} ${probe.version}, ${probe.tools} tools.`);
  console.log(`${c.dim}Saved to ${connectionFile()}. ${c.bold}codeotter mcp${c.reset}${c.dim} now proxies to this server (--local to serve this checkout).${c.reset}`);
  console.log("\nAdd it to your MCP client:");
  for (const cmd of clientCommands()) console.log(`  ${cmd}`);
}

function disconnectCommand() {
  console.log(clearConnection() ? "Disconnected. codeotter mcp serves this checkout again." : "Not connected.");
}

// --- CLI Entry Point & Flag Parser ---
function printHelp(toStderr = false) {
  (toStderr ? console.error : console.log)(`
${c.bold}${c.cyan}🦦 CodeOtter CLI${c.reset} v${VERSION}
Autonomous Dual-Engine AI Code Review, Scoring Gauges & Pre-Merge Gate Enforcement.

${c.bold}USAGE:${c.reset}
  codeotter [command] [options]

${c.bold}COMMANDS:${c.reset}
  tui                 Connected repositories, scores and summaries (terminal default)
  review              Review local git diff (default outside a terminal)
  pr <url-or-number>  Review and score a GitHub pull request (needs the GitHub CLI, gh)
  ci                  Run automated CI gate checks with merge blocker exit codes
  mcp                 Start Model Context Protocol (MCP) server over stdio (proxies the saved connection; --local to serve this checkout)
  connect [<url>]     Save a CodeOtter server for MCP (--token <t>, --org <o>); without a URL, show and test the saved one
  disconnect          Forget the saved MCP connection
  help                Show this help message

${c.bold}OPTIONS:${c.reset}
  --local            Use the standalone local-diff TUI instead
  -s, --staged        Review staged git changes (git diff --cached)
  -b, --base <branch> Review changes compared against base branch (e.g. main, master)
  --diff <file>       Read diff from file or standard input (-)
  --files <a,b,...>   Limit review to specific files (comma-separated list)
  --model <name>      Override model (e.g. gpt-6.2-sol, claude-sonnet-5-5, qwen2.5-coder)
  --provider <name>   Override provider (anthropic, openai, gemini, minimax, openrouter, groq, deepseek, ollama, custom)
  --base-url <url>    Override the model API endpoint
  --key <api-key>     Override the provider API key (or use its environment variable)
  --fail-on-gate      Exit with code 1 if any pre-merge gate fails (CI mode)
  --min-score <n>     Exit with code 1 if Quality score is less than <n> (0-100, default: 60)
  --post-comment      Post / update review scorecard comment on the Pull Request
  --json              Output raw JSON review payload
  --url <url>         CodeOtter server for mcp (overrides the saved connection)
  --token <token>     MCP access token for connect (- reads it from standard input)
  --org <org>         Organization scope for connect and mcp
  -v, --version       Show version
  -h, --help          Show this help message
`);
}

// --- Argument validation ---
// Every flag the CLI accepts, as printed in printHelp(). A flag outside this
// set, or a word that is not a command, a flag value, or the one argument `pr`
// and `connect` take, is a usage error: exit 2 before any git or model work.
const VALUE_FLAG_SPELLINGS = new Set([
  "--base", "-b", "--diff", "--files", "--model", "--provider",
  "--base-url", "--key", "--min-score", "--url", "--token", "--org",
]);
const BOOLEAN_FLAG_SPELLINGS = new Set([
  "--local", "-s", "--staged", "--fail-on-gate", "--post-comment",
  "--json", "-v", "--version", "-h", "--help",
]);
// The documented commands, in the order printHelp() lists them.
const CLI_COMMANDS = ["tui", "review", "pr", "ci", "mcp", "connect", "disconnect", "help"];

function editDistance(a: string, b: string): number {
  let prev: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur: number[] = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

function didYouMean(unknown: string): string | null {
  if (!unknown.startsWith("--")) return null;
  let best: string | null = null;
  let bestDistance = 3; // only suggest a flag one or two letters away
  for (const known of [...VALUE_FLAG_SPELLINGS, ...BOOLEAN_FLAG_SPELLINGS]) {
    if (!known.startsWith("--")) continue;
    const distance = editDistance(unknown, known);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = known;
    }
  }
  return best;
}

// A close match for a mistyped command. Two-letter words get no hint: `xy` is
// not a typo of any command, and `pr` is a real command rather than a slip.
function didYouMeanCommand(unknown: string): string | null {
  if (unknown.length <= 2) return null;
  let best: string | null = null;
  let bestDistance = 3; // only suggest a command one or two letters away
  for (const known of CLI_COMMANDS) {
    const distance = editDistance(unknown, known);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = known;
    }
  }
  return best;
}

// Where a review's changes came from, named in the progress line and the review title. Order matches how the diff is read:
// --diff, then --staged, then --base, else the working tree (`workingTreeTitle` is the title for that case).
function reviewScope(source: { diffFile?: string | null; staged?: boolean | null; base?: string | null }, workingTreeTitle: string): { progress: string; title: string } {
  if (source.diffFile) {
    const name = source.diffFile === "-" ? "standard input" : source.diffFile;
    return { progress: `changes from ${name}`, title: `from ${name}` };
  }
  if (source.staged) return { progress: "staged changes", title: "staged" };
  if (source.base) return { progress: `changes against ${source.base}`, title: `vs ${source.base}` };
  return { progress: "working tree changes", title: workingTreeTitle };
}

async function main() {
  let argv = process.argv.slice(2);
  // Accept `--name=value` for value flags: split at the first `=` so a value
  // that contains `=` (e.g. a --base-url query string) stays whole. Boolean
  // flags and unknown options keep the equals sign and are rejected as usual.
  argv = argv.flatMap((arg) => {
    if (!arg.startsWith("--")) return [arg];
    const eq = arg.indexOf("=");
    if (eq === -1) return [arg];
    const name = arg.slice(0, eq);
    return VALUE_FLAG_SPELLINGS.has(name) ? [name, arg.slice(eq + 1)] : [arg];
  });
  if (argv.includes("-h") || argv.includes("--help") || argv[0] === "help") {
    printHelp();
    return;
  }
  if (argv.includes("-v") || argv.includes("--version")) {
    console.log(`codeotter v${VERSION}`);
    return;
  }

  const command = argv[0] && !argv[0].startsWith("-") ? argv[0] : "review";

  // Value of `--name <value>` (or its alias). The token after the flag must exist and not be another
  // flag; a lone "-" is allowed because `--diff -` means standard input. Missing value → exit 2.
  // `refuseEmpty` makes `--name ""` and `--name=` a usage error too: for `--base`, `--diff` and
  // `--min-score` an empty value used to read as "not given" (or as a zero score), so a CI variable
  // that expanded to nothing silently skipped the work. A whitespace-only value counts as empty:
  // `Number(" ")` is 0, which would disable every quality gate. Flags where "" means "not given"
  // (for example `--model "$MODEL"`) leave it off.
  // A flag given more than once takes its last value, whichever spelling comes last (`--base` or
  // `-b`), as git does: `ci $CODEOTTER_FLAGS --min-score 90` overrides a `--min-score` in the
  // variable, and only the value used is checked.
  function flagValue(name: string, alias: string | null = null, refuseEmpty = false): string | null {
    const i = Math.max(argv.lastIndexOf(name), alias ? argv.lastIndexOf(alias) : -1);
    if (i === -1) return null;
    const value = argv[i + 1];
    if (value === undefined || (value.startsWith("-") && value !== "-") || (refuseEmpty && value.trim() === "")) {
      console.error(`Missing value for ${name}`);
      process.exit(2);
    }
    return value;
  }

  const minScoreRaw = flagValue("--min-score", null, true);
  const minScore = minScoreRaw === null ? 60 : Number(minScoreRaw);
  if (!Number.isFinite(minScore) || minScore < 0 || minScore > 100) {
    console.error(`Invalid value for --min-score: expected a number from 0 to 100, got "${minScoreRaw}"`);
    process.exit(2);
  }
  // Named `paths`, not `files`: runReview's `files` option is the parsed diff file list.
  const pathsRaw = flagValue("--files");
  const paths = pathsRaw === null ? null : pathsRaw.split(",").map((p) => p.trim()).filter(Boolean);

  const flags = {
    local: argv.includes("--local"),
    staged: argv.includes("-s") || argv.includes("--staged"),
    base: flagValue("--base", "-b", true),
    model: flagValue("--model"),
    provider: flagValue("--provider"),
    key: flagValue("--key"),
    baseUrl: flagValue("--base-url"),
    url: flagValue("--url"),
    org: flagValue("--org"),
    token: flagValue("--token"),
    failOnGate: argv.includes("--fail-on-gate"),
    minScore,
    postComment: argv.includes("--post-comment"),
    json: argv.includes("--json"),
    diffFile: flagValue("--diff", null, true),
    paths,
  };

  // A typo in --provider used to fall through to resolveModelConfig's default
  // branch and fail later with a connection error. Reject unknown names the
  // same way unknown flags are rejected: exit 2 before any git or model work.
  // `custom` is the "Custom OpenAI-compatible" provider; it goes through the
  // default branch together with --base-url and stays valid.
  if (flags.provider && !KNOWN_PROVIDERS.includes(flags.provider)) {
    let best: string | null = null;
    let bestDistance = 3; // only suggest a provider one or two letters away
    for (const known of KNOWN_PROVIDERS) {
      const distance = editDistance(flags.provider, known);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = known;
      }
    }
    console.error(`Unknown provider: ${flags.provider}${best ? ` (did you mean ${best}?)` : ""}`);
    console.error(`Accepted providers: ${KNOWN_PROVIDERS.join(", ")}`);
    process.exit(2);
  }

  // Reject unknown flags and stray words before any git or model work runs.
  // `pr` and `connect` take one positional argument; every other command
  // takes none. A value flag consumes the token after it (flagValue above
  // already exits 2 when that token is missing or another flag).
  let positional: string | undefined;
  {
    let positionalAllowed = command === "pr" || command === "connect";
    let i = argv.length > 0 && !argv[0].startsWith("-") ? 1 : 0;
    for (; i < argv.length; i++) {
      const arg = argv[i];
      if (arg.startsWith("-") && arg !== "-") {
        if (VALUE_FLAG_SPELLINGS.has(arg)) {
          i++; // skip the flag's value
          continue;
        }
        if (BOOLEAN_FLAG_SPELLINGS.has(arg)) continue;
        const hint = didYouMean(arg);
        console.error(`Unknown option: ${arg}${hint ? ` (did you mean ${hint}?)` : ""}`);
        printHelp(true);
        process.exit(2);
      }
      if (positionalAllowed) {
        positionalAllowed = false;
        positional = arg;
        continue;
      }
      console.error(`Unexpected argument: ${arg}`);
      printHelp(true);
      process.exit(2);
    }
  }

  if (command === "tui" || (!argv.length && process.stdin.isTTY && process.stdout.isTTY)) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("The TUI requires an interactive terminal. Use review --json for automation.");
    if (flags.diffFile === "-") throw new Error("Use --diff <file> in the TUI; stdin is reserved for keyboard input.");
    const { startTui } = await import("./tui.ts");
    await startTui(flags);
    // A local review may still have model requests in flight when the user quits, and blessed may leave
    // stdin handles open. Exit hooks in core/server.ts terminate owned model runtimes (stopSidecars);
    // shared PocketBase stays running. Both TUI paths exit explicitly.
    process.exit(0);
  }

  if (command === "mcp") {
    startMcpServer({ url: flags.url, org: flags.org, local: flags.local });
    return;
  }

  if (command === "connect") {
    const url = positional;
    await connectCommand(url, { token: flags.token, org: flags.org });
    return;
  }

  if (command === "disconnect") {
    disconnectCommand();
    return;
  }

  if (command === "review" || command === "ci" || command === "diff") {
    let diff = "";
    const scope = reviewScope(flags, "unstaged");
    if (flags.diffFile) {
      if (flags.diffFile === "-" && process.stdin.isTTY) {
        console.error(`${c.red}Error: --diff - reads the diff from standard input, but stdin is a terminal. Pipe a diff in (git diff | codeotter --diff -) or pass a file.${c.reset}`);
        process.exit(2);
      }
      try {
        diff = flags.diffFile === "-" ? readFileSync(0, "utf8") : readFileSync(flags.diffFile, "utf8");
      } catch (err) {
        console.error(`${c.red}Error: Cannot read diff from ${flags.diffFile === "-" ? "standard input" : flags.diffFile}: ${(err as Error).message}${c.reset}`);
        process.exit(1);
      }
    } else {
      if (!isGitRepo()) {
        console.error(`${c.red}Error: Not a git repository. Run inside a git repo or supply diff via --diff <file>.${c.reset}`);
        process.exit(1);
      }
      try {
        diff = getGitDiff({ staged: flags.staged, base: flags.base }, flags.paths);
      } catch (err) {
        // execFileSync pipes git's stderr; surface it (e.g. "fatal: Needed a single revision" for a bad --base).
        const e = err as ErrorLike;
        const gitErr = typeof e.stderr === "string" ? e.stderr.trim() : (e.stderr ? String(e.stderr).trim() : "");
        console.error(`${c.red}Error: git diff failed${flags.base ? ` against ${flags.base}` : ""}: ${gitErr || e.message}${c.reset}`);
        process.exit(1);
      }
    }

    if (!diff.trim()) {
      // `--json` exists for scripts, so an empty diff still answers with one JSON document: the same two fields
      // the MCP gate check returns for an empty diff. Without it the human line stays as it was.
      if (flags.json) {
        console.log(JSON.stringify({ empty: true, summary: "No changes detected." }));
        return;
      }
      console.log(`${c.yellow}No changes detected in diff.${c.reset} Try ${c.bold}codeotter --staged${c.reset} or ${c.bold}codeotter --base main${c.reset}`);
      return;
    }

    if (!flags.json) {
      console.log(`${c.dim}🦦 Analyzing ${scope.progress}...${c.reset}`);
    }

    try {
      const result = await runReview(diff, { ...flags, title: `Workspace Changes (${scope.title})` });

      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        renderScorecard(result);
      }

      // CI gate enforcement
      if (flags.failOnGate || command === "ci") {
        const failures = gateFailures(result, flags.minScore);
        if (failures.length > 0) {
          if (!flags.json) {
            console.error(`${c.red}${c.bold}❌ CI Merge Gate Check Failed:${c.reset}`);
            for (const line of failures) console.error(`  • ${line}`);
          }
          process.exitCode = 1;
          return;
        }
      }
    } catch (err) {
      const message = (err as Error).message;
      console.error(`${c.red}Review failed: ${message}${c.reset}`);
      // Core does not read OLLAMA_HOST (the web app sets the address in Settings), so the CLI adds how to change it.
      if (flags.provider === "ollama" && message.startsWith("Cannot connect to ")) console.error("If Ollama runs on another address, set OLLAMA_HOST=<host>:<port> or pass --base-url http://<host>:<port>/v1.");
      process.exit(1);
    }
    return;
  }

  if (command === "pr") {
    const prRef = positional;
    if (!prRef) {
      console.error(`${c.red}Error: Please specify a PR URL or PR number. Example: codeotter pr 42${c.reset}`);
      process.exit(1);
    }

    if (!flags.json) {
      console.log(`${c.dim}🦦 Fetching PR #${prRef}...${c.reset}`);
    }
    try {
      const prJson = execFileSync("gh", ["pr", "view", prRef, "--json", "number,title,body,files,headRefName,baseRefName,url"], { encoding: "utf8" });
      const pr: { number: number; title: string; body: string; url: string } = JSON.parse(prJson);
      const diff = execFileSync("gh", ["pr", "diff", prRef], { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 });

      const result = await runReview(diff, { ...flags, title: `PR #${pr.number}: ${pr.title}`, body: pr.body });

      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        renderScorecard(result);
      }

      if (flags.postComment) {
        const saved = upsertScoresComment(pr, await prCommentBody(result, pr.url));
        const postedLine = `${c.green}✅ ${saved.action === "updated" ? "Updated scorecard comment on" : "Posted scorecard comment to"} PR #${pr.number}: ${saved.url}${c.reset}`;
        if (flags.json) {
          console.error(postedLine);
        } else {
          console.log(postedLine);
        }
      }

      // Checked after the comment is posted, so a PR that fails the check still gets its scorecard.
      if (flags.failOnGate) {
        const failures = gateFailures(result, flags.minScore);
        if (failures.length > 0) {
          if (!flags.json) {
            console.error(`${c.red}${c.bold}❌ CI Merge Gate Check Failed:${c.reset}`);
            for (const line of failures) console.error(`  • ${line}`);
          }
          process.exitCode = 1;
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        console.error(`${c.red}codeotter pr needs the GitHub CLI (gh). Install it from https://cli.github.com, run "gh auth login", then try again.${c.reset}`);
      } else {
        console.error(`${c.red}Failed to review PR: ${(err as Error).message}${c.reset}`);
      }
      process.exit(1);
    }
    return;
  }

  const commandHint = didYouMeanCommand(command);
  console.error(`${c.red}Unknown command: ${command}${commandHint ? ` (did you mean ${commandHint}?)` : ""}${c.reset}`);
  printHelp(true);
  process.exit(2);
}

export { computeBlastRadius, formatMarkdownComment, gateFailures, getGitDiff, parseDiff, getLocalGuidelines, getRepoRoot, prCommentBody, prLocation, resolveModelConfig, requestLlm, runReview, SCORES_MARKER, upsertScoresComment };

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main().catch((err: Error) => {
  console.error(`${c.red}Fatal: ${err.message}${c.reset}`);
  process.exit(1);
});
