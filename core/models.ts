// Model calls: System One (POST /v1/systemone) and language models (Anthropic Messages or OpenAI chat).
import { AsyncLocalStorage } from "node:async_hooks";
import { ENV_DEFAULTS, LOCAL, modelReady, PROVIDERS, S1_PROVIDERS } from "./providers.ts";
import { ensureSidecar } from "./local-models.ts";
import { refusesTemperature } from "./sampling.ts";
import { store } from "./store.ts";
import { guardedFetch } from "./outbound.ts";
import type { LocalModel } from "./local-models.ts";
import type { ModelSetting } from "./store.ts";

// System One: typed questions in, typed answers out (POST /v1/systemone with `state` + `questions`).
// `score` picks one of five `criteria` levels (answer.score 0..4); `noul` is a yes/no probability (answer.noul 0..1).
export type S1Question = { type: "score"; instructions: string; criteria: string[] } | { type: "noul"; instructions: string };
export type S1Questions = Record<string, S1Question>;
// Answers are model output: fields are read through Number() and checked, never trusted as typed.
export interface S1Answer { score?: unknown; noul?: unknown; [field: string]: unknown; }
export type S1Answers = Record<string, S1Answer>;
export type S1State = Record<string, unknown>;
export interface S1Config {
  provider: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  enabled: boolean;
  local?: LocalModel;
  contextChars?: number;
  signal?: AbortSignal; // optional caller abort, next to the request timeout
}
export interface LlmConfig {
  provider: string;
  api?: string; // "anthropic" | "openai" | "codereviewer"
  baseUrl: string;
  model: string;
  apiKey: string;
  local?: LocalModel;
  contextChars?: number;
  enabled?: boolean;
  source: "settings" | "env";
  temperature?: number;
  signal?: AbortSignal;
}

