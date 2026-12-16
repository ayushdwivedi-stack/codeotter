import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentTranscript, applyUpdate, transcriptText, useAgentStream, type AgentEntry } from "./agent-transcript";

const run: AgentEntry[] = [
  { type: "start", model: "ollama/qwen", tools: ["read", "submit_review"], note: "Repository files unavailable: no git" },
  { type: "text", text: "<img src=x onerror=alert(1)> looking" },
  { type: "tool", id: "1", name: "read", input: '{"path":"src/a.ts","start":3}', status: "ok", output: "3\tconst a = 1;", ms: 120 },
  { type: "tool", id: "2", name: "grep", input: '{"pattern":"("}', status: "error", output: "bad pattern" },
  { type: "end", steps: 2, error: "did not submit a review" },
];

describe("AgentTranscript", () => {
  it("shows every entry as text, never as markup", () => {
    const { container } = render(<AgentTranscript entries={run} running={false} />);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("ollama/qwen")).toBeInTheDocument();
    expect(screen.getByText("Repository files unavailable: no git")).toBeInTheDocument();
    expect(screen.getByText("src/a.ts 3")).toBeInTheDocument();
    expect(screen.getByText("bad pattern")).toBeInTheDocument();
    expect(screen.getByText("did not submit a review")).toBeInTheDocument();
    expect(transcriptText(run)).toContain("$ read src/a.ts 3\n3\tconst a = 1;");
  });
  it("says when a review has no transcript", () => {
    render(<AgentTranscript entries={[]} running={false} />);
    expect(screen.getByText("No transcript")).toBeInTheDocument();
  });
});

describe("applyUpdate", () => {
  it("sets entries and appends to them", () => {
    let e = applyUpdate([], { i: 0, entry: { type: "text", text: "a" } });
    e = applyUpdate(e, { i: 0, delta: "b" });
    e = applyUpdate(e, { i: 1, entry: { type: "tool", id: "", name: "read", input: "", status: "writing", output: "" } });
    e = applyUpdate(e, { i: 1, delta: '{"p' });
    expect(e).toEqual([{ type: "text", text: "ab" }, { type: "tool", id: "", name: "read", input: '{"p', status: "writing", output: "" }]);
  });
});

class FakeSource {
  static last: FakeSource;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  done = () => {};
  closed = false;
  constructor() { FakeSource.last = this; }
  addEventListener(_: string, fn: () => void) { this.done = fn; }
  close() { this.closed = true; }
}
function Live({ running }: { running: boolean }) {
  return <AgentTranscript entries={useAgentStream("/api/review-stream?pr=1", running)} running={running} />;
}

describe("useAgentStream", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("follows the stream, starts over on a reconnect and closes on done", () => {
    vi.stubGlobal("EventSource", FakeSource);
    render(<Live running />);
    const s = FakeSource.last;
    const text = (t: string) => act(() => { s.onopen?.(); s.onmessage?.({ data: JSON.stringify({ i: 0, entry: { type: "text", text: t } }) }); });
    text("first");
    expect(screen.getByText("first")).toBeInTheDocument();
    act(() => s.onmessage?.({ data: JSON.stringify({ i: 0, delta: " more" }) }));
    expect(screen.getByText("first more")).toBeInTheDocument();
    text("again");
    expect(screen.queryByText("first more")).toBeNull();
    act(() => s.done());
    expect(s.closed).toBe(true);
    expect(screen.getByText("again")).toBeInTheDocument();
  });
});
