// MCP protocol (core/mcp.ts), Streamable HTTP (/mcp) auth/Origin/role/org guards, and Claude Code + Codex plugin manifests.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

type Rec = Record<string, unknown>;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("MCP protocol, Streamable HTTP route, and Claude/Codex plugin manifests", async (ctx) => {
  const home = mkdtempSync(join(tmpdir(), "codeotter-mcp-"));
  Object.assign(process.env, { CODEOTTER_HOME: home, PATH: dirname(process.execPath), REPO: "acme/api", CODEOTTER_UPDATE_CHECK: "0", PB_URL: "http://pb.test" });
  delete process.env.PR_SCORER_RECOVERY;

  const users: Rec[] = [
    { id: "u1", name: "Olive", role: "owner" },
    { id: "u3", name: "Dev", role: "developer" },
  ];
  const tokens: Record<string, string> = { "owner-token": "u1", "dev-token": "u3" };
  const settings: Record<string, unknown> = {
    repos: ["acme/api", "acme/secret", "other/web"],
    access: { u3: ["acme/api"] },
    repoSettings: {
      "acme/api": {
        learnings: ["Always validate input schemas"],
        review: { checks: [{ name: "API changelog", instructions: "Update changelog on API change", mode: "block" }] },
      },
      "acme/secret": {
        learnings: ["Never expose secret internals"],
      },
    },
  };
  const storedReviews: Rec[] = [
    {
      url: "https://github.com/acme/api/pull/7",
      data: {
        pr: { url: "https://github.com/acme/api/pull/7", number: 7, title: "Add rate limiter", author: { login: "dev" }, baseRefName: "main", headRefName: "feat/rl", changedFiles: 1, additions: 20, deletions: 2, files: [{ path: "src/rl.ts", additions: 20, deletions: 2 }] },
        blast: { score: 25, files: 1, lines: 22, dirs: 1, hotspots: [], testFiles: 0 },
        review: { summary: "Looks solid.", verdict: "comment", scores: { quality: 82, correctness_risk: 20, test_coverage: 50, readability: 90, pr_hygiene: 85 }, findings: [{ file: "src/rl.ts", line: 12, severity: "medium", title: "Missing upper bound", detail: "Cap bucket size." }], walkthrough: [] },
        gates: [{ id: "security", label: "Security", yes: 0.1, pass: true }],
        engines: { llm: "anthropic/claude", s1: null },
        model: "anthropic/claude",
        guide: "AGENTS.md",
        learnings: [],
        linkedIssues: [],
        gitHistory: { prCommits: [], baseCommits: [] },
        at: "2026-11-27T00:00:00Z",
      },
    },
    {
      url: "https://github.com/acme/secret/pull/9",
      data: {
        pr: { url: "https://github.com/acme/secret/pull/9", number: 9, title: "Rotate keys", author: { login: "ops" }, baseRefName: "main", headRefName: "ops/keys", changedFiles: 1, additions: 5, deletions: 5, files: [{ path: "keys.ts", additions: 5, deletions: 5 }] },
        blast: { score: 80, files: 1, lines: 10, dirs: 1, hotspots: ["crypto"], testFiles: 0 },
        review: { summary: "Sensitive change.", verdict: "request_changes", scores: { quality: 60, correctness_risk: 70, test_coverage: 40, readability: 70, pr_hygiene: 70 }, findings: [], walkthrough: [] },
        gates: [],
        engines: { llm: "anthropic/claude", s1: null },
        model: "anthropic/claude",
        guide: null,
        learnings: [],
        linkedIssues: [],
        gitHistory: { prCommits: [], baseCommits: [] },
        at: "2026-11-27T00:00:00Z",
      },
    },
  ];

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.origin !== "http://pb.test") throw new Error(`unexpected fetch ${url}`);
    const path = url.pathname.replace(/^\/api\//, "");
    const method = (init.method || "GET").toUpperCase();
    const auth = new Headers(init.headers).get("authorization") || "";
    if (path === "health") return Response.json({ code: 200 });
    if (path === "collections/_superusers/auth-with-password") return Response.json({ token: "su" });
    if (path === "collections/users/auth-refresh") {
      const u = users.find((x) => x.id === tokens[auth]);
      return u ? Response.json({ token: auth, record: u }) : Response.json({ message: "no" }, { status: 401 });
    }
    if (path === "collections/users/records") return Response.json({ items: users, totalItems: users.length, totalPages: 1 });
    if (path.startsWith("collections/settings/records") && (method === "POST" || method === "PATCH")) {
      const body = JSON.parse(String(init.body)) as { key: string; value: unknown };
      settings[body.key] = body.value;
      return Response.json({ id: body.key, ...body });
    }
    if (path === "collections/settings/records") {
      const filter = url.searchParams.get("filter") || "";
      const m = /^key="([^"]+)"$/.exec(filter);
      if (m) {
        const val = settings[m[1]];
        return Response.json({ items: val !== undefined ? [{ id: m[1], key: m[1], value: val }] : [], totalItems: val !== undefined ? 1 : 0 });
      }
      const items = Object.entries(settings).map(([key, value]) => ({ id: key, key, value }));
      return Response.json({ items, totalItems: items.length });
    }
    if (path === "collections/reviews/records") {
      const filter = url.searchParams.get("filter") || "";
      const m = /^url="([^"]+)"$/.exec(filter);
      const items = m ? storedReviews.filter((r) => r.url === m[1]) : storedReviews;
      return Response.json({ items, totalItems: items.length, totalPages: 1 });
    }
    throw new Error(`fake PocketBase has no ${method} ${path}`);
  };
  ctx.after(() => { globalThis.fetch = realFetch; delete process.env.PB_URL; rmSync(home, { recursive: true, force: true }); });

  const { app } = await import("../core/app.ts");
  const { handleMcpMessage } = await import("../core/mcp.ts");

  const rpc = (token: string, body: unknown, opts: { query?: string; headers?: Record<string, string> } = {}) =>
    app.request(`/mcp${opts.query || ""}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(opts.headers || {}),
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  // 1. Transport guards: method, cross-site, Origin, auth.
  {
    const getRes = await app.request("/mcp");
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.get("allow"), "POST");
    assert.equal((await app.request("/mcp", { method: "DELETE" })).status, 405);

    const crossSite = await rpc("owner-token", { jsonrpc: "2.0", id: 1, method: "ping" }, { headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(crossSite.status, 403);

    const badOrigin = await rpc("owner-token", { jsonrpc: "2.0", id: 1, method: "ping" }, { headers: { origin: "https://evil.example" } });
    assert.equal(badOrigin.status, 403);

    const sameOrigin = await rpc("owner-token", { jsonrpc: "2.0", id: 1, method: "ping" }, { headers: { origin: "http://localhost:4747", host: "localhost:4747" } });
    assert.equal(sameOrigin.status, 200);

    const anon = await rpc("", { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(anon.status, 403);
    assert.deepEqual(await anon.json(), { error: "Sign in to continue", login: true });

    const parseErr = await rpc("owner-token", "{broken json");
    assert.equal(parseErr.status, 400);
    assert.equal(((await parseErr.json()) as { error: { code: number } }).error.code, -32700);
  }
  ctx.diagnostic("Streamable HTTP /mcp enforces POST-only, Origin/cross-site protection, Bearer auth, and JSON parse errors");

  // 1b. MCP access tokens: act as their account on /mcp only; revoked or unknown tokens are refused.
  {
    const { createMcpToken, revokeMcpToken } = await import("../core/mcp-tokens.ts");
    const dev = { id: "u3", name: "Dev", email: "", role: "developer" as const, avatar: "", token: "" };
    const { token, row } = await createMcpToken(dev, "laptop");
    assert.match(token, /^cot_[A-Za-z0-9_-]{43}$/);
    assert.ok(!JSON.stringify(settings.mcpTokens).includes(token), "only the hash is stored");
    const ok = await rpc(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "codeotter_list_repos", arguments: {} } });
    assert.equal(ok.status, 200);
    const listed = JSON.stringify(await ok.json());
    assert.ok(listed.includes("acme/api") && !listed.includes("acme/secret"), "a developer token sees only assigned repositories");
    const api = await app.request("/api/settings/repos", { headers: { authorization: `Bearer ${token}`, cookie: `pr_auth=${token}` } });
    assert.equal(api.status, 403, "an MCP token is not a session");
    const page = await app.request("/api/settings/mcp", { headers: { cookie: "pr_auth=dev-token" } });
    assert.equal(page.status, 200, "developers reach their MCP connections page");
    assert.ok(JSON.stringify(await page.json()).includes("laptop"));
    await assert.rejects(revokeMcpToken(row.id, { ...dev, id: "u9" }, false), /Unknown token/, "others cannot revoke");
    await revokeMcpToken(row.id, dev, false);
    assert.equal((await rpc(token, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401, "revoked token refused");
    assert.equal((await rpc(`cot_${"x".repeat(43)}`, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401);
  }
  ctx.diagnostic("MCP access tokens: scoped to their account, /mcp only, revocable");

  // 2. Initialize, protocol negotiation, notifications, prompts, and tools/list.
  {
    const init = await rpc("owner-token", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
    assert.equal(init.status, 200);
    assert.equal(init.headers.get("mcp-protocol-version"), "2025-11-25");
    const initBody = (await init.json()) as { result: { protocolVersion: string; serverInfo: { name: string }; capabilities: { tools: unknown; prompts: unknown } } };
    assert.equal(initBody.result.protocolVersion, "2025-11-25");
    assert.equal(initBody.result.serverInfo.name, "codeotter-mcp");
    assert.ok(initBody.result.capabilities.tools);
    assert.ok(initBody.result.capabilities.prompts);

    const notif = await rpc("owner-token", { jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(notif.status, 202);

    const tools = (await (await rpc("owner-token", { jsonrpc: "2.0", id: 2, method: "tools/list" })).json()) as { result: { tools: { name: string }[] } };
    assert.deepEqual(tools.result.tools.map((t) => t.name), [
      "codeotter_review_diff",
      "codeotter_get_gates",
      "codeotter_list_repos",
      "codeotter_review_next",
      "codeotter_get_review",
      "codeotter_review_pr",
      "codeotter_get_fix_prompts",
      "codeotter_get_learned_rules",
    ]);

    const prompt = (await (await rpc("owner-token", { jsonrpc: "2.0", id: 3, method: "prompts/get", params: { name: "fix-findings", arguments: { pr: "7" } } })).json()) as { result: { messages: { content: { text: string } }[] } };
    assert.match(prompt.result.messages[0].content.text, /pull request 7/);
  }
  ctx.diagnostic("MCP initialize negotiation, 202 notifications, tools/list, and prompts/get work over /mcp");

  // 3. Organization scoping and developer repository isolation.
  {
    const ownerRepos = (await (await rpc("owner-token", { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "codeotter_list_repos", arguments: {} } }, { query: "?org=acme" })).json()) as { result: { content: { text: string }[] } };
    assert.deepEqual(JSON.parse(ownerRepos.result.content[0].text), { org: "acme", repos: ["acme/api", "acme/secret"] });

    const devRepos = (await (await rpc("dev-token", { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "codeotter_list_repos", arguments: {} } }, { query: "?org=acme" })).json()) as { result: { content: { text: string }[] } };
    assert.deepEqual(JSON.parse(devRepos.result.content[0].text), { org: "acme", repos: ["acme/api"] });

    // Developer can read assigned repo's review, fix prompts, learned rules, and custom checks.
    const devReview = (await (await rpc("dev-token", { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "codeotter_get_review", arguments: { pr: "https://github.com/acme/api/pull/7" } } }, { query: "?org=acme" })).json()) as { result: { isError?: boolean; content: { text: string }[] } };
    assert.equal(devReview.result.isError, undefined);
    assert.equal(JSON.parse(devReview.result.content[0].text).pr.number, 7);

    const devPrompts = (await (await rpc("dev-token", { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "codeotter_get_fix_prompts", arguments: { pr: "https://github.com/acme/api/pull/7" } } }, { query: "?org=acme" })).json()) as { result: { isError?: boolean; content: { text: string }[] } };
    assert.equal(devPrompts.result.isError, undefined);
    assert.match(JSON.parse(devPrompts.result.content[0].text).prompts.all, /Missing upper bound/);

    const devRules = (await (await rpc("dev-token", { jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "codeotter_get_learned_rules", arguments: { repo: "acme/api" } } }, { query: "?org=acme" })).json()) as { result: { isError?: boolean; content: { text: string }[] } };
    assert.deepEqual(JSON.parse(devRules.result.content[0].text), { repo: "acme/api", rules: ["Always validate input schemas"], suggested: [] });

    const rule = (text: string, status: string) => ({ text, status, source: "model", fixed: 0, ignored: 0, dismissed: 0, up: 0, down: 0, evidence: [], support: 2, at: "" });
    settings["learned:acme/api"] = { signals: [], rules: { a: rule("Do not flag magic numbers in tests", "suggested"), b: rule("Old rule", "off"), c: rule("Refused rule", "rejected") } };
    const withDraft = (await (await rpc("dev-token", { jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "codeotter_get_learned_rules", arguments: { repo: "acme/api" } } }, { query: "?org=acme" })).json()) as { result: { content: { text: string }[] } };
    assert.deepEqual(JSON.parse(withDraft.result.content[0].text), { repo: "acme/api", rules: ["Always validate input schemas"], suggested: ["Do not flag magic numbers in tests"] }, "suggested apart from active; off and rejected left out");

    const devGates = (await (await rpc("dev-token", { jsonrpc: "2.0", id: 15, method: "tools/call", params: { name: "codeotter_get_gates", arguments: { repo: "acme/api" } } }, { query: "?org=acme" })).json()) as { result: { isError?: boolean; content: { text: string }[] } };
    assert.equal(JSON.parse(devGates.result.content[0].text).customChecks[0].label, "API changelog");

    // Developer is refused unassigned repo across every repo/PR tool.
    for (const [name, args] of [
      ["codeotter_get_review", { pr: "https://github.com/acme/secret/pull/9" }],
      ["codeotter_get_fix_prompts", { pr: "https://github.com/acme/secret/pull/9" }],
      ["codeotter_get_learned_rules", { repo: "acme/secret" }],
      ["codeotter_get_gates", { repo: "acme/secret" }],
    ] as const) {
      const denied = (await (await rpc("dev-token", { jsonrpc: "2.0", id: 16, method: "tools/call", params: { name, arguments: args } }, { query: "?org=acme" })).json()) as { result: { isError?: boolean; content: { text: string }[] } };
      assert.equal(denied.result.isError, true, `${name} refused for unassigned repo`);
      assert.match(denied.result.content[0].text, /not assigned/);
    }

    // Cross-org requests are refused.
    const crossOrg = (await (await rpc("owner-token", { jsonrpc: "2.0", id: 17, method: "tools/call", params: { name: "codeotter_list_repos", arguments: { org: "other" } } }, { query: "?org=acme" })).json()) as { result: { isError?: boolean; content: { text: string }[] } };
    assert.equal(crossOrg.result.isError, true);
    assert.match(crossOrg.result.content[0].text, /outside the active scope/);
  }
  ctx.diagnostic("Server MCP tools enforce organization scope and per-developer repository access");

  // 4. Local MCP dispatch & parameter validation.
  {
    const localCtx = {
      mode: "local" as const,
      ops: {
        reviewDiff: async () => ({ ok: true }),
        reviewLocal: async (input: { staged?: boolean }) => ({ mode: input.staged ? "staged" : "working" }),
        blastRadius: async () => ({ empty: false, blast: { files: 1, lines: 5, dirs: 1, hotspots: ["auth"], testFiles: 0 } }),
        checkGates: async (input: { minScore?: number }) => ({ passed: true, minScore: input.minScore ?? 60 }),
        reviewPr: async (input: { pr: string }) => ({ pr: input.pr }),
      },
    };
    const blast = await handleMcpMessage({ jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "codeotter_blast_radius", arguments: { base: "main" } } }, localCtx);
    assert.equal(JSON.parse(((blast?.result as { content: { text: string }[] }).content[0]).text).blast.hotspots[0], "auth");

    const badPr = await handleMcpMessage({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "codeotter_review_pr", arguments: { pr: "https://evil.example/a/b/pull/1" } } }, localCtx);
    assert.equal(badPr?.error?.code, -32602, "untrusted PR host rejected");

    const badMin = await handleMcpMessage({ jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "codeotter_check_gates", arguments: { minScore: 999 } } }, localCtx);
    assert.equal(badMin?.error?.code, -32602, "out-of-range minScore rejected");
  }
  ctx.diagnostic("Local MCP tool dispatch validates PR URLs and numeric bounds");

  // 5. MCP Registry + Claude Code & Codex plugin manifests integrity.
  {
    const readJson = (rel: string) => JSON.parse(readFileSync(join(ROOT, rel), "utf8")) as Rec;
    const serverJson = readJson("server.json");
    assert.equal(serverJson.name, "io.github.dharmeshgurnani/codeotter");
    assert.ok((serverJson.description as string).length <= 100, "server.json description is at most 100 characters (the MCP Registry limit)");
    assert.ok(Array.isArray(serverJson.packages) && serverJson.packages.length > 0);

    // The registry reads `mcpName` from the published npm tarball to verify ownership, needs the npm package at the
    // listed version, and rejects localhost or private-network remotes.
    const packageJson = readJson("package.json");
    assert.equal(packageJson.mcpName, serverJson.name, "package.json mcpName matches the registry name");
    const [npmPackage] = serverJson.packages as Rec[];
    assert.equal(npmPackage.identifier, packageJson.name);
    assert.equal(npmPackage.version, packageJson.version, "server.json package version matches package.json");
    assert.equal(serverJson.version, packageJson.version, "server.json version matches package.json");
    for (const remote of (serverJson.remotes ?? []) as { url: string }[]) {
      const { protocol, hostname } = new URL(remote.url);
      assert.equal(protocol, "https:", `remote ${remote.url} uses https`);
      assert.doesNotMatch(hostname, /^(localhost|127\.|0\.0\.0\.0$|10\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1?\]$)|\.local(host)?$/, `remote ${remote.url} is publicly reachable`);
    }

    for (const rel of [".claude-plugin/marketplace.json", ".agents/plugins/marketplace.json"]) {
      const m = readJson(rel);
      const plugins = m.plugins as { name: string; source: string }[];
      assert.equal(plugins[0].name, "codeotter");
      assert.ok(existsSync(join(ROOT, plugins[0].source)), `${rel} source exists`);
    }

    const claudePlugin = readJson("plugins/codeotter/.claude-plugin/plugin.json");
    const codexPlugin = readJson("plugins/codeotter/.codex-plugin/plugin.json");
    assert.equal(claudePlugin.name, "codeotter");
    assert.equal(codexPlugin.name, "codeotter");
    // Claude Code passes a bare ${NAME} through literally when the variable is unset: env values come from userConfig, as ${user_config.KEY}.
    const mcpEnvMap = (readJson("plugins/codeotter/.mcp.json").mcpServers as Record<string, { env: Record<string, string> }>).codeotter.env;
    for (const [name, value] of Object.entries(mcpEnvMap)) assert.doesNotMatch(value, /\$\{[A-Z0-9_]+\}/, `.mcp.json ${name} is not a bare \${NAME}`);

    // The plugin ships no hook. Claude Code loads hooks/hooks.json by default, so the file must be gone, not only unlisted.
    for (const rel of ["plugins/codeotter/hooks/hooks.json", "plugins/codeotter/scripts/pre-pr-gate.mjs"]) {
      assert.ok(!existsSync(join(ROOT, rel)), `plugin ships no hook file: ${rel}`);
    }
    assert.ok(!("hooks" in claudePlugin), "plugin.json declares no hooks");

    for (const rel of [
      "plugins/codeotter/.mcp.json",
      "plugins/codeotter/agents/codeotter-reviewer.md",
      "plugins/codeotter/commands/review.md",
      "plugins/codeotter/commands/gates.md",
      "plugins/codeotter/commands/blast-radius.md",
      "plugins/codeotter/commands/fix.md",
      "plugins/codeotter/skills/codeotter-review/SKILL.md",
      "plugins/codeotter/skills/codeotter-gates/SKILL.md",
      "plugins/codeotter/skills/codeotter-fix/SKILL.md",
    ]) {
      assert.ok(existsSync(join(ROOT, rel)), `plugin asset exists: ${rel}`);
    }

    for (const skill of ["codeotter-review", "codeotter-gates", "codeotter-fix"]) {
      const md = readFileSync(join(ROOT, `plugins/codeotter/skills/${skill}/SKILL.md`), "utf8");
      assert.match(md, new RegExp(`^---\\nname: ${skill}\\ndescription:`));
    }
  }
  ctx.diagnostic("server.json, Claude Code & Codex plugin manifests, skills, commands, and agent verified; no hook shipped");
});
