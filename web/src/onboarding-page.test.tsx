import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OnboardingPage } from "./onboarding-page";

// Step 2, Cloud APIs: one System 1 box, one language model box whose providers come from the server.
const status = {
  completed: false, appUrl: "", hasPb: false, primaryProvider: "github", forges: {}, oauth: null, repos: [],
  s1: { provider: "none", model: "", baseUrl: "", hasKey: false },
  llm: { provider: "anthropic", model: "", baseUrl: "", hasKey: false },
  llmProviders: [{ id: "anthropic", label: "Anthropic" }, { id: "gemini", label: "Google Gemini" }, { id: "zeta", label: "Zeta Test" }, { id: "ollama", label: "Ollama (local)" }],
  localModels: { s1: [], llm: [] },
};

describe("Onboarding step 2 (Cloud APIs)", () => {
  afterEach(() => { vi.unstubAllGlobals(); window.history.replaceState(null, "", "/"); });
  it("shows one System 1 box and the server's language model providers", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(status)));
    window.history.replaceState(null, "", "/?step=2");
    const { container } = render(<OnboardingPage onComplete={() => {}} />);
    fireEvent.click(await screen.findByText("Cloud APIs (BYOK)"));
    expect(screen.getAllByText("System 1 Provider")).toHaveLength(1);
    expect(screen.getAllByText("Language Model (LLM) Provider")).toHaveLength(1);
    const selects = [...container.querySelectorAll("select")];
    expect(selects).toHaveLength(2);
    expect([...selects[1].options].map((o) => [o.value, o.textContent])).toEqual(status.llmProviders.map((p) => [p.id, p.label]));
    expect(screen.queryByText("Base URL")).toBeNull();
    fireEvent.change(selects[1], { target: { value: "ollama" } });
    expect(screen.getByText("Base URL")).toBeTruthy();
  });
});
