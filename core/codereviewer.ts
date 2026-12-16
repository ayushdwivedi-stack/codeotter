// CodeReviewer as a model the review agent can run. It has no chat endpoint and no tools: the sidecar writes one comment
// per diff hunk. This adapter streams those comments and ends with the submit_review call any other model makes.
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { AssistantMessage, AssistantMessageEventStream, ToolCall } from "@earendil-works/pi-ai";
import { ensureSidecar } from "./local-models.ts";
import type { LocalModel } from "./local-models.ts";
import type { LlmConfig } from "./models.ts";

interface Hunk { file: string; diff: string; header?: string }
const BATCH = 4;
// The sidecar's comment for each hunk, "" where it has none.
export async function hunkComments(hunks: Hunk[], c: LlmConfig, signal?: AbortSignal): Promise<string[]> {
  const timeout = AbortSignal.timeout(900000);
  const res = await fetch(`http://127.0.0.1:${await ensureSidecar(c.local as LocalModel)}/v1/review`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hunks: hunks.map((h) => ({ file: h.file, diff: h.diff })) }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) throw new Error(`CodeReviewer ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const { comments } = (await res.json()) as { comments?: ({ index?: unknown; comment?: unknown } | null)[] };
  return hunks.map((_, i) => String((comments || []).find((x) => (x?.index ?? 0) === i)?.comment || "").trim());
}

export interface CodeReviewerInput { hunks: Required<Hunk>[]; learnings: string[] }
export function codeReviewerStream(c: LlmConfig, { hunks, learnings }: CodeReviewerInput, signal?: AbortSignal): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: "assistant", content: [], api: "codereviewer", provider: c.provider, model: c.model, stopReason: "toolUse", timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
  void (async () => {
    out.push({ type: "start", partial: message });
    try {
      const text = { type: "text" as const, text: "" };
      message.content.push(text);
      out.push({ type: "text_start", contentIndex: 0, partial: message });
      const seen = new Set<string>();
      const findings: ToolCall["arguments"][] = [];
      for (let start = 0; start < hunks.length; start += BATCH) {
        const batch = hunks.slice(start, start + BATCH);
        const comments = await hunkComments(batch, c, signal);
        for (const [i, h] of batch.entries()) {
          const comment = comments[i];
          const delta = `${h.file} ${h.header}\n${comment || "No comment"}\n\n`;
          text.text += delta;
          out.push({ type: "text_delta", contentIndex: 0, delta, partial: message });
          if (comment.length < 12 || seen.has(comment.toLowerCase())) continue;
          seen.add(comment.toLowerCase());
          const first = comment.split(/(?<=[.!?])\s/)[0];
          const title = first.length > 90 ? `${first.slice(0, 87)}…` : first;
          const dismissed = learnings.map((l) => l.toLowerCase()).some((rule) => rule.includes(title.toLowerCase().slice(0, 40)) || (rule.includes(`[${h.file.toLowerCase()}]`) && rule.includes(first.toLowerCase().slice(0, 24))));
          if (dismissed) continue;
          findings.push({
            file: h.file, title, detail: `${comment}\n\n${h.header}\n${h.diff.trim()}`,
            severity: /bug|wrong|incorrect|leak|crash|null|undefined|security|inject|unsafe|race|deadlock|error/i.test(comment) ? "medium" : "low",
          });
        }
      }
      out.push({ type: "text_end", contentIndex: 0, content: text.text, partial: message });
      const files = [...new Set(hunks.map((h) => h.file))];
      const call: ToolCall = {
        type: "toolCall", id: "submit", name: "submit_review",
        arguments: {
          summary: `CodeOtter reviewed ${hunks.length} diff hunks across ${files.length} changed files. Found ${findings.length} actionable observation(s).`,
          verdict: findings.length ? "comment" : "approve",
          findings,
          walkthrough: files.map((file) => ({ file, change: `${hunks.filter((h) => h.file === file).length} hunk(s) reviewed` })),
        },
      };
      message.content.push(call);
      out.push({ type: "toolcall_start", contentIndex: 1, partial: message });
      out.push({ type: "toolcall_end", contentIndex: 1, toolCall: call, partial: message });
      out.push({ type: "done", reason: "toolUse", message });
    } catch (e) {
      message.stopReason = signal?.aborted ? "aborted" : "error";
      message.errorMessage = e instanceof Error ? e.message : String(e);
      out.push({ type: "error", reason: message.stopReason, error: message });
    }
    out.end();
  })();
  return out;
}
