// Configured models, token metering and one-shot model calls.
import { AsyncLocalStorage } from "node:async_hooks";
import { ENV_DEFAULTS, LOCAL, modelReady, PROVIDERS, S1_PROVIDERS } from "./providers.ts";
import { store } from "./store.ts";
import { assertModel, classify, complete, withoutThinking } from "./pi.ts";
import { hunkComments } from "./codereviewer.ts";
import type { Usage as PiUsage } from "@earendil-works/pi-ai";
import type { LocalModel } from "./local-models.ts";
import type { ModelSetting } from "./store.ts";

export type S1Question = { type: "score"; instructions: string; criteria: string[] } | { type: "noul"; instructions: string };
export type S1Questions = Record<string, S1Question>;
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
  signal?: AbortSignal;
}
export interface LlmConfig {
  provider: string;
  api?: string;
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
export async function askSystemOne(state: S1State, questions: S1Questions, c: S1Config, onChunk?: (answers: S1Answers) => void): Promise<S1Answers> {
  if (!c.enabled) throw new Error(c.local ? `${c.local.label} is not downloaded: open Settings / Local models` : "No System One model configured: open Settings");
  const max = onChunk ? Math.min(c.local?.maxQuestions || 2, 2) : c.local?.maxQuestions || 0;
  const keys = Object.keys(questions);
  if (max && keys.length > max) {
    const answers: S1Answers = {};
    for (let i = 0; i < keys.length; i += max) {
      const part = Object.fromEntries(keys.slice(i, i + max).map((k) => [k, questions[k]]));
      Object.assign(answers, await askSystemOne(state, part, c));
      onChunk?.(answers);
    }
    return answers;
  }
  const ans = await classify(state, questions, c);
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

export interface Usage { calls: number; input: number; output: number; cost: number | null }
const meter = new AsyncLocalStorage<Usage>();
export const newUsage = (): Usage => ({ calls: 0, input: 0, output: 0, cost: null });
export const metered = <T>(usage: Usage, fn: () => Promise<T>): Promise<T> => meter.run(usage, fn);
const tokens = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
export function addUsage(u: PiUsage): void {
  const m = meter.getStore();
  if (!m) return;
  m.calls++;
  m.input += tokens(u.input) + tokens(u.cacheRead) + tokens(u.cacheWrite);
  m.output += tokens(u.output);
  if (u.cost.totalFromProvider) m.cost = (m.cost || 0) + u.cost.total;
}

export async function askModel(prompt: string, c: LlmConfig): Promise<string> {
  if (c.api === "codereviewer") {
    assertModel(c);
    const [comment] = await hunkComments([{ file: "src/math.js", diff: [" function add(a, b) {", "-  return a + b;", "+  return a - b;", " }", ""].join("\n") }], c);
    return `OK: ${comment || "(no comment)"}`;
  }
  const m = await complete(prompt, c);
  addUsage(m.usage);
  return withoutThinking(m.content.map((b) => (b.type === "text" ? b.text : "")).join(""));
}
