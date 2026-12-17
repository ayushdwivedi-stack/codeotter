// Pi on CodeOtter's providers, limits and errors.
import { createAssistantMessageEventStream, normalizeContext, parseJsonWithRepair } from "@earendil-works/pi-ai";
import type { Api, AssistantMessage, AssistantMessageEventStream, ClassifierContext, ClassifierModel, Model, SimpleStreamOptions, ToolCall, TranscriptContext } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { typesafeSystemOneApi } from "@earendil-works/pi-ai/api/typesafe-system-one.lazy";
import { PROVIDERS, S1_PROVIDERS } from "./providers.ts";
import { ensureSidecar } from "./local-models.ts";
import { refusesTemperature } from "./sampling.ts";
import { guardedFetch } from "./outbound.ts";
import type { LlmConfig, S1Answers, S1Config, S1Questions, S1State } from "./models.ts";

const headersFor = (apiKey: string): Record<string, string | null> => ({ "user-agent": "codeotter", ...(apiKey ? {} : { authorization: null }) });
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function unreachable(e: unknown, label: string, base: string, provider: string): unknown {
  if (!(e instanceof Error) || e.message !== "fetch failed") return e;
  const cause = (typeof e.cause === "object" && e.cause ? e.cause : {}) as { code?: unknown; message?: unknown; errors?: unknown };
  const nested = Array.isArray(cause.errors) ? (cause.errors as { code?: unknown }[]).find((x) => typeof x?.code === "string" && x.code) : undefined;
  const code = typeof cause.code === "string" && cause.code ? cause.code : typeof nested?.code === "string" ? nested.code : "";
  if (code.startsWith("UND_ERR_") && code !== "UND_ERR_CONNECT_TIMEOUT") return e;
  const why = code === "ECONNREFUSED" ? "connection refused" : code === "ENOTFOUND" || code === "EAI_AGAIN" ? "host not found" : code || (typeof cause.message === "string" && cause.message) || "no response";
  const next = provider === "ollama" ? `Is Ollama running? Start it with "ollama serve", or check the address.` : /localhost|127\.0\.0\.1/.test(base) ? "Start the model server, or check the base URL." : "Check the base URL and the network connection.";
  return new Error(`Cannot connect to ${label} at ${base}: ${why}. ${next}`);
}

