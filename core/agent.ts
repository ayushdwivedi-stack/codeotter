// The review agent: every review, whatever the model, is one Pi agent run with the same tools and the same event log.
// The tools read the reviewed commit and nothing else (no shell, no writes, no network); submit_review ends the run. A run
// that ends without an accepted submit_review fails the review.
import { Agent } from "@earendil-works/pi-agent-core";
import type { AgentEvent, AgentTool } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import { redact } from "./analyzers.ts";
import { answerError, assertModel, modelRun, repairToolCalls, withoutThinking } from "./pi.ts";
import { codeReviewerStream } from "./codereviewer.ts";
import type { CodeReviewerInput } from "./codereviewer.ts";
import { addUsage } from "./models.ts";
import type { LlmConfig } from "./models.ts";
import type { RepoFiles } from "./repo-files.ts";

// --- The event log ------------------------------------------------------------------------------------------------------
// Pi's events as the review page shows them, one entry per block: what the model wrote, each tool call, what it got back.
// Streams while the run goes on and is stored with the review.
export type AgentEntry =
  | { type: "start"; model: string; tools: string[]; note?: string }
  | { type: "text" | "thinking"; text: string }
  // `input` is the call's JSON as the model writes it, `output` what the tool answered
  | { type: "tool"; id: string; name: string; input: string; status: "writing" | "running" | "ok" | "error"; output: string; ms?: number }
  | { type: "end"; steps: number; error?: string };
