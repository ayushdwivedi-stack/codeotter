// Streamed replies as the providers send them, for tests that stub fetch.
const events = (list: { event?: string; data: unknown }[]): Response =>
  new Response(list.map(({ event, data }) => `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });

// Anthropic's Messages stream with one text block.
export function anthropicStream(text: string, usage: Record<string, number> = { input_tokens: 1, output_tokens: 1 }, stopReason = "end_turn"): Response {
  const list: Record<string, unknown>[] = [
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude", content: [], stop_reason: null, usage: { ...usage, output_tokens: 0 } } },
    ...(text ? [{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }, { type: "content_block_stop", index: 0 }] : []),
    { type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: usage.output_tokens } },
    { type: "message_stop" },
  ];
  return events(list.map((data) => ({ event: String(data.type), data })));
}

// An OpenAI-compatible stream: text in pieces, then tool calls.
export function openAiStream(pieces: string[], calls: { name: string; arguments: unknown }[] = []): Response {
  const chunk = (delta: unknown, finish: string | null = null) => ({ data: { id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] } });
  return events([
    ...pieces.map((content) => chunk({ role: "assistant", content })),
    ...calls.map((call, index) => chunk({ tool_calls: [{ index, id: `call_${index}_${call.name}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] })),
    chunk({}, calls.length ? "tool_calls" : "stop"),
    { data: "[DONE]" },
  ]);
}
