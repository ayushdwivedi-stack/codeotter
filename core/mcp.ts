// Model Context Protocol (MCP) subsystem: JSON-RPC 2.0 dispatch, tool definitions, prompts and execution.
// HTTP-free domain module: core/routes/mcp.ts serves it over Streamable HTTP (/mcp) and tui/codeotter.ts over stdio.
import { REPO_RE, VERSION } from "./config.ts";
import { S1_GATES, S1_SCORES, customGates } from "./engines.ts";
import { store } from "./store.ts";
import { parsePrUrl, validPrUrl } from "./git.ts";
import { reviewConfig } from "./context.ts";
import { repoRules } from "./learned.ts";
import { resolvePr, score, withoutTranscript } from "./review.ts";
import { reviewPrompts } from "./fix.ts";
import { reviewerParam, reviewNext } from "./review-next.ts";
import { assertRepo, checkRepoScope, requestOrg, seesAll, visibleRepos } from "./access.ts";
import { forViewer } from "./related.ts";
import { repoOf } from "./views.ts";
import type { Viewer } from "./access.ts";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const SUPPORTED_MCP_VERSIONS: readonly string[] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export interface JsonRpcError { code: number; message: string; data?: unknown }
export interface JsonRpcResponse { jsonrpc: "2.0"; id: string | number | null; result?: unknown; error?: JsonRpcError }

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpPromptDef {
  name: string;
  description: string;
  arguments?: { name: string; description: string; required?: boolean }[];
}

// Local workspace hooks injected by tui/codeotter.ts so core/ stays decoupled from TUI git helpers.
export interface LocalMcpOps {
  reviewDiff: (input: { diff: string; title?: string; body?: string; guide?: string | null }) => Promise<unknown>;
  reviewLocal: (input: { staged?: boolean; base?: string; files?: string[]; title?: string; body?: string }) => Promise<unknown>;
  blastRadius: (input: { staged?: boolean; base?: string; files?: string[] }) => Promise<unknown>;
  checkGates: (input: { staged?: boolean; base?: string; files?: string[]; minScore?: number }) => Promise<unknown>;
  reviewPr?: (input: { pr: string; repo?: string }) => Promise<unknown>;
}

export type McpContext =
  | { mode: "local"; ops: LocalMcpOps }
  | {
      mode: "server";
      viewer: Viewer;
      org: string;
      reviewDiff: (input: { diff: string; title?: string; body?: string; guide?: string | null }) => Promise<unknown>;
    };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const optString = (v: unknown, name: string, maxLen = 500_000): string | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw invalidParams(`Invalid params: '${name}' must be a string`);
  if (v.length > maxLen) throw invalidParams(`Invalid params: '${name}' exceeds maximum length (${maxLen})`);
  return v;
};
const optBool = (v: unknown, name: string): boolean | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") throw invalidParams(`Invalid params: '${name}' must be a boolean`);
  return v;
};
const optNumber = (v: unknown, name: string, min: number, max: number): number | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) {
    throw invalidParams(`Invalid params: '${name}' must be a number between ${min} and ${max}`);
  }
  return v;
};
const optStringArray = (v: unknown, name: string, maxItems = 200): string[] | undefined => {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > maxItems || !v.every((x) => typeof x === "string" && x.length > 0 && x.length <= 500 && !x.includes("\0"))) {
    throw invalidParams(`Invalid params: '${name}' must be an array of non-empty path strings`);
  }
  return v;
};

class RpcParamError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}
const invalidParams = (msg: string) => new RpcParamError(-32602, msg);

const okText = (data: unknown) => ({
  content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
});
const toolError = (message: string) => ({
  content: [{ type: "text", text: message }],
  isError: true,
});

