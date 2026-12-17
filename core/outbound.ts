// Rate limits and circuit breaker for outbound calls.
export interface Limit {
  minGapMs: number;
  failures: number;
  coolMs: number;
  maxWaitMs: number;
}
export const DEFAULT_LIMIT: Limit = { minGapMs: 0, failures: 5, coolMs: 30_000, maxWaitMs: 60_000 };
const LIMITS: Record<string, Partial<Limit>> = {};

export type Outcome = "ok" | "fail" | "none" | number;

interface State {
  next: number;
  fails: number;
  openUntil: number;
  probing: boolean;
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
const cancelled = (e: unknown): Outcome => (e instanceof Error && e.name === "AbortError" ? "none" : "fail");

/** Runs `call` under the limits and circuit breaker of `key`. */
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

/** Epoch milliseconds to hold calls until, or 0. */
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

export function guardedFetch(key: string, label: string, url: string | URL, init?: RequestInit): Promise<Response> {
  return guarded(key, label, () => fetch(url, init), judgeResponse);
}