async function asEventStream(res: Response): Promise<Response> {
  if (/event-stream/i.test(res.headers.get("content-type") || "")) return res;
  const raw = await res.text();
  const reply = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream" } });
  if (/^\s*(data|event|:)/.test(raw)) return reply(raw);
  let body: unknown = null;
  try { body = JSON.parse(raw); } catch {}
  const b = isRecord(body) ? body : {};
  const choice = Array.isArray(b.choices) && isRecord(b.choices[0]) ? b.choices[0] : {};
  const m = isRecord(choice.message) ? choice.message : {};
  const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
  if (typeof m.content !== "string" && !calls.length) {
    const detail = isRecord(b.error) ? b.error.message : b.error;
    throw new Error(`LLM returned no text: ${String(detail || JSON.stringify(body ?? "")).slice(0, 300)}`);
  }
  const chunk = { id: "reply", object: "chat.completion.chunk", choices: [{ index: 0, delta: { ...m, ...(calls.length ? { tool_calls: calls.map((x, index) => ({ ...(isRecord(x) ? x : {}), index })) } : {}) }, finish_reason: choice.finish_reason || (calls.length ? "tool_calls" : "stop") }], ...(b.usage ? { usage: b.usage } : {}) };
  return reply(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
}

interface Wire { fetch: typeof fetch; failure: () => unknown }
function wire(key: string, label: string, errorLabel: string, base: string, provider: string, timeoutMs: number, convert: (res: Response) => Promise<Response>, retryBody: (status: number, reply: string, body: string) => string = () => ""): Wire {
  let failure: unknown;
  const timeout = AbortSignal.timeout(timeoutMs);
  return {
    failure: () => failure ?? (timeout.aborted ? timeout.reason : undefined),
    fetch: async (input, init) => {
      failure = undefined;
      const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      try {
        const send = (body = init?.body) => guardedFetch(key, label, input instanceof Request ? input.url : input, { ...init, body, signal });
        let res = await send();
        if (res.ok) return await convert(res);
        let text = await res.text();
        const again = typeof init?.body === "string" ? retryBody(res.status, text, init.body) : "";
        if (again) {
          res = await send(again);
          if (res.ok) return await convert(res);
          text = await res.text();
        }
        failure = new Error(`${errorLabel} ${res.status}: ${text.slice(0, 300)}`);
        return new Response(text, { status: res.status, headers: res.headers });
      } catch (e) {
        failure = unreachable(e, label, base, provider);
        throw failure;
      }
    },
  };
}
const asError = (e: unknown, fallback: string): Error => (e instanceof Error ? e : new Error(String(e || fallback)));

export function assertModel(c: LlmConfig): void {
  if (!c.model) throw new Error("No model configured: open Settings");
  if (c.local && !c.enabled) throw new Error(`${c.local.label} is not downloaded: open Settings / Local models`);
  if (!c.local && !c.apiKey && !PROVIDERS[c.provider]?.noKey && !/localhost|127\.0\.0\.1/.test(c.baseUrl)) throw new Error(`No API key for ${PROVIDERS[c.provider]?.label || c.provider}: open Settings`);
}
const isLocalServer = (c: LlmConfig) => !!c.local || /localhost|127\.0\.0\.1/.test(c.baseUrl);
const CLAUDE_4_PLUS = /(^|\/)claude-(opus|sonnet|haiku|fable)-\d/;
const OUTPUT_TOKENS = 16000;
const LOCAL_OUTPUT_TOKENS = 3000;

function shapeRequest(payload: unknown, c: LlmConfig): unknown {
  if (!isRecord(payload)) return undefined;
  if (c.api === "anthropic") return { ...payload, ...(/^claude-(opus|sonnet|fable)-5/.test(c.model) ? { output_config: { effort: "high" } } : {}) };
  const { max_completion_tokens: _a, max_tokens: _b, store: _c, ...rest } = payload;
  if (Array.isArray(rest.messages)) rest.messages = rest.messages.map((m: unknown) => (isRecord(m) && Array.isArray(m.content) && m.content.every((p: unknown) => isRecord(p) && p.type === "text") ? { ...m, content: m.content.map((p: { text?: unknown }) => String(p.text ?? "")).join("\n") } : m));
  const max = CLAUDE_4_PLUS.test(c.model) ? OUTPUT_TOKENS : c.local ? LOCAL_OUTPUT_TOKENS : 0;
  return { ...rest, ...(max ? { max_tokens: max } : {}), ...(c.local ? { dry_multiplier: 0.8 } : {}) };
}

function withoutRefused(status: number, reply: string, body: string): string {
  if (status !== 400 && status !== 404 && status !== 422) return "";
  const payload: unknown = JSON.parse(body);
  if (!isRecord(payload)) return "";
  if (/stream_options/.test(reply) && payload.stream_options) { const { stream_options: _s, ...rest } = payload; return JSON.stringify(rest); }
  if (!/\btools?\b|tool[_ -]?(use|call|choice)/i.test(reply) || !payload.tools) return "";
  const { tools: _t, tool_choice: _c, parallel_tool_calls: _p, ...rest } = payload;
  return JSON.stringify(rest);
}

export interface ModelRun {
  model: Model<Api>;
  stream(context: TranscriptContext, options?: SimpleStreamOptions, retries?: number): Promise<AssistantMessageEventStream>;
  failure(): unknown;
}
export function modelRun(c: LlmConfig): ModelRun {
  const anthropic = c.api === "anthropic";
  const label = c.local?.label || PROVIDERS[c.provider]?.label || c.provider;
  const model: Model<Api> = {
    id: c.model, name: c.model, provider: c.provider, api: anthropic ? "anthropic-messages" : "openai-completions", baseUrl: "",
    reasoning: false, input: ["text"], cost: NO_COST, contextWindow: 0, maxTokens: OUTPUT_TOKENS,
  };
  const api = anthropic ? anthropicMessagesApi() : openAICompletionsApi();
  let last: Wire | undefined;
  return {
    model,
    failure: () => last?.failure(),
    async stream(context, options = {}, retries = 0) {
      const base = c.local ? `http://127.0.0.1:${await ensureSidecar(c.local)}/v1` : c.baseUrl.replace(/\/+$/, "");
      last = wire(`llm:${c.provider}`, label, anthropic ? "Anthropic" : "LLM", base, c.provider, anthropic ? 600000 : isLocalServer(c) ? 900000 : 180000, anthropic ? async (r) => r : asEventStream, withoutRefused);
      const signals = [options.signal, c.signal].filter((s): s is AbortSignal => !!s);
      return api.streamSimple({ ...model, baseUrl: base }, context, {
        ...options,
        ...(signals.length ? { signal: AbortSignal.any(signals) } : {}),
        apiKey: c.apiKey || "none",
        headers: headersFor(c.apiKey),
        ...(anthropic || refusesTemperature(c.model) ? {} : { temperature: c.temperature ?? 0.2 }),
        fetch: last.fetch,
        identity: { attribution: null },
        maxRetries: retries,
        onPayload: (payload) => shapeRequest(payload, c),
      });
    },
  };
}
export const withoutThinking = (text: string): string => text.replace(/<think>[\s\S]*?<\/think>/g, "");
export function answerError(m: AssistantMessage, run: Pick<ModelRun, "failure">, c: LlmConfig): Error | undefined {
  if (m.stopReason === "error" || m.stopReason === "aborted") return asError(run.failure() ?? (c.signal?.aborted ? c.signal.reason : undefined), m.errorMessage || `${c.provider}/${c.model} failed`);
  if (m.stopReason === "length") return new Error(`${c.provider}/${c.model} was cut off at its output limit: the answer is incomplete`);
  return undefined;
}
export async function complete(prompt: string, c: LlmConfig): Promise<AssistantMessage> {
  assertModel(c);
  const run = modelRun(c);
  const m = await (await run.stream(normalizeContext({ messages: [{ role: "user", content: prompt, timestamp: Date.now() }] }))).result();
  const error = answerError(m, run, c);
  if (error) throw error;
  if (!m.content.some((b) => b.type === "text" && b.text)) throw new Error(`${c.api === "anthropic" ? "Anthropic" : "LLM"} returned no text`);
  return m;
}

export function jsonObjects(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
    let depth = 0;
    let quoted = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (quoted) { if (ch === "\\") i++; else if (ch === '"') quoted = false; continue; }
      if (ch === '"') quoted = true;
      else if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) {
        try {
          const v: unknown = parseJsonWithRepair(text.slice(start, i + 1));
          if (isRecord(v)) { out.push(v); start = i; }
        } catch {}
        break;
      }
    }
  }
  return out;
}
export interface TextTools { names: string[]; final: string; finalKeys: string[] }
export function textToolCalls(text: string, t: TextTools): { name: string; arguments: Record<string, unknown> }[] {
  const calls: { name: string; arguments: Record<string, unknown> }[] = [];
  for (const o of jsonObjects(withoutThinking(text))) {
    const f = isRecord(o.function) ? o.function : o;
    let args: unknown = f.arguments ?? f.parameters;
    if (typeof args === "string") { try { args = JSON.parse(args); } catch {} }
    if (typeof f.name === "string" && t.names.includes(f.name) && isRecord(args)) calls.push({ name: f.name, arguments: args });
    else if (t.finalKeys.some((k) => k in o)) calls.push({ name: t.final, arguments: o });
  }
  return calls;
}
let textCallId = 0;
export function repairToolCalls(source: AssistantMessageEventStream, t: TextTools): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  void (async () => {
    for await (const e of source) {
      if (e.type !== "done" || e.message.content.some((b) => b.type === "toolCall")) { out.push(e); continue; }
      const text = e.message.content.map((b) => (b.type === "text" ? b.text : "")).join("");
      const calls = textToolCalls(text, t).map((call): ToolCall => ({ type: "toolCall", id: `text_${++textCallId}`, name: call.name, arguments: call.arguments as ToolCall["arguments"] }));
      if (!calls.length) { out.push(e); continue; }
      const message: AssistantMessage = { ...e.message, content: [...e.message.content.filter((b) => b.type !== "text"), ...calls], stopReason: "toolUse" };
      out.push({ type: "done", reason: "toolUse", message });
    }
    out.end();
  })();
  return out;
}