// Tool definitions exposed in each mode. codeotter_review_diff and codeotter_get_gates stay first for compatibility.
const COMMON_TOOLS: McpToolDef[] = [
  {
    name: "codeotter_review_diff",
    description: "Review a unified git diff with CodeOtter's dual-engine reviewer: calibrated System One scores & merge gates (when configured) plus self-checked findings and walkthrough.",
    inputSchema: {
      type: "object",
      properties: {
        diff: { type: "string", description: "Unified git diff content to review" },
        title: { type: "string", description: "Pull request or change title" },
        body: { type: "string", description: "Pull request or change description" },
      },
      required: ["diff"],
    },
  },
  {
    name: "codeotter_get_gates",
    description: "List CodeOtter's pre-merge safety gates, score rubrics, and (when a repository is provided on a server) custom repository checks.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Optional repository ID (e.g. owner/name) to include repository-specific custom checks" },
      },
    },
  },
];

const LOCAL_TOOLS: McpToolDef[] = [
  ...COMMON_TOOLS,
  {
    name: "codeotter_review_local",
    description: "Review local git workspace changes (working tree, staged, or branch diff against a base ref), automatically loading AGENTS.md / CLAUDE.md guidelines and tracing outside callers.",
    inputSchema: {
      type: "object",
      properties: {
        staged: { type: "boolean", description: "Review staged changes (git diff --cached)" },
        base: { type: "string", description: "Compare HEAD against this base branch or commit (e.g. main)" },
        files: { type: "array", items: { type: "string" }, description: "Optional file paths to limit the diff" },
        title: { type: "string", description: "Optional title describing the change" },
        body: { type: "string", description: "Optional description explaining why the change was made" },
      },
    },
  },
  {
    name: "codeotter_blast_radius",
    description: "Compute structural blast radius, sensitive hotspot areas, and outside-diff callers for local git changes without calling an LLM.",
    inputSchema: {
      type: "object",
      properties: {
        staged: { type: "boolean", description: "Inspect staged changes (git diff --cached)" },
        base: { type: "string", description: "Compare HEAD against this base branch or commit (e.g. main)" },
        files: { type: "array", items: { type: "string" }, description: "Optional file paths to limit the diff" },
      },
    },
  },
  {
    name: "codeotter_check_gates",
    description: "Run CodeOtter pre-merge safety gates on local git changes and return a structured pass/fail verdict against quality threshold and gate failures.",
    inputSchema: {
      type: "object",
      properties: {
        staged: { type: "boolean", description: "Check staged changes (git diff --cached)" },
        base: { type: "string", description: "Compare HEAD against this base branch or commit (e.g. main)" },
        files: { type: "array", items: { type: "string" }, description: "Optional file paths to limit the diff" },
        minScore: { type: "number", description: "Minimum quality score 0-100 required to pass (default: 60)" },
      },
    },
  },
  {
    name: "codeotter_review_pr",
    description: "Fetch and review a pull request by canonical PR URL or PR number in the current repository.",
    inputSchema: {
      type: "object",
      properties: {
        pr: { type: "string", description: "Canonical PR URL or positive PR number" },
        repo: { type: "string", description: "Optional repository ID (owner/name) when passing a PR number" },
      },
      required: ["pr"],
    },
  },
];

const SERVER_TOOLS: McpToolDef[] = [
  ...COMMON_TOOLS,
  {
    name: "codeotter_list_repos",
    description: "List onboarded repositories visible to the signed-in account, scoped to an optional organization.",
    inputSchema: {
      type: "object",
      properties: {
        org: { type: "string", description: "Optional organization scope (defaults to the request ?org= scope)" },
      },
    },
  },
  {
    name: "codeotter_review_next",
    description: "Get the priority-ranked open pull request review queue for the active organization and viewer.",
    inputSchema: {
      type: "object",
      properties: {
        org: { type: "string", description: "Optional organization scope" },
        reviewer: { type: "string", description: "Optional: only pull requests with a pending review request for this login; \"~none\" for those with no reviewer" },
      },
    },
  },
  {
    name: "codeotter_get_review",
    description: "Read the latest stored CodeOtter review (scores, blast radius, gates, findings, walkthrough) for a pull request.",
    inputSchema: {
      type: "object",
      properties: {
        pr: { type: "string", description: "Canonical pull request URL or PR number" },
        repo: { type: "string", description: "Repository ID (owner/name) when passing a PR number" },
      },
      required: ["pr"],
    },
  },
  {
    name: "codeotter_review_pr",
    description: "Run (or return cached) full CodeOtter dual-engine review for an onboarded pull request.",
    inputSchema: {
      type: "object",
      properties: {
        pr: { type: "string", description: "Canonical pull request URL or PR number" },
        repo: { type: "string", description: "Repository ID (owner/name) when passing a PR number" },
        force: { type: "boolean", description: "Re-run the review even if a cached result exists" },
      },
      required: ["pr"],
    },
  },
  {
    name: "codeotter_get_fix_prompts",
    description: "Get self-contained 'Fix with AI' prompts for every open finding on a stored pull request review.",
    inputSchema: {
      type: "object",
      properties: {
        pr: { type: "string", description: "Canonical pull request URL or PR number" },
        repo: { type: "string", description: "Repository ID (owner/name) when passing a PR number" },
      },
      required: ["pr"],
    },
  },
  {
    name: "codeotter_get_learned_rules",
    description: "List the team review rules (learnings) of an onboarded repository: rules are active and applied to reviews; suggested are drafts waiting for an admin to accept them, not applied.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Repository ID (e.g. owner/name)" },
      },
      required: ["repo"],
    },
  },
];