export const s1Config = async (): Promise<S1Config> => s1ConfigFrom((await store.getSetting("s1")) || {});
export function s1ConfigFrom(saved: ModelSetting): S1Config {
  const provider = saved.provider || (process.env.TYPESAFE_API_KEY ? "jev" : "none");
  const p = S1_PROVIDERS[provider];
  if (!p) return { provider: "none", model: "", baseUrl: "", apiKey: "", enabled: false };
  if (p.local) {
    const m = LOCAL[provider];
    return { provider, local: m, model: m.modelId, baseUrl: "", apiKey: "", contextChars: m.contextChars, enabled: modelReady(m) };
  }
  const apiKey = saved.apiKey || (p.keyEnv && process.env[p.keyEnv]) || "";
  const baseUrl = saved.baseUrl || p.baseUrl;
  return { provider, model: saved.model || p.models[0] || "", baseUrl, apiKey, contextChars: Number(saved.contextChars) || undefined, enabled: provider === "custom" ? !!baseUrl : !!apiKey };
}
// Model calls carry an optional caller abort signal on the config (c.signal) next to their timeout.
const withAbort = (signal: AbortSignal | undefined, ms: number): AbortSignal => (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms));
export async function askSystemOne(state: S1State, questions: S1Questions, c: S1Config, onChunk?: (answers: S1Answers) => void): Promise<S1Answers> {
  if (!c.enabled) throw new Error(c.local ? `${c.local.label} is not downloaded: open Settings / Local models` : "No System One model configured: open Settings");
  const base = c.local ? `http://127.0.0.1:${await ensureSidecar(c.local)}` : c.baseUrl.replace(/\/+$/, "");
  const max = onChunk ? Math.min(c.local?.maxQuestions || 2, 2) : c.local?.maxQuestions || 0;
  const keys = Object.keys(questions);
  if (max && keys.length > max) {
    // the runtime answers at most `max` questions per request; ask in chunks, merge, and stream partial answers
    const answers: S1Answers = {};
    for (let i = 0; i < keys.length; i += max) {
      const part = Object.fromEntries(keys.slice(i, i + max).map((k) => [k, questions[k]]));
      Object.assign(answers, await askSystemOne(state, part, c));
      onChunk?.(answers);
    }
    return answers;
  }
  const res = await guardedFetch(`s1:${c.provider}`, S1_PROVIDERS[c.provider]?.label || c.provider, `${base}/v1/systemone`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", ...(c.apiKey ? { authorization: `Bearer ${c.apiKey}` } : {}) },
    body: JSON.stringify({ model: c.model, state, questions }),
    signal: withAbort(c.signal, c.local ? 300000 : 60000),
  });
  if (!res.ok) throw new Error(`${S1_PROVIDERS[c.provider]?.label || c.provider} ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const ans = ((await res.json()) as { answers?: S1Answers }).answers || {};
  onChunk?.(ans);
  return ans;
}

export async function llmConfig(): Promise<LlmConfig> {
  const saved = (await store.getSetting("llm")) || {};
  const provider = saved.provider || ENV_DEFAULTS.provider;
  const p = PROVIDERS[provider] || PROVIDERS.custom;
  const isEnv = provider === ENV_DEFAULTS.provider;
  if (p.local) return { provider, api: p.local.api || "openai", local: p.local, baseUrl: "", model: p.local.modelId, apiKey: "", contextChars: p.local.contextChars, enabled: modelReady(p.local), source: "settings" };
  return {
    provider,
    api: p.api,
    baseUrl: saved.baseUrl || (isEnv ? ENV_DEFAULTS.baseUrl : p.baseUrl),
    model: saved.model || (isEnv ? ENV_DEFAULTS.model : p.models[0] || ""),
    apiKey: saved.apiKey || (p.keyEnv && process.env[p.keyEnv]) || (isEnv ? ENV_DEFAULTS.apiKey : ""),
    source: saved.provider ? "settings" : "env",
  };
}

// Token usage of the language model calls made inside metered(): input and output tokens as the provider reports them,
// and the provider's own cost in USD when it sends one (OpenRouter). A provider that reports nothing adds only a call.
export interface Usage { calls: number; input: number; output: number; cost: number | null }
const meter = new AsyncLocalStorage<Usage>();
export const newUsage = (): Usage => ({ calls: 0, input: 0, output: 0, cost: null });
export const metered = <T>(usage: Usage, fn: () => Promise<T>): Promise<T> => meter.run(usage, fn);
const tokens = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
// `u` is the response's usage object: untrusted, read field by field.
function addUsage(u: unknown, inKeys: string[], outKey: string) {
  const m = meter.getStore();
  if (!m) return;
  m.calls++;
  if (!u || typeof u !== "object") return;
  const o = u as Record<string, unknown>;
  m.input += inKeys.reduce((n, k) => n + tokens(o[k]), 0);
  m.output += tokens(o[outKey]);
  if (typeof o.cost === "number" && Number.isFinite(o.cost) && o.cost >= 0) m.cost = (m.cost || 0) + o.cost;
}

// One prompt in, text out. Anthropic uses the Messages API; everyone else is OpenAI chat/completions.
// <ask-model>
// A server that does not answer makes fetch reject with the bare "fetch failed"; the reason is on its cause (on a dual-stack host only in
// cause.errors). Name the address, the reason and the next step. Anything else (timeout, abort, URL error) passes through unchanged.
// The new error has no cause: the web reply would append it, "(fetch failed)", to the text.
function unreachable(e: unknown, label: string, base: string, provider: string): unknown {
  if (!(e instanceof Error) || e.message !== "fetch failed") return e;
  const cause = (typeof e.cause === "object" && e.cause ? e.cause : {}) as { code?: unknown; message?: unknown; errors?: unknown };
  const nested = Array.isArray(cause.errors) ? (cause.errors as { code?: unknown }[]).find((x) => typeof x?.code === "string" && x.code) : undefined;
  const code = typeof cause.code === "string" && cause.code ? cause.code : typeof nested?.code === "string" ? nested.code : "";
  // undici's own errors, except its connect timeout, mean the server was reached (no answer in time, or it closed the connection): keep fetch's error.
  if (code.startsWith("UND_ERR_") && code !== "UND_ERR_CONNECT_TIMEOUT") return e;
  const why = code === "ECONNREFUSED" ? "connection refused" : code === "ENOTFOUND" || code === "EAI_AGAIN" ? "host not found" : code || (typeof cause.message === "string" && cause.message) || "no response";
  const next = provider === "ollama" ? `Is Ollama running? Start it with "ollama serve", or check the address.` : /localhost|127\.0\.0\.1/.test(base) ? "Start the model server, or check the base URL." : "Check the base URL and the network connection.";
  return new Error(`Cannot connect to ${label} at ${base}: ${why}. ${next}`);
}
export async function askModel(prompt: string, c: LlmConfig): Promise<string> {
  if (!c.model) throw new Error("No model configured: open Settings");
  if (c.local && !c.enabled) throw new Error(`${c.local.label} is not downloaded: open Settings / Local models`);
  if (!c.local && !c.apiKey && !PROVIDERS[c.provider]?.noKey && !/localhost|127\.0\.0\.1/.test(c.baseUrl)) throw new Error(`No API key for ${PROVIDERS[c.provider]?.label || c.provider}: open Settings`);
  const base = c.local ? `http://127.0.0.1:${await ensureSidecar(c.local)}/v1` : c.baseUrl.replace(/\/+$/, "");
  const send = async (url: string, init: RequestInit): Promise<Response> => {
    try { return await guardedFetch(`llm:${c.provider}`, c.local?.label || PROVIDERS[c.provider]?.label || c.provider, url, init); } catch (e) { throw unreachable(e, c.local?.label || PROVIDERS[c.provider]?.label || c.provider, base, c.provider); }
  };
  if (c.api === "codereviewer") {
    // No chat endpoint: the test sends one hunk through /v1/review and reports the comment.
    const res = await send(`${base}/review`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hunks: [{ file: "src/math.js", diff: [" function add(a, b) {", "-  return a + b;", "+  return a - b;", " }", ""].join("\n") }] }), signal: AbortSignal.timeout(300000) });
    if (!res.ok) throw new Error(`CodeReviewer ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const { comments } = (await res.json()) as { comments?: { comment?: unknown }[] };
    return `OK: ${String(comments?.[0]?.comment || "").trim() || "(no comment)"}`;
  }
  if (c.api === "anthropic") {
    const res = await send(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": c.apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: c.model, max_tokens: 16000, ...(/^claude-(opus|sonnet|fable)-5/.test(c.model) ? { output_config: { effort: "high" } } : {}), messages: [{ role: "user", content: prompt }] }),
      signal: withAbort(c.signal, 600000),
    });
    if (!res.ok) throw new Error(`Anthropic ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const msg = (await res.json()) as { stop_reason?: string; stop_details?: { category?: string }; content?: unknown; usage?: unknown };
    addUsage(msg.usage, ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"], "output_tokens");
    if (msg.stop_reason === "refusal") throw new Error(`Anthropic declined the request (${msg.stop_details?.category || "refusal"})`);
    if (msg.stop_reason === "max_tokens") throw new Error("Anthropic response was cut off at max_tokens: the review is incomplete");
    if (!Array.isArray(msg.content)) throw new Error(`Anthropic returned no content: ${JSON.stringify(msg).slice(0, 300)}`);
    return (msg.content as { type?: string; text?: string }[]).filter((b) => b.type === "text").map((b) => b.text).join("");
  }
  // Claude 4 and later ids get the 16000-token output budget the Messages route uses. Claude 5, OpenAI GPT-5 and later, and o-series ids
  // refuse sampling parameters (HTTP 400), so refusesTemperature() ids get no temperature. Claude 3.x ids put the version first
  // (claude-3-5-sonnet), so they match neither test and keep the body they had.
  const claude4Plus = /(^|\/)claude-(opus|sonnet|haiku|fable)-\d/.test(c.model);
  const res = await send(`${base}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(c.apiKey ? { authorization: `Bearer ${c.apiKey}` } : {}) },
    body: JSON.stringify({ model: c.model, ...(claude4Plus ? { max_tokens: 16000 } : {}), ...(refusesTemperature(c.model) ? {} : { temperature: c.temperature ?? 0.2 }), messages: [{ role: "user", content: prompt }] }),
    // A model server on this machine (Ollama on a laptop or a CI runner) runs on the CPU like the bundled local models, so a long
    // diff can take minutes: give it their 900 s. Node's fetch still stops waiting for the response headers after 300 s (undici's
    // headersTimeout), so in practice such a call gets 5 minutes. A remote endpoint keeps 180 s.
    signal: withAbort(c.signal, c.local || /localhost|127\.0\.0\.1/.test(c.baseUrl) ? 900000 : 180000),
  });
  if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 300)}`);
  // Proxies and some local servers answer 200 with {error} or an empty choices list; show that instead of a TypeError.
  const body = (await res.json().catch(() => null)) as { choices?: { message?: { content?: unknown } }[]; error?: { message?: string } | string; usage?: unknown } | null;
  addUsage(body?.usage, ["prompt_tokens"], "completion_tokens");
  const text = body?.choices?.[0]?.message?.content;
  if (typeof text !== "string") throw new Error(`LLM returned no text: ${(body?.error && typeof body.error === "object" ? body.error.message : undefined) || body?.error || JSON.stringify(body ?? "").slice(0, 300)}`);
  return text.replace(/<think>[\s\S]*?<\/think>/g, "");
}

// </ask-model>
