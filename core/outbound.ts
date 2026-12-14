// Per-service guard for calls to git servers, model providers and issue trackers: request spacing, the service's own
// rate-limit answers, and a circuit breaker. Every outbound call names a service key:
//   github                     GitHub REST and the gh CLI
//   <forge kind>:<origin>      gitea:https://git.example.com, gitlab:https://gitlab.com, bitbucket:..., azure:...
//   llm:<provider>             the language model provider (anthropic, openai, ollama, custom, a local model id...)
//   s1:<provider>              the System One provider
//   tracker:<host>             Jira or Linear
// Limits come from LIMITS[key], else LIMITS[<family>] (the part before the first ":"), else DEFAULT_LIMIT. Add a row to
// LIMITS to limit a service; nothing else changes.
//
// Per key:
// - spacing: request starts are at least `minGapMs` apart (0: no spacing);
// - pause: an answer with Retry-After (403, 429, 503), or a rate-limit remaining count of 0 with a reset time, holds later
//   calls until then;
// - breaker: `failures` service failures in a row (5xx, 429 without Retry-After, network error, time-out) open it; calls
//   then fail at once for `coolMs`, after which one call is let through and its outcome closes or reopens it. Any other
//   answer, a 404 included, means the service is up and resets the count.
// A call that would wait longer than `maxWaitMs` fails at once instead; the queue retries reviews later.

export interface Limit {
  minGapMs: number;
  failures: number;
  coolMs: number;
  maxWaitMs: number;
}
export const DEFAULT_LIMIT: Limit = { minGapMs: 0, failures: 5, coolMs: 30_000, maxWaitMs: 60_000 };
// Per-service overrides, by full key or by family.
const LIMITS: Record<string, Partial<Limit>> = {};

// "ok": the service answered. "fail": a service failure. "none": says nothing about the service (the caller cancelled).
// A number: ok, but hold calls until that time (epoch ms).
export type Outcome = "ok" | "fail" | "none" | number;

interface State {
  next: number; // earliest start for the next call (spacing and pauses)
  fails: number;
  openUntil: number; // 0: closed
  probing: boolean; // half-open: one call is out
}
let states = new Map<string, State>();

export function setLimit(key: string, limit: Partial<Limit> | null): void {
  if (limit) LIMITS[key] = limit;
  else delete LIMITS[key];
}
export function resetOutbound(): void {
  states = new Map();
}
export function limitFor(key: string): Limit {
  return { ...DEFAULT_LIMIT, ...LIMITS[key.split(":")[0]], ...LIMITS[key] };
}
const stateOf = (key: string): State => {
  let s = states.get(key);
  if (!s) states.set(key, (s = { next: 0, fails: 0, openUntil: 0, probing: false }));
  return s;
};
const secs = (ms: number) => Math.max(1, Math.ceil(ms / 1000));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
// A caller's cancel (AbortError) says nothing about the service; anything else thrown (network error, time-out) is a failure.
const cancelled = (e: unknown): Outcome => (e instanceof Error && e.name === "AbortError" ? "none" : "fail");

// Run `call` under the key's limits. `judge` classifies a value the call returned; a thrown error is a service failure
// unless `judgeError` says otherwise.
export async function guarded<T>(key: string, label: string, call: () => Promise<T>, judge: (v: T) => Outcome = () => "ok", judgeError: (e: unknown) => Outcome = cancelled): Promise<T> {
  const lim = limitFor(key);
  const s = stateOf(key);
  const now = Date.now();
  let probe = false;
  if (s.openUntil) {
    if (now < s.openUntil || s.probing) throw new Error(`${label} is failing (${s.fails} errors in a row): calls paused, try again in ${secs(Math.max(s.openUntil - now, 1000))} s`);
    s.probing = probe = true;
  }
  const start = Math.max(now, s.next);
  if (start - now > lim.maxWaitMs) {
    if (probe) s.probing = false;
    throw new Error(`${label} rate limit: try again in ${secs(start - now)} s`);
  }
  // only spacing moves `next` forward here; with none, a pause is the only thing that can hold the key
  if (lim.minGapMs) s.next = start + lim.minGapMs;
  if (start > now) await sleep(start - now);
  let v: T;
  try {
    v = await call();
  } catch (e) {
    record(s, lim, judgeError(e), probe);
    throw e;
  }
  record(s, lim, judge(v), probe);
  return v;
}
function record(s: State, lim: Limit, outcome: Outcome, probe: boolean): void {
  if (probe) s.probing = false;
  if (outcome === "none") return;
  if (outcome === "fail") {
    s.fails++;
    if (probe || s.fails >= lim.failures) s.openUntil = Date.now() + lim.coolMs;
    return;
  }
  s.fails = 0;
  s.openUntil = 0;
  if (typeof outcome === "number") s.next = Math.max(s.next, outcome);
}

// Retry-After (seconds or an HTTP date), else a rate-limit remaining count of 0 with its reset (epoch seconds, as GitHub
// and GitLab send, or seconds from now), as an epoch-ms time; 0 when the answer sets no pause.
export function pauseUntil(res: Response, now = Date.now()): number {
  const after = res.headers.get("retry-after");
  if (after && [403, 429, 503].includes(res.status)) {
    const n = Number(after);
    const t = Number.isFinite(n) ? now + n * 1000 : Date.parse(after);
    if (Number.isFinite(t) && t > now) return t;
  }
  const remaining = res.headers.get("x-ratelimit-remaining") ?? res.headers.get("ratelimit-remaining");
  const reset = Number(res.headers.get("x-ratelimit-reset") ?? res.headers.get("ratelimit-reset"));
  if (remaining === "0" && Number.isFinite(reset) && reset > 0) {
    const t = reset > 1e9 ? reset * 1000 : now + reset * 1000;
    if (t > now) return t;
  }
  return 0;
}
export function judgeResponse(res: Response): Outcome {
  const pause = pauseUntil(res);
  if (pause) return pause;
  return res.status >= 500 || res.status === 429 ? "fail" : "ok";
}

// fetch under the key's limits.
export function guardedFetch(key: string, label: string, url: string | URL, init?: RequestInit): Promise<Response> {
  return guarded(key, label, () => fetch(url, init), judgeResponse);
}