const MCP_PROMPTS: McpPromptDef[] = [
  {
    name: "review-changes",
    description: "Run a full CodeOtter review on local git changes and present scores, gates, blast radius, and prioritized fixes.",
    arguments: [
      { name: "base", description: "Optional base branch to diff against (e.g. main)", required: false },
    ],
  },
  {
    name: "pre-merge-gate",
    description: "Verify CodeOtter pre-merge safety gates and blast radius before pushing or opening a pull request.",
    arguments: [
      { name: "base", description: "Optional base branch to diff against (e.g. main)", required: false },
      { name: "minScore", description: "Minimum quality score 0-100 (default 60)", required: false },
    ],
  },
  {
    name: "fix-findings",
    description: "Fetch CodeOtter findings for a pull request and apply minimal, tested fixes for valid issues.",
    arguments: [
      { name: "pr", description: "Pull request URL or number", required: true },
    ],
  },
];

function promptMessages(name: string, args: Record<string, string>) {
  if (name === "review-changes") {
    const target = args.base ? `against base branch "${args.base}"` : "in the current git working tree (or staged changes if working tree is clean)";
    return {
      description: "CodeOtter review workflow for local changes",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Run a CodeOtter review of the changes ${target}. Call codeotter_review_local (or codeotter_review_diff if working on a remote server), then report:\n1. Quality, correctness risk, blast radius, test coverage, readability, and PR hygiene scores\n2. Any failing pre-merge safety gates\n3. Outside-diff callers or sensitive hotspots affected\n4. Actionable findings ordered by severity, verifying each against the real code before recommending fixes.`,
          },
        },
      ],
    };
  }
  if (name === "pre-merge-gate") {
    const base = args.base ? `base="${args.base}"` : "the current branch changes";
    const minScore = args.minScore || "60";
    return {
      description: "Pre-merge safety gate check",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Run CodeOtter pre-merge gate checks on ${base} with minScore=${minScore}. Call codeotter_blast_radius and codeotter_check_gates (or codeotter_review_diff). If any gate fails or quality is below ${minScore}, block the push/PR and propose concrete minimal fixes for every blocking issue.`,
          },
        },
      ],
    };
  }
  if (name === "fix-findings") {
    const pr = args.pr || "";
    if (!pr) throw invalidParams("Invalid params: prompt 'fix-findings' requires argument 'pr'");
    return {
      description: "Fix CodeOtter PR findings",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Retrieve the CodeOtter review and fix prompts for pull request ${pr} using codeotter_get_fix_prompts and codeotter_get_review (or codeotter_review_pr). For each valid finding, verify it against the current branch, make the smallest targeted fix following AGENTS.md / CLAUDE.md, run tests, and summarize what changed per finding.`,
          },
        },
      ],
    };
  }
  throw invalidParams(`Unknown prompt: ${name}`);
}

export function toolsFor(ctx: McpContext): McpToolDef[] {
  return ctx.mode === "server" ? SERVER_TOOLS : LOCAL_TOOLS;
}

function negotiateVersion(requested: unknown): string {
  if (typeof requested === "string" && SUPPORTED_MCP_VERSIONS.includes(requested)) return requested;
  return MCP_PROTOCOL_VERSION;
}

async function resolveScopedPr(prRef: string, repoHint: string, org: string, viewer: Viewer) {
  const resolved = await resolvePr(prRef, repoHint);
  const parsed = parsePrUrl(resolved.urlGuess);
  if (!parsed?.repo) throw new Error("Invalid pull request URL");
  checkRepoScope(parsed.repo, org);
  await assertRepo(viewer, parsed.repo);
  return { resolved, repo: parsed.repo };
}

async function callTool(name: string, rawArgs: unknown, ctx: McpContext): Promise<unknown> {
  if (!isObj(rawArgs)) throw invalidParams("Invalid params: 'arguments' must be an object");

  if (name === "codeotter_review_diff") {
    const diff = rawArgs.diff;
    if (typeof diff !== "string") throw invalidParams("Invalid params: 'arguments.diff' must be a string");
    if (!diff.trim()) return toolError("Diff is empty");
    if (diff.length > 900_000) throw invalidParams("Invalid params: 'arguments.diff' exceeds 900KB limit");
    const title = optString(rawArgs.title, "arguments.title", 500);
    const body = optString(rawArgs.body, "arguments.body", 20_000);
    try {
      const res = ctx.mode === "server"
        ? await ctx.reviewDiff({ diff, title, body })
        : await ctx.ops.reviewDiff({ diff, title, body });
      return okText(res);
    } catch (err) {
      return toolError(err instanceof Error ? err.message : String(err));
    }
  }

  if (name === "codeotter_get_gates") {
    const repo = optString(rawArgs.repo, "arguments.repo", 300)?.trim() || "";
    let custom: ReturnType<typeof customGates> = [];
    if (repo) {
      if (!REPO_RE.test(repo)) throw invalidParams("Invalid params: 'arguments.repo' is not a valid repository ID");
      if (ctx.mode === "server") {
        try {
          checkRepoScope(repo, ctx.org);
          await assertRepo(ctx.viewer, repo);
          custom = customGates((await reviewConfig(repo)).checks);
        } catch (err) {
          return toolError(err instanceof Error ? err.message : String(err));
        }
      }
    }
    return okText({ gates: S1_GATES, customChecks: custom, rubrics: S1_SCORES });
  }

  if (ctx.mode === "local") {
    if (name === "codeotter_review_local") {
      const staged = optBool(rawArgs.staged, "arguments.staged");
      const base = optString(rawArgs.base, "arguments.base", 200);
      const files = optStringArray(rawArgs.files, "arguments.files");
      const title = optString(rawArgs.title, "arguments.title", 500);
      const body = optString(rawArgs.body, "arguments.body", 20_000);
      try {
        return okText(await ctx.ops.reviewLocal({ staged, base, files, title, body }));
      } catch (err) {
        return toolError(err instanceof Error ? err.message : String(err));
      }
    }
    if (name === "codeotter_blast_radius") {
      const staged = optBool(rawArgs.staged, "arguments.staged");
      const base = optString(rawArgs.base, "arguments.base", 200);
      const files = optStringArray(rawArgs.files, "arguments.files");
      try {
        return okText(await ctx.ops.blastRadius({ staged, base, files }));
      } catch (err) {
        return toolError(err instanceof Error ? err.message : String(err));
      }
    }
    if (name === "codeotter_check_gates") {
      const staged = optBool(rawArgs.staged, "arguments.staged");
      const base = optString(rawArgs.base, "arguments.base", 200);
      const files = optStringArray(rawArgs.files, "arguments.files");
      const minScore = optNumber(rawArgs.minScore, "arguments.minScore", 0, 100);
      try {
        return okText(await ctx.ops.checkGates({ staged, base, files, minScore }));
      } catch (err) {
        return toolError(err instanceof Error ? err.message : String(err));
      }
    }
    if (name === "codeotter_review_pr") {
      const pr = optString(rawArgs.pr, "arguments.pr", 500)?.trim();
      if (!pr) throw invalidParams("Invalid params: 'arguments.pr' must be a non-empty string");
      if (!/^\d+$/.test(pr) && !validPrUrl(pr)) {
        throw invalidParams("Invalid params: 'arguments.pr' must be a canonical PR URL or positive PR number");
      }
      const repo = optString(rawArgs.repo, "arguments.repo", 300)?.trim();
      if (repo && !REPO_RE.test(repo)) throw invalidParams("Invalid params: 'arguments.repo' is not a valid repository ID");
      if (!ctx.ops.reviewPr) return toolError("PR review is not available in this mode");
      try {
        return okText(await ctx.ops.reviewPr({ pr, repo }));
      } catch (err) {
        return toolError(err instanceof Error ? err.message : String(err));
      }
    }
    throw invalidParams(`Unknown tool: ${name}`);
  }

  // Server mode tools: every repository/PR call enforces org scope + assertRepo/visibleRepos + forViewer.
  if (name === "codeotter_list_repos") {
    const requestedOrg = optString(rawArgs.org, "arguments.org", 200)?.trim() || "";
    try {
      const org = requestOrg(requestedOrg || ctx.org);
      if (ctx.org && requestedOrg && requestedOrg !== ctx.org) {
        return toolError("Organization is outside the active scope");
      }
      const all = await visibleRepos(ctx.viewer);
      const repos = org ? all.filter((r) => r.startsWith(`${org}/`)) : all;
      return okText({ org, repos });
    } catch (err) {
      return toolError(err instanceof Error ? err.message : String(err));
    }
  }

  if (name === "codeotter_review_next") {
    const requestedOrg = optString(rawArgs.org, "arguments.org", 200)?.trim() || "";
    try {
      const org = requestOrg(requestedOrg || ctx.org);
      if (ctx.org && requestedOrg && requestedOrg !== ctx.org) {
        return toolError("Organization is outside the active scope");
      }
      return okText(await reviewNext(org, ctx.viewer, reviewerParam(optString(rawArgs.reviewer, "arguments.reviewer", 200) || "")));
    } catch (err) {
      return toolError(err instanceof Error ? err.message : String(err));
    }
  }

  if (name === "codeotter_get_review") {
    const pr = optString(rawArgs.pr, "arguments.pr", 500)?.trim();
    if (!pr) throw invalidParams("Invalid params: 'arguments.pr' must be a non-empty string");
    const repoHint = optString(rawArgs.repo, "arguments.repo", 300)?.trim() || "";
    try {
      const { resolved } = await resolveScopedPr(pr, repoHint, ctx.org, ctx.viewer);
      const stored = await store.get(resolved.urlGuess);
      if (!stored) return toolError(`No stored review found for ${resolved.urlGuess}`);
      const shown = forViewer(stored, seesAll(ctx.viewer) ? null : await visibleRepos(ctx.viewer));
      return okText(withoutTranscript(shown));
    } catch (err) {
      return toolError(err instanceof Error ? err.message : String(err));
    }
  }

  if (name === "codeotter_review_pr") {
    const pr = optString(rawArgs.pr, "arguments.pr", 500)?.trim();
    if (!pr) throw invalidParams("Invalid params: 'arguments.pr' must be a non-empty string");
    const repoHint = optString(rawArgs.repo, "arguments.repo", 300)?.trim() || "";
    const force = optBool(rawArgs.force, "arguments.force") ?? false;
    try {
      const { repo } = await resolveScopedPr(pr, repoHint, ctx.org, ctx.viewer);
      const res = await score(pr, force, repoHint);
      const shown = forViewer(res, seesAll(ctx.viewer) ? null : await visibleRepos(ctx.viewer));
      return okText({ ...withoutTranscript(shown), agentPrompts: reviewPrompts(shown, repo) });
    } catch (err) {
      return toolError(err instanceof Error ? err.message : String(err));
    }
  }

  if (name === "codeotter_get_fix_prompts") {
    const pr = optString(rawArgs.pr, "arguments.pr", 500)?.trim();
    if (!pr) throw invalidParams("Invalid params: 'arguments.pr' must be a non-empty string");
    const repoHint = optString(rawArgs.repo, "arguments.repo", 300)?.trim() || "";
    try {
      const { resolved, repo } = await resolveScopedPr(pr, repoHint, ctx.org, ctx.viewer);
      const stored = await store.get(resolved.urlGuess);
      if (!stored) return toolError(`No stored review found for ${resolved.urlGuess}`);
      const shown = forViewer(stored, seesAll(ctx.viewer) ? null : await visibleRepos(ctx.viewer));
      return okText({ pr: shown.pr.url, repo: repoOf(shown.pr), prompts: reviewPrompts(shown, repo) });
    } catch (err) {
      return toolError(err instanceof Error ? err.message : String(err));
    }
  }

  if (name === "codeotter_get_learned_rules") {
    const repo = optString(rawArgs.repo, "arguments.repo", 300)?.trim();
    if (!repo) throw invalidParams("Invalid params: 'arguments.repo' must be a non-empty string");
    try {
      checkRepoScope(repo, ctx.org);
      await assertRepo(ctx.viewer, repo);
      const { rows } = await repoRules(repo);
      const texts = (...status: string[]) => rows.filter((r) => status.includes(r.status)).map((r) => r.text);
      return okText({ repo, rules: texts("active", "locked"), suggested: texts("suggested") });
    } catch (err) {
      return toolError(err instanceof Error ? err.message : String(err));
    }
  }

  throw invalidParams(`Unknown tool: ${name}`);
}

// Process one parsed JSON-RPC 2.0 message. Returns null for notifications (messages without an `id`).
export async function handleMcpMessage(raw: unknown, ctx: McpContext): Promise<JsonRpcResponse | null> {
  if (!isObj(raw)) {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: expected a JSON-RPC request object" } };
  }
  const hasId = Object.hasOwn(raw, "id") && raw.id !== undefined;
  const rawId = hasId ? raw.id : undefined;
  if (hasId && rawId !== null && typeof rawId !== "string" && typeof rawId !== "number") {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: 'id' must be a string, number or null" } };
  }
  const id: string | number | null = rawId === undefined ? null : (rawId as string | number | null);
  const method = raw.method;
  if (typeof method !== "string" || !method) {
    return hasId ? { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request: 'method' must be a non-empty string" } } : null;
  }
  const params = raw.params;

  // Notifications have no id and expect no response.
  if (!hasId) return null;

  try {
    if (method === "initialize") {
      const requestedVersion = isObj(params) ? params.protocolVersion : undefined;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: negotiateVersion(requestedVersion),
          capabilities: { tools: {}, prompts: {} },
          serverInfo: { name: "codeotter-mcp", version: VERSION },
          instructions: "CodeOtter reviews git diffs and pull requests with calibrated quality scores, blast radius analysis, outside-caller tracing, and pre-merge safety gates.",
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: toolsFor(ctx) } };
    }

    if (method === "tools/call") {
      if (!isObj(params) || typeof params.name !== "string" || !params.name) {
        return { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params: 'name' must be a non-empty string" } };
      }
      const result = await callTool(params.name, params.arguments, ctx);
      return { jsonrpc: "2.0", id, result };
    }

    if (method === "prompts/list") {
      return { jsonrpc: "2.0", id, result: { prompts: MCP_PROMPTS } };
    }

    if (method === "prompts/get") {
      if (!isObj(params) || typeof params.name !== "string" || !params.name) {
        return { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params: 'name' must be a non-empty string" } };
      }
      const rawPromptArgs = params.arguments === undefined ? {} : params.arguments;
      if (!isObj(rawPromptArgs)) {
        return { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params: 'arguments' must be an object" } };
      }
      const args: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawPromptArgs)) {
        if (v !== undefined && v !== null) args[k] = String(v);
      }
      return { jsonrpc: "2.0", id, result: promptMessages(params.name, args) };
    }

    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  } catch (err) {
    if (err instanceof RpcParamError) {
      return { jsonrpc: "2.0", id, error: { code: err.code, message: err.message } };
    }
    return { jsonrpc: "2.0", id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } };
  }
}
