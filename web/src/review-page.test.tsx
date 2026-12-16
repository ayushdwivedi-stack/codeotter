import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ReviewPage } from "./review-page";

afterEach(() => vi.unstubAllGlobals());

it("replaces the running review with the finished one and its saved transcript", async () => {
  const url = "https://github.com/acme/api/pull/9";
  const pr = { number: 9, title: "Add arithmetic", url, body: "", author: { login: "dev" }, baseRefName: "main", headRefName: "fix", additions: 1, deletions: 0, changedFiles: 1, files: [{ path: "math.js", additions: 1, deletions: 0 }], commits: [] };
  const state = (summary: string) => ({ pr, blast: { score: 10, hotspots: [], areas: [] }, gates: [], review: { summary, verdict: "approve", scores: {}, findings: [], walkthrough: [] } });
  const replies = [
    { ...state(""), pending: { narrative: true, scores: true } },
    { ...state("Adds add()."), transcript: [{ type: "text", text: "Reading the change" }, { type: "end", steps: 1 }] },
  ];
  vi.stubGlobal("EventSource", class { addEventListener() {} close() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: string) => Response.json(String(input).startsWith("/api/score") ? (replies.length > 1 ? replies.shift() : replies[0]) : [])));
  render(<ReviewPage pr={url} repo="" force="" org="acme" forgeUrls={{}} onDone={() => {}} />);
  expect(await screen.findByText("Reviewing in progress…")).toBeInTheDocument();
  await waitFor(() => expect(screen.getByText("Adds add().")).toBeInTheDocument(), { timeout: 4000 });
  expect(screen.getByText("Reading the change")).toBeInTheDocument();
  expect(screen.queryByText("Reviewing in progress…")).toBeNull();
});
