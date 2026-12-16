import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { Badge } from "@/components/data-table";

// One block of the review agent's run, as core/agent.ts records Pi's events.
export type AgentEntry =
  | { type: "start"; model: string; tools: string[]; note?: string }
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool"; id: string; name: string; input: string; status: "writing" | "running" | "ok" | "error"; output: string; ms?: number }
  | { type: "end"; steps: number; error?: string };
export type AgentUpdate = { i: number; entry: AgentEntry } | { i: number; delta: string };

export function applyUpdate(entries: AgentEntry[], u: AgentUpdate): AgentEntry[] {
  const next = [...entries];
  if ("entry" in u) next[u.i] = u.entry;
  else {
    const e = next[u.i];
    if (e?.type === "text" || e?.type === "thinking") next[u.i] = { ...e, text: e.text + u.delta };
    else if (e?.type === "tool") next[u.i] = { ...e, input: e.input + u.delta };
  }
  return next;
}

// The running review's events. The server sends everything so far on each connection, so a reconnect starts over.
export function useAgentStream(url: string, running: boolean): AgentEntry[] {
  const [entries, setEntries] = useState<AgentEntry[]>([]);
  useEffect(() => setEntries([]), [url]);
  useEffect(() => {
    if (!running) return;
    const source = new EventSource(url);
    source.onopen = () => setEntries([]);
    source.onmessage = (e) => setEntries((prev) => applyUpdate(prev, JSON.parse(e.data as string) as AgentUpdate));
    source.addEventListener("done", () => source.close());
    return () => source.close();
  }, [url, running]);
  return entries;
}

const pretty = (json: string) => { try { return JSON.stringify(JSON.parse(json), null, 2); } catch { return json; } };
// read {"path":"a.ts","start":3} as a command line: read a.ts 3
const line = (json: string) => { try { return Object.values(JSON.parse(json) as Record<string, unknown>).map((v) => (typeof v === "object" ? JSON.stringify(v) : String(v))).join(" "); } catch { return json; } };
const seconds = (ms: number) => `${Math.round(ms / 100) / 10}s`;

export const transcriptText = (entries: AgentEntry[]): string =>
  entries.map((e) => {
    if (e.type === "start") return [e.model, `tools: ${e.tools.join(", ")}`, e.note].filter(Boolean).join("\n");
    if (e.type === "end") return e.error ? `error: ${e.error}` : `${e.steps} step(s)`;
    if (e.type === "tool") return `$ ${e.name} ${e.name === "submit_review" ? pretty(e.input) : line(e.input)}${e.output ? `\n${e.output}` : ""}`;
    return e.text;
  }).join("\n\n");

const Pre = ({ children, className = "" }: { children: string; className?: string }) => <pre className={`whitespace-pre-wrap break-words font-mono text-[12.5px] leading-relaxed ${className}`}>{children}</pre>;

function Entry({ e }: { e: AgentEntry }) {
  if (e.type === "start") return (
    <div className="font-mono text-xs text-neutral-400">
      <div>{e.model}</div>
      <div>tools: {e.tools.join(", ")}</div>
      {e.note ? <div className="text-amber-400">{e.note}</div> : null}
    </div>
  );
  if (e.type === "end") return <Pre className={e.error ? "text-red-400" : "text-neutral-500"}>{e.error || `${e.steps} step${e.steps === 1 ? "" : "s"}`}</Pre>;
  if (e.type === "text" || e.type === "thinking") return e.text.trim() ? <Pre className={e.type === "text" ? "text-neutral-200" : "italic text-neutral-500"}>{e.text.trim()}</Pre> : null;
  const submit = e.name === "submit_review";
  const busy = e.status === "writing" || e.status === "running";
  return (
    <details open={submit || e.status === "error"}>
      <summary className="cursor-pointer font-mono text-[12.5px] text-amber-400">
        <span>{e.name || "…"}</span>{" "}
        {submit ? null : <span className="break-all text-neutral-200">{line(e.input)}</span>}{" "}
        {busy ? <Loader2 aria-label="Running" className="inline size-3 animate-spin" /> : e.status === "error" ? <Badge tone="bad">Error</Badge> : null}
        {e.ms !== undefined && !submit ? <span className="text-neutral-500"> {seconds(e.ms)}</span> : null}
      </summary>
      {submit && e.input ? <Pre className="mt-1 text-neutral-300">{pretty(e.input)}</Pre> : null}
      {e.output && !(submit && e.status === "ok") ? <Pre className="mt-1 max-h-72 overflow-y-auto border-l border-neutral-700 pl-3 text-neutral-400">{e.output}</Pre> : null}
    </details>
  );
}

// What the review agent wrote and did, in order, as its terminal would show it.
export function AgentTranscript({ entries, running }: { entries: AgentEntry[]; running: boolean }) {
  return (
    <div className="space-y-3" aria-live="off">
      {entries.map((e, i) => (e ? <Entry key={i} e={e} /> : null))}
      {running && entries.at(-1)?.type !== "end" ? (
        <div className="flex items-center gap-2 font-mono text-xs text-neutral-400"><Loader2 className="size-3 animate-spin" />{entries.length ? null : "Collecting context"}</div>
      ) : null}
      {!running && !entries.length ? <div className="font-mono text-xs text-neutral-500">No transcript</div> : null}
    </div>
  );
}