// What a follower receives: an entry set at an index, or text appended to it (a tool entry's `input`).
export type AgentUpdate = { i: number; entry: AgentEntry } | { i: number; delta: string };
export interface AgentLog {
  entries: AgentEntry[];
  set(i: number, entry: AgentEntry): void;
  add(entry: AgentEntry): number;
  append(i: number, delta: string): void;
  follow(fn: (u: AgentUpdate) => void): () => void;
}
const KEEP = { text: 20000, input: 20000, output: 4000, entries: 300 };
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}\n… ${s.length - max} more characters` : s);
export function agentLog(): AgentLog {
  const followers = new Set<(u: AgentUpdate) => void>();
  const tell = (u: AgentUpdate) => { for (const fn of followers) { try { fn(u); } catch {} } };
  const entries: AgentEntry[] = [];
  return {
    entries,
    set(i, entry) { entries[i] = entry; tell({ i, entry }); },
    add(entry) { this.set(entries.length, entry); return entries.length - 1; },
    append(i, delta) {
      const e = entries[i];
      if (e.type === "text" || e.type === "thinking") entries[i] = { ...e, text: e.text + delta };
      else if (e.type === "tool") entries[i] = { ...e, input: e.input + delta };
      else return;
      tell({ i, delta });
    },
    follow(fn) { followers.add(fn); return () => followers.delete(fn); },
  };
}
// A viewer who cannot open every related repository sees the tool calls (they read the reviewed repository only) and not the
// model's own words, which may quote the others.
export const entryFor = (entry: AgentEntry, allRelated: boolean): AgentEntry =>
  allRelated ? entry
    : entry.type === "text" || entry.type === "thinking" ? { ...entry, text: "" }
    : entry.type === "tool" && (entry.name === "submit_review" || entry.status === "writing") ? { ...entry, input: "", output: "" }
    : entry;
// The same rule for a live update; null when there is nothing to send.
export const updateFor = (u: AgentUpdate, allRelated: boolean): AgentUpdate | null =>
  allRelated ? u : "entry" in u ? { i: u.i, entry: entryFor(u.entry, false) } : null;

// Pi's events into the log. Known secret values (gitleaks) are replaced in every finished entry; a value can be split over
// two deltas, so with any known the log takes finished entries only.
function record(log: AgentLog, secrets: string[]): (e: AgentEvent) => void {
  const hide = (s: string) => redact(s, secrets);
  let at = new Map<number, number>(); // content block of the message being written -> entry
  const writing = (block: number, entry: AgentEntry): number => {
    const known = at.get(block);
    if (known !== undefined) return known;
    const i = log.add(entry);
    at.set(block, i);
    return i;
  };
  const stream = (i: number, delta: string) => { if (!secrets.length) log.append(i, delta); };
  const toolEntry = (c: ToolCall): AgentEntry => ({ type: "tool", id: c.id, name: c.name, input: cut(hide(JSON.stringify(c.arguments)), KEEP.input), status: "running", output: "" });
  const find = (id: string) => log.entries.findLastIndex((x) => x.type === "tool" && x.id === id && x.status === "running");
  return (e) => {
    if (log.entries.length >= KEEP.entries) return;
    if (e.type === "message_start") at = new Map();
    else if (e.type === "message_update") {
      const u = e.assistantMessageEvent;
      if (u.type === "text_delta" || u.type === "thinking_delta") stream(writing(u.contentIndex, { type: u.type === "text_delta" ? "text" : "thinking", text: "" }), u.delta);
      else if (u.type === "toolcall_start" || u.type === "toolcall_delta") {
        const block = u.partial.content[u.contentIndex];
        const i = writing(u.contentIndex, { type: "tool", id: "", name: block?.type === "toolCall" ? block.name : "", input: "", status: "writing", output: "" });
        if (u.type === "toolcall_delta" && u.delta) stream(i, u.delta);
      }
    } else if (e.type === "message_end" && e.message.role === "assistant") {
      // the finished message replaces what was streamed (a call written as text becomes the call)
      e.message.content.forEach((b, block) => {
        const entry: AgentEntry | null = b.type === "toolCall" ? toolEntry(b)
          : b.type === "text" ? { type: "text", text: cut(hide(b.text), KEEP.text) }
          : b.redacted || !b.thinking ? null : { type: "thinking", text: cut(hide(b.thinking), KEEP.text) };
        if (!entry) return;
        const known = at.get(block);
        if (known === undefined) log.add(entry); else log.set(known, entry);
      });
    } else if (e.type === "tool_execution_end") {
      const i = find(e.toolCallId);
      const entry = log.entries[i];
      if (entry?.type !== "tool") return;
      const output = (e.result as { content?: { type: string; text?: string }[] }).content?.map((c) => c.text || "").join("\n") || "";
      log.set(i, { ...entry, status: e.isError ? "error" : "ok", output: cut(hide(output), KEEP.output), ...(e.durationMs === undefined ? {} : { ms: Math.round(e.durationMs) }) });
    }
  };
}

// --- Tools --------------------------------------------------------------------------------------------------------------
const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });
const object = (properties: Record<string, object>, required: string[]) => ({ type: "object", properties, required });
// `budget`: characters of file content one run may read.
function fileTools(files: RepoFiles, budget: number, perCall: number): AgentTool[] {
  let left = budget;
  const asked = new Set<string>();
  const tool = (name: string, description: string, parameters: object, run: (a: Record<string, unknown>) => Promise<string> | string): AgentTool => ({
    name, label: name, description, parameters,
    async execute(_id, params) {
      const call = `${name} ${JSON.stringify(params)}`;
      if (asked.has(call)) throw new Error("Same call as before: its answer is above. Call submit_review, or look at something else");
      asked.add(call);
      if (left <= 0) throw new Error("Reading budget used up: call submit_review with what you know");
      const out = cut(await run(params as Record<string, unknown>), Math.min(perCall, left));
      left -= out.length;
      return { content: [{ type: "text", text: out }], details: undefined };
    },
  });
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  return [
    tool("read", "Read a file of the reviewed commit, with line numbers.", object({ path: str("File path from the repository root"), start: int("First line"), end: int("Last line") }, ["path"]), (a) => files.read(text(a.path), Number(a.start) || 1, Number(a.end) || undefined)),
    tool("grep", "Search the reviewed commit with an extended regular expression. Returns path:line: text.", object({ pattern: str("Extended regular expression"), path: str("Limit to this file or directory") }, ["pattern"]), (a) => files.grep(text(a.pattern), text(a.path))),
    tool("list", "List a directory of the reviewed commit.", object({ path: str("Directory, empty for the root") }, []), (a) => files.list(text(a.path))),
  ];
}
const SEVERITIES = ["blocker", "major", "minor", "nit", "high", "medium", "low"];
export interface SubmitShape { scores: string[]; checks: { id: string; q: string }[]; rules: boolean }
// What Pi's own schema check sees: accept() has already checked and normalised the call, and tells the model what to fix
// better than a schema error (small models write a list as a JSON string, or a severity of their own).
const accepted = ({ scores, checks }: SubmitShape): Record<string, unknown> => ({
  summary: "", verdict: "comment", findings: [], walkthrough: [],
  ...(scores.length ? { scores: Object.fromEntries(scores.map((k) => [k, 0])) } : {}),
  ...(checks.length ? { checks: Object.fromEntries(checks.map((g) => [g.id, false])) } : {}),
});
function submitParameters({ scores, checks, rules }: SubmitShape): object {
  return object({
    summary: str("What changed and how it holds up"),
    verdict: { type: "string", enum: ["approve", "comment", "request_changes"] },
    ...(scores.length ? { scores: object(Object.fromEntries(scores.map((k) => [k, { type: "number", minimum: 0, maximum: 100 }])), scores) } : {}),
    findings: { type: "array", items: object({
      severity: { type: "string", enum: SEVERITIES }, file: str("Path"), line: int("Line in the new file"), title: str("Short title"), detail: str("The problem and the fix"), suggestion: str("Exact replacement code for the line"),
      ...(rules ? { rule: int("Number of the team learning this finding enforces") } : {}),
    }, ["severity", "file", "title", "detail"]) },
    walkthrough: { type: "array", items: object({ file: str("Path"), change: str("What changed in it") }, ["file", "change"]) },
    ...(checks.length ? { checks: object(Object.fromEntries(checks.map((g) => [g.id, { type: "boolean", description: g.q }])), checks.map((g) => g.id)) } : {}),
  }, ["summary", "verdict", "findings", "walkthrough"]);
}

// --- The run ------------------------------------------------------------------------------------------------------------
const STEPS = { hosted: 24, local: 8 };
const RUN_MS = 45 * 60e3;
const MAX_REFUSED = 3; // submit_review calls accept() turned down, or answers without any tool call
// CodeReviewer has no tool calls, and the smallest local model loses the diff among the files it reads (its catalog row says
// readsFiles: false): they review from the prompt, in the same run as every other model.
export const readsFiles = (c: LlmConfig): boolean => c.api !== "codereviewer" && c.local?.readsFiles !== false;
export interface AgentRun<T> {
  prompt: string;
  c: LlmConfig;
  submit: SubmitShape;
  accept: (args: Record<string, unknown>) => T; // throws what the model has to correct
  files?: RepoFiles | null;
  note?: string; // why there are no files to read
  log?: AgentLog | null;
  secrets?: string[];
  codereviewer: CodeReviewerInput; // what its adapter reads instead of the prompt
}
export async function runReviewAgent<T>({ prompt, c, submit, accept, files = null, note = "", log = null, secrets = [], codereviewer }: AgentRun<T>): Promise<T> {
  assertModel(c);
  const events = log || agentLog();
  const run = modelRun(c);
  const maxSteps = c.local ? STEPS.local : STEPS.hosted;
  let result: { value: T } | undefined;
  let refused = "";
  let refusals = 0;
  let steps = 0;
  const submitTool: AgentTool = {
    name: "submit_review", label: "submit_review", description: "Hand in the finished review. Call it once, last.", parameters: submitParameters(submit),
    prepareArguments(args) {
      try {
        result = { value: accept((args || {}) as Record<string, unknown>) };
      } catch (e) {
        refused = e instanceof Error ? e.message : String(e);
        refusals++;
        throw e;
      }
      return accepted(submit);
    },
    execute: async () => ({ content: [{ type: "text", text: "Review received" }], details: undefined, terminate: true }),
  };
  const tools = [...(files ? fileTools(files, c.contextChars ? Math.floor(c.contextChars * 0.2) : 400000, c.contextChars ? Math.floor(c.contextChars * 0.08) : 30000) : []), submitTool];
  const textTools = { names: tools.map((t) => t.name), final: submitTool.name, finalKeys: ["summary", "findings"] };
  const say = (text: string) => agent.steer({ role: "user", content: text, timestamp: Date.now() });

  const agent = new Agent({
    initialState: { model: run.model, tools },
    identity: { attribution: null },
    streamFn: async (_model, context, options) => c.api === "codereviewer"
      ? codeReviewerStream(c, codereviewer, options?.signal)
      : repairToolCalls(await run.stream(context, options, steps ? 2 : 0), textTools),
    beforeToolCall: async ({ toolCall, assistantMessage }) => {
      if (toolCall.name === submitTool.name) return undefined;
      if (steps >= maxSteps - 1) return { block: true, reason: "No steps left: call submit_review" };
      // a local model's context is small: stop reading while the answer still fits
      if (c.local?.contextTokens && assistantMessage.usage.totalTokens > c.local.contextTokens * 0.65) return { block: true, reason: "The context is nearly full: call submit_review with what you know" };
      return undefined;
    },
    finishTurn: ({ message }) => {
      steps++;
      if (message.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") return undefined;
      addUsage(message.usage);
      const called = message.content.some((b) => b.type === "toolCall");
      if (!called || message.stopReason === "length") refusals++;
      if (!called) {
        say("That was not a review. Call submit_review with the finished review.");
      }
      if (result || steps >= maxSteps || refusals >= MAX_REFUSED) return { action: "end" };
      if (steps === maxSteps - 1) say("This is your last step: call submit_review now.");
      return called ? undefined : { action: "continue" };
    },
  });
  agent.subscribe(record(events, secrets));
  // a call cut off by an error or a stop never ran
  const settle = () => events.entries.forEach((e, i) => { if (e.type === "tool" && (e.status === "writing" || e.status === "running")) events.set(i, { ...e, status: "error" }); });
  events.add({ type: "start", model: `${c.provider}/${c.model}`, tools: tools.map((t) => t.name), ...(note ? { note } : {}) });
  const limit = AbortSignal.timeout(RUN_MS);
  const stop = c.signal ? AbortSignal.any([c.signal, limit]) : limit;
  const abort = () => agent.abort();
  stop.addEventListener("abort", abort, { once: true });
  try {
    stop.throwIfAborted();
    await agent.prompt(prompt);
    if (result) { settle(); events.add({ type: "end", steps }); return result.value; }
    const last = agent.state.messages.findLast((m): m is AssistantMessage => m.role === "assistant");
    if (limit.aborted) throw new Error(`${c.provider}/${c.model} did not finish the review within ${RUN_MS / 60e3} minutes`);
    const failed = last && answerError(last, run, c);
    if (failed) throw failed;
    if (agent.state.errorMessage) throw new Error(agent.state.errorMessage);
    if (refused) throw new Error(refused);
    const said = withoutThinking(last?.content.map((b) => (b.type === "text" ? b.text : "")).join("") || "").trim();
    throw new Error(`${c.provider}/${c.model} did not submit a review in ${steps} step(s)${said ? `: ${said.slice(0, 200)}` : ""}`);
  } catch (e) {
    settle();
    events.add({ type: "end", steps, error: e instanceof Error ? e.message : String(e) });
    throw e;
  } finally {
    stop.removeEventListener("abort", abort);
  }
}
