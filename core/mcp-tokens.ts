// Personal access tokens for MCP clients.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { PB_URL, store } from "./store.ts";
import { userView } from "./access.ts";
import type { SessionUser } from "./access.ts";

export interface McpToken { id: string; user: string; name: string; hash: string; hint: string; created: string; lastUsed?: string }

export const MCP_TOKEN_PREFIX = "cot_";
const TOKEN_RE = /^cot_[A-Za-z0-9_-]{43}$/;
export const NAME_MAX = 60;
export const TOKENS_PER_USER = 20;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const isMcpToken = (s: string | undefined): s is string => !!s && s.startsWith(MCP_TOKEN_PREFIX);

export const mcpTokens = async (): Promise<McpToken[]> => (await store.getSetting("mcpTokens")) || [];

export async function createMcpToken(user: SessionUser | null | undefined, rawName: unknown): Promise<{ token: string; row: McpToken }> {
  const name = String(rawName ?? "").trim().replace(/\s+/g, " ");
  if (!name) throw new Error("Name the connection");
  if (name.length > NAME_MAX) throw new Error(`Name is longer than ${NAME_MAX} characters`);
  if (PB_URL && !user) throw new Error("Sign in to create an MCP token");
  const owner = user?.id || "";
  const all = await mcpTokens();
  if (all.filter((t) => t.user === owner).length >= TOKENS_PER_USER) throw new Error(`At most ${TOKENS_PER_USER} tokens per account: revoke one first`);
  const token = MCP_TOKEN_PREFIX + randomBytes(32).toString("base64url");
  const row: McpToken = { id: randomBytes(8).toString("hex"), user: owner, name, hash: sha256(token), hint: token.slice(-4), created: new Date().toISOString() };
  await store.setSetting("mcpTokens", [...all, row]);
  return { token, row };
}

export async function revokeMcpToken(id: string, user: SessionUser | null | undefined, isOwner: boolean): Promise<McpToken> {
  const all = await mcpTokens();
  const hit = all.find((t) => t.id === id);
  if (!hit || (!isOwner && hit.user !== (user?.id || ""))) throw new Error("Unknown token");
  await store.setSetting("mcpTokens", all.filter((t) => t.id !== id));
  return hit;
}

export async function mcpTokenUser(token: string): Promise<SessionUser | null> {
  if (!TOKEN_RE.test(token)) return null;
  const hash = Buffer.from(sha256(token), "hex");
  const all = await mcpTokens();
  const hit = all.find((t) => { const h = Buffer.from(t.hash, "hex"); return h.length === hash.length && timingSafeEqual(h, hash); });
  if (!hit) return null;
  let user: SessionUser;
  if (PB_URL) {
    const rec = (await store.users()).find((u) => u.id === hit.user);
    if (!rec?.role) return null;
    user = { ...userView(rec), token: "" };
  } else {
    user = { id: "", name: "Owner", email: "", role: "owner", avatar: "", token: "" };
  }
  const now = Date.now();
  if (!hit.lastUsed || now - Date.parse(hit.lastUsed) > 3600e3) {
    const at = new Date(now).toISOString();
    await store.setSetting("mcpTokens", (await mcpTokens()).map((t) => (t.id === hit.id ? { ...t, lastUsed: at } : t))).catch(() => {});
  }
  return user;
}
