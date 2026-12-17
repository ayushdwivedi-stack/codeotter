// The saved MCP connection.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type McpConnection = { url: string; token: string; org: string };
export type ProbeResult = { server: string; version: string; tools: number };

export const connectionFile = () => process.env.CODEOTTER_CONNECTION_FILE || join(homedir(), ".codeotter", "connection.json");
const ORG_RE = /^[\w.~-]+$/;
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

export function mcpEndpoint(rawUrl: string, org: string | null = null): string {
  let u: URL;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid CodeOtter server URL: ${rawUrl}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("CodeOtter server URL must use http:// or https://");
  const basePath = u.pathname.replace(/\/+$/, "");
  u.pathname = basePath.endsWith("/mcp") ? basePath : `${basePath}/mcp`;
  u.search = "";
  u.hash = "";
  if (org) u.searchParams.set("org", org);
  return u.toString();
}

export function serverUrl(rawUrl: string): string {
  const u = new URL(mcpEndpoint(rawUrl));
  u.pathname = u.pathname.replace(/\/mcp$/, "") || "/";
  return u.toString().replace(/\/+$/, "");
}

export function readConnection(): McpConnection | null {
  const file = connectionFile();
  if (!existsSync(file)) return null;
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
  if (!isObj(raw) || typeof raw.url !== "string" || !raw.url) return null;
  return { url: raw.url, token: typeof raw.token === "string" ? raw.token : "", org: typeof raw.org === "string" ? raw.org : "" };
}

export function saveConnection(conn: McpConnection): McpConnection {
  const clean = { url: serverUrl(conn.url), token: conn.token.trim(), org: conn.org.trim() };
  if (clean.org && !ORG_RE.test(clean.org)) throw new Error(`Invalid organization: ${clean.org}`);
  const file = connectionFile();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(clean, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch {}
  return clean;
}

export function clearConnection(): boolean {
  const file = connectionFile();
  if (!existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
}

export function mcpEnv(name: string): string {
  const value = (process.env[name] || "").trim();
  return value.startsWith("${") && value.endsWith("}") ? "" : value;
}

export function remoteTarget(flags: { url?: string | null; org?: string | null } = {}): { endpoint: string; token: string } | null {
  const saved = readConnection();
  const url = (flags.url || mcpEnv("CODEOTTER_URL")).trim() || saved?.url || "";
  if (!url) return null;
  const org = flags.org || mcpEnv("CODEOTTER_ORG") || saved?.org || null;
  const token = mcpEnv("CODEOTTER_TOKEN") || saved?.token || "";
  return { endpoint: mcpEndpoint(url, org), token };
}

async function rpc(endpoint: string, token: string, id: number, method: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<unknown> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }), redirect: "error", signal: signal || AbortSignal.timeout(15000) });
  const body = await res.text();
  let data: unknown = null;
  try { data = body ? JSON.parse(body) : null; } catch {}
  if (!res.ok) {
    const msg = isObj(data) && typeof data.error === "string" ? data.error : body.slice(0, 200) || res.statusText;
    throw new Error(res.status === 401 || res.status === 403 ? `Refused (${res.status}): ${msg}` : `Server answered ${res.status}: ${msg}`);
  }
  if (!isObj(data)) throw new Error("Not an MCP server: unexpected reply");
  if (isObj(data.error)) throw new Error(`MCP error: ${String(data.error.message || "unknown")}`);
  return data.result;
}

export async function probeConnection(conn: McpConnection, signal?: AbortSignal): Promise<ProbeResult> {
  const endpoint = mcpEndpoint(conn.url, conn.org || null);
  const init = await rpc(endpoint, conn.token, 1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "codeotter-cli", version: "1" } }, signal);
  const info = isObj(init) && isObj(init.serverInfo) ? init.serverInfo : {};
  const tools = await rpc(endpoint, conn.token, 2, "tools/list", {}, signal);
  return { server: String(info.name || "unknown"), version: String(info.version || ""), tools: isObj(tools) && Array.isArray(tools.tools) ? tools.tools.length : 0 };
}

export const maskToken = (token: string) => (token ? `${token.slice(0, 4)}…${token.slice(-4)}` : "none");

export const clientCommands = () => [
  "claude mcp add codeotter -- codeotter mcp",
  "codex mcp add codeotter -- codeotter mcp",
];
