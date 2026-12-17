// The MCP endpoint.
import { Hono } from "hono";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { APP_URL } from "../config.ts";
import { gate as decide, requestOrg } from "../access.ts";
import { actorOf, withActor } from "../audit.ts";
import { parseDiff } from "../diff.ts";
import { isMcpToken, mcpTokenUser } from "../mcp-tokens.ts";
import { handleMcpMessage, MCP_PROTOCOL_VERSION, SUPPORTED_MCP_VERSIONS } from "../mcp.ts";
import type { JsonRpcResponse } from "../mcp.ts";
import { sameSite, session } from "./middleware.ts";
import type { Env } from "./middleware.ts";

export const mcpRoutes = new Hono<Env>();

function bearerOrSession(c: Context): string | undefined {
  const auth = c.req.header("authorization") || "";
  const m = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  return m ? m[1] : session(c);
}

const checkOrigin = createMiddleware(async (c, next) => {
  const origin = c.req.header("origin");
  if (origin) {
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      return c.json({ error: "Invalid Origin header" }, 403);
    }
    const allowedHosts = new Set<string>();
    const reqHost = c.req.header("x-forwarded-host") || c.req.header("host") || "";
    if (reqHost) allowedHosts.add(reqHost.split(",")[0].trim().toLowerCase());
    try { allowedHosts.add(new URL(APP_URL).host.toLowerCase()); } catch {}
    if (!allowedHosts.has(parsedOrigin.host.toLowerCase())) {
      return c.json({ error: "Cross-origin MCP request refused" }, 403);
    }
  }
  await next();
});

const mcpGate = createMiddleware<Env>(async (c, next) => {
  const token = bearerOrSession(c);
  if (isMcpToken(token)) {
    const user = await mcpTokenUser(token);
    if (!user || !user.role) return c.json({ error: "Invalid or revoked MCP token", login: false }, 401);
    c.set("viewer", { user, role: user.role, ok: true });
    return withActor(actorOf(user), next);
  }
  const g = await decide(token, "review");
  if (!g.ok) return c.json(g.refusal, 403);
  c.set("viewer", g);
  await withActor(actorOf(g.user), next);
});

mcpRoutes.use("*", sameSite);
mcpRoutes.use("*", checkOrigin);
mcpRoutes.use("*", bodyLimit({ maxSize: 1e6, onError: (c) => c.json({ error: "Request body too large" }, 413) }));

mcpRoutes.post("/", mcpGate, async (c) => {
  const org = requestOrg(c.req.query("org"));
  const headerVersion = c.req.header("mcp-protocol-version");
  const protocolVersion = headerVersion && SUPPORTED_MCP_VERSIONS.includes(headerVersion) ? headerVersion : MCP_PROTOCOL_VERSION;

  const rawText = await c.req.text();
  let payload: unknown;
  try {
    payload = rawText ? JSON.parse(rawText) : null;
  } catch {
    return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400, { "mcp-protocol-version": protocolVersion });
  }

  const reviewDiff = async (input: { diff: string; title?: string; body?: string; guide?: string | null }) => {
    const { reviewDiff: run } = await import("../server.ts");
    const files = parseDiff(input.diff).map((f) => {
      let additions = 0;
      let deletions = 0;
      for (const p of f.parts) {
        if (typeof p === "string") continue;
        for (const l of p.lines) {
          if (l.startsWith("+")) additions++;
          else if (l.startsWith("-")) deletions++;
        }
      }
      return { path: f.file, additions, deletions };
    });
    return run({ diff: input.diff, files, title: input.title, body: input.body, guide: input.guide ?? null });
  };
  const ctx = { mode: "server" as const, viewer: c.get("viewer"), org, reviewDiff };

  if (Array.isArray(payload)) {
    if (!payload.length) {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: empty batch" } }, 400, { "mcp-protocol-version": protocolVersion });
    }
    if (payload.length > 25) {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: batch too large (max 25)" } }, 400, { "mcp-protocol-version": protocolVersion });
    }
    const replies: JsonRpcResponse[] = [];
    for (const item of payload) {
      const reply = await handleMcpMessage(item, ctx);
      if (reply) replies.push(reply);
    }
    if (!replies.length) return c.body(null, 202, { "mcp-protocol-version": protocolVersion });
    return c.json(replies, 200, { "mcp-protocol-version": protocolVersion });
  }

  const reply = await handleMcpMessage(payload, ctx);
  if (!reply) return c.body(null, 202, { "mcp-protocol-version": protocolVersion });
  const negotiated =
    reply.result && typeof reply.result === "object" && "protocolVersion" in reply.result && typeof reply.result.protocolVersion === "string"
      ? reply.result.protocolVersion
      : protocolVersion;
  return c.json(reply, 200, { "mcp-protocol-version": negotiated });
});

mcpRoutes.all("/", (c) => c.json({ error: "POST only" }, 405, { allow: "POST" }));