export async function classify(state: S1State, questions: S1Questions, c: S1Config): Promise<S1Answers> {
  const label = S1_PROVIDERS[c.provider]?.label || c.provider;
  const base = c.local ? `http://127.0.0.1:${await ensureSidecar(c.local)}` : c.baseUrl.replace(/\/+$/, "");
  let unanswered: string[] = [];
  const run = wire(`s1:${c.provider}`, label, label, base, c.provider, c.local ? 300000 : 60000, async (res) => {
    const body: unknown = await res.json();
    const raw = isRecord(body) && isRecord(body.answers) ? body.answers : {};
    unanswered = Object.keys(questions).filter((k) => !isRecord(raw[k]) || !Number.isFinite(Number((raw[k] as Record<string, unknown>)[questions[k].type] ?? NaN)));
    const answers = Object.fromEntries(Object.entries(questions).map(([k, q]) => {
      const a = isRecord(raw[k]) ? raw[k] : {};
      return [k, { ...a, type: q.type, [q.type]: Number(a[q.type]) || 0, confidence: Number(a.confidence) || 0 }];
    }));
    return Response.json({ ...(isRecord(body) ? body : {}), answers });
  });
  const model: ClassifierModel<"typesafe-system-one"> = { type: "classifier", id: c.model, name: c.model, api: "typesafe-system-one", provider: c.provider, baseUrl: `${base}/v1`, input: ["text"], cost: NO_COST, contextWindow: 0 };
  const ask = Object.fromEntries(Object.entries(questions).map(([k, q]) => [k, q.type === "noul" ? { ...q, type: "bool" } : q])) as ClassifierContext["questions"];
  const r = await typesafeSystemOneApi().classify(model, { state: state as ClassifierContext["state"], questions: ask }, {
    apiKey: c.apiKey || "none", headers: headersFor(c.apiKey),
    ...(c.signal ? { signal: c.signal } : {}), fetch: run.fetch, identity: { attribution: null }, maxRetries: 0,
  });
  if (r.stopReason !== "stop") throw asError(run.failure() ?? (c.signal?.aborted ? c.signal.reason : undefined), r.errorMessage || `${label} failed`);
  return Object.fromEntries(Object.entries(r.answers).filter(([k]) => !unanswered.includes(k)).map(([k, a]) => [k, a.type === "bool" ? { noul: a.probability } : a.type === "score" ? { score: a.score } : {}]));
}
