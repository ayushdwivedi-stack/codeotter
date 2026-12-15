import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within, waitFor } from "@testing-library/react";
import { JsonForm, applyChange, type Section } from "./json-form";

const section: Section = {
  id: "llm",
  title: "Model provider",
  fields: [
    { key: "provider", label: "Provider", type: "select", options: [{ value: "openai", label: "OpenAI" }, { value: "anthropic", label: "Anthropic" }], },
    { key: "model", label: "Model", type: "text", defaultBy: { field: "provider", map: { openai: "gpt-5", anthropic: "claude-sonnet-5-5" } } },
    { key: "postScores", label: "Post scores", type: "checkbox", text: "Post scores on the PR" },
  ],
  actions: [{ id: "save", label: "Save" }],
};

describe("applyChange", () => {
  it("fills dependent defaults when the driving field changes", () => {
    const next = applyChange(section, { provider: "openai", model: "gpt-5" }, "provider", "anthropic");
    expect(next).toEqual({ provider: "anthropic", model: "claude-sonnet-5-5" });
  });

  it("leaves unrelated fields alone", () => {
    expect(applyChange(section, { provider: "openai", model: "custom" }, "postScores", true)).toEqual({ provider: "openai", model: "custom", postScores: true });
  });
});

describe("JsonForm", () => {
  const values = { llm: { provider: "openai", model: "gpt-5", postScores: false } };

  it("renders labels and controls from server JSON", () => {
    render(<JsonForm sections={[section]} values={values} saved={values} busy="" onChange={() => {}} onAction={() => {}} />);
    expect(screen.getByText("Model provider")).toBeInTheDocument();
    expect(screen.getByLabelText("Model")).toHaveValue("gpt-5");
    expect(screen.getByLabelText("Post scores on the PR")).not.toBeChecked();
  });

  it("reports edits through onChange with knock-on defaults applied", () => {
    const onChange = vi.fn();
    render(<JsonForm sections={[section]} values={values} saved={values} busy="" onChange={onChange} onAction={() => {}} />);
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "gpt-5-mini" } });
    expect(onChange).toHaveBeenCalledWith("llm", { provider: "openai", model: "gpt-5-mini", postScores: false });
  });

  it("enables Save only when values differ from saved, then fires the action", () => {
    const onAction = vi.fn();
    const { rerender } = render(<JsonForm sections={[section]} values={values} saved={values} busy="" onChange={() => {}} onAction={onAction} />);
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    rerender(<JsonForm sections={[section]} values={{ llm: { ...values.llm, model: "gpt-5-mini" } }} saved={values} busy="" onChange={() => {}} onAction={onAction} />);
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    expect(onAction).toHaveBeenCalledWith("llm", "save");
  });

  it("draws a table from columns and rows, with badge cells and row actions", () => {
    const table: Section = { id: "providers", title: "Git providers", fields: [{ key: "rows", label: "Providers", type: "table", columns: [{ key: "name", label: "Provider" }, { key: "signIn", label: "Sign-in" }] }] };
    const rows = [{ id: "gitea", label: "Gitea", cells: { name: "Gitea", signIn: { text: "Enabled", tone: "ok" as const } }, actions: [{ id: "testgitea", label: "Test" }] }];
    const onAction = vi.fn();
    render(<JsonForm sections={[table]} values={{ providers: { rows } }} saved={{ providers: { rows } }} busy="" onChange={() => {}} onAction={onAction} />);
    expect(screen.getByRole("columnheader", { name: "Sign-in" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "Enabled" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    expect(onAction).toHaveBeenCalledWith("providers", "testgitea", "gitea");
  });

  it("moves a slider one step per wheel notch, within its bounds", () => {
    const range: Section = { id: "repo", title: "Review", fields: [{ key: "maxFindings", label: "Max findings", type: "range", min: 3, max: 12, step: 1 }] };
    const onChange = vi.fn();
    const { rerender } = render(<JsonForm sections={[range]} values={{ repo: { maxFindings: 8 } }} saved={{}} busy="" onChange={onChange} onAction={() => {}} />);
    const slider = screen.getByLabelText("Max findings");
    fireEvent.wheel(slider, { deltaY: -100 });
    expect(onChange).toHaveBeenLastCalledWith("repo", { maxFindings: 9 });
    fireEvent.wheel(slider, { deltaY: 100 });
    expect(onChange).toHaveBeenLastCalledWith("repo", { maxFindings: 7 });
    onChange.mockClear();
    rerender(<JsonForm sections={[range]} values={{ repo: { maxFindings: 12 } }} saved={{}} busy="" onChange={onChange} onAction={() => {}} />);
    fireEvent.wheel(screen.getByLabelText("Max findings"), { deltaY: -100 });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("while a row action runs, that button spins and every row control is locked", () => {
    const table: Section = { id: "providers", title: "Git providers", fields: [{ key: "rows", label: "Providers", type: "table", columns: [{ key: "name", label: "Provider" }] }] };
    const rows = [
      { id: "gitea", label: "Gitea", cells: { name: "Gitea" }, actions: [{ id: "testgitea", label: "Test" }] },
      { id: "forgejo", label: "Forgejo", cells: { name: "Forgejo" }, actions: [{ id: "testforgejo", label: "Test" }] },
    ];
    render(<JsonForm sections={[table]} values={{ providers: { rows } }} saved={{ providers: { rows } }} busy="providers:testgitea:gitea" onChange={() => {}} onAction={() => {}} />);
    const [gitea, forgejo] = screen.getAllByRole("button", { name: "Test" });
    expect(gitea).toBeDisabled();
    expect(gitea).toHaveAttribute("aria-busy", "true");
    expect(forgejo).toBeDisabled();
    expect(forgejo).not.toHaveAttribute("aria-busy");
  });

  it("saves a row at once when its toggle is turned off, marking only that row", () => {
    const table: Section = { id: "signin", title: "Sign-in", fields: [{ key: "rows", label: "Providers", type: "table", columns: [{ key: "name", label: "Provider" }] }] };
    const rows = [
      { id: "github", label: "GitHub", cells: { name: "GitHub" }, toggle: true },
      { id: "gitea", label: "Gitea", cells: { name: "Gitea" }, toggle: true },
    ];
    const onAction = vi.fn();
    render(<JsonForm sections={[table]} values={{ signin: { rows } }} saved={{ signin: { rows } }} busy="" onChange={() => {}} onAction={onAction} />);
    fireEvent.click(screen.getByRole("switch", { name: "Gitea" }));
    const posted = onAction.mock.calls[0][3].rows;
    expect(onAction.mock.calls[0].slice(0, 2)).toEqual(["signin", "save"]);
    expect(posted.find((r: { id: string }) => r.id === "gitea")).toMatchObject({ toggle: false, edited: true });
    expect(posted.find((r: { id: string }) => r.id === "github")).toMatchObject({ toggle: true, edited: false });
  });

  it("edits a toggled-on row from its gear, keeping it on; the gear is disabled while the row is off", () => {
    const table: Section = { id: "signin", title: "Sign-in", fields: [{ key: "rows", label: "Providers", type: "table", columns: [{ key: "name", label: "Provider" }] }] };
    const settings = { fields: [{ key: "require", label: "Require SSO", type: "checkbox" as const }], values: { require: false } };
    const rows = [
      { id: "sso", label: "SSO", cells: { name: "SSO" }, toggle: true, settings },
      { id: "gitea", label: "Gitea", cells: { name: "Gitea" }, toggle: false, settings },
    ];
    const onAction = vi.fn();
    render(<JsonForm sections={[table]} values={{ signin: { rows } }} saved={{ signin: { rows } }} busy="" onChange={() => {}} onAction={onAction} />);
    expect(screen.getByRole("button", { name: "Settings for Gitea" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Settings for SSO" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("switch"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const posted = onAction.mock.calls[0][3].rows;
    expect(posted.find((r: { id: string }) => r.id === "sso")).toMatchObject({ toggle: true, edited: true, settings: { values: { require: true } } });
    expect(posted.find((r: { id: string }) => r.id === "gitea")).toMatchObject({ toggle: false, edited: false });
  });

  it("draws a multiselect as checkboxes and reports the checked values in option order", () => {
    const invite: Section = {
      id: "invite",
      title: "Invite",
      fields: [
        { key: "role", label: "Role", type: "select", options: [{ value: "developer", label: "developer" }, { value: "admin", label: "admin" }] },
        { key: "repos", label: "Repositories", type: "multiselect", options: [{ value: "acme/api", label: "acme/api" }, { value: "acme/web", label: "acme/web" }, { value: "gitea~acme/ops", label: "acme/ops · Gitea" }], hideWhen: { field: "role", in: ["admin"] } },
      ],
    };
    const onChange = vi.fn();
    const vals = { invite: { role: "developer", repos: ["gitea~acme/ops"] } };
    const { rerender } = render(<JsonForm sections={[invite]} values={vals} saved={vals} busy="" onChange={onChange} onAction={() => {}} />);
    expect(screen.getByRole("group", { name: "Repositories" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "acme/ops · Gitea" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "acme/api" })).not.toBeChecked();
    fireEvent.click(screen.getByRole("checkbox", { name: "acme/api" }));
    expect(onChange).toHaveBeenLastCalledWith("invite", { role: "developer", repos: ["acme/api", "gitea~acme/ops"] });
    fireEvent.click(screen.getByRole("checkbox", { name: "acme/ops · Gitea" }));
    expect(onChange).toHaveBeenLastCalledWith("invite", { role: "developer", repos: [] });
    rerender(<JsonForm sections={[invite]} values={{ invite: { role: "admin", repos: [] } }} saved={vals} busy="" onChange={onChange} onAction={() => {}} />);
    expect(screen.queryByRole("group", { name: "Repositories" })).not.toBeInTheDocument();
  });

  it("edits repeatable rows: a control per sub-field, remove per row, Add appends a blank row", () => {
    const repo: Section = {
      id: "repo",
      title: "Review",
      fields: [{
        key: "checks",
        label: "Pre-merge checks",
        type: "rows",
        fields: [
          { key: "name", label: "Name", type: "text" },
          { key: "mode", label: "Mode", type: "select", options: [{ value: "warn", label: "Warn" }, { value: "block", label: "Block" }] },
        ],
      }],
    };
    const onChange = vi.fn();
    const vals = { repo: { checks: [{ name: "Changelog", mode: "block" }] } };
    render(<JsonForm sections={[repo]} values={vals} saved={vals} busy="" onChange={onChange} onAction={() => {}} />);
    expect(screen.getByText("Pre-merge checks")).toBeInTheDocument();
    expect(screen.getByLabelText("Name 1")).toHaveValue("Changelog");
    fireEvent.change(screen.getByLabelText("Mode 1"), { target: { value: "warn" } });
    expect(onChange).toHaveBeenLastCalledWith("repo", { checks: [{ name: "Changelog", mode: "warn" }] });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(onChange).toHaveBeenLastCalledWith("repo", { checks: [{ name: "Changelog", mode: "block" }, { name: "", mode: "warn" }] });
    fireEvent.click(screen.getByRole("button", { name: "Remove Pre-merge checks 1" }));
    expect(onChange).toHaveBeenLastCalledWith("repo", { checks: [] });
  });
});

describe("live options (optionsFrom)", () => {
  const engines: Section = {
    id: "engines",
    title: "Review engines",
    fields: [{ key: "rows", label: "Engines", type: "table", columns: [{ key: "engine", label: "Engine" }] }],
  };
  const row = {
    id: "llm",
    label: "Language model",
    cells: { engine: "Language model" },
    settings: {
      fields: [
        { key: "provider", label: "Provider", type: "select" as const, options: [{ value: "openai", label: "OpenAI" }] },
        { key: "model", label: "Model", type: "select" as const, optionsFrom: { action: "listmodels", on: ["apiKey"] }, optionsBy: { field: "provider", map: { openai: ["gpt-old"] } } },
        { key: "apiKey", label: "API key", type: "password" as const },
      ],
      values: { provider: "openai", model: "gpt-old", apiKey: "" },
    },
  };

  it("refreshes when the dialog opens, with the spinner shown even for a fast answer", async () => {
    const onOptions = vi.fn(async () => [{ value: "gpt-live", label: "gpt-live" }]);
    const values = { engines: { rows: [row] } };
    render(<JsonForm sections={[engines]} values={values} saved={values} busy="" onChange={() => {}} onAction={() => {}} onOptions={onOptions} />);
    fireEvent.click(screen.getByLabelText("Settings for Language model"));
    expect(await screen.findByLabelText("Updating Model")).toBeInTheDocument();
    expect(onOptions).toHaveBeenCalledWith("listmodels", expect.objectContaining({ provider: "openai", apiKey: "", row: "llm" }));
    await waitFor(() => expect(screen.queryByLabelText("Updating Model")).not.toBeInTheDocument(), { timeout: 3000 });
    expect([...(screen.getByLabelText("Model") as HTMLSelectElement).options].map((o) => o.value)).toContain("gpt-live");
  });

  it("fetches options when the key is typed, with a spinner beside the label until they arrive", async () => {
    let resolve: (o: { value: string; label: string }[]) => void = () => {};
    const onOptions = vi.fn(() => new Promise<{ value: string; label: string }[]>((r) => { resolve = r; }));
    const values = { engines: { rows: [row] } };
    render(<JsonForm sections={[engines]} values={values} saved={values} busy="" onChange={() => {}} onAction={() => {}} onOptions={onOptions} />);
    fireEvent.click(screen.getByLabelText("Settings for Language model"));
    fireEvent.change(await screen.findByLabelText("API key"), { target: { value: "sk-new" } });
    await waitFor(() => expect(screen.getByLabelText("Updating Model")).toBeInTheDocument(), { timeout: 2000 });
    expect(onOptions).toHaveBeenCalledWith("listmodels", expect.objectContaining({ apiKey: "sk-new", provider: "openai", row: "llm" }));
    resolve([{ value: "gpt-new", label: "gpt-new" }]);
    await waitFor(() => expect(screen.queryByLabelText("Updating Model")).not.toBeInTheDocument(), { timeout: 3000 });
    expect([...(screen.getByLabelText("Model") as HTMLSelectElement).options].map((o) => o.value)).toContain("gpt-new");
  });
});

describe("settings dialog help", () => {
  it("links the ? beside the title to the setup guide in a new tab", async () => {
    const engines: Section = { id: "signin", title: "Sign-in", fields: [{ key: "rows", label: "Providers", type: "table", columns: [{ key: "provider", label: "Provider" }] }] };
    const row = { id: "bitbucket", label: "Bitbucket", cells: { provider: "Bitbucket" }, settings: { title: "Sign in with Bitbucket", help: "https://docs.codeotter.io/docs/sign-in#bitbucket", fields: [{ key: "clientId", label: "Key", type: "text" as const }], values: { clientId: "" } } };
    const values = { signin: { rows: [row] } };
    render(<JsonForm sections={[engines]} values={values} saved={values} busy="" onChange={() => {}} onAction={() => {}} />);
    fireEvent.click(screen.getByLabelText("Settings for Bitbucket"));
    const link = await screen.findByRole("link", { name: "Setup guide" });
    expect(link).toHaveAttribute("href", "https://docs.codeotter.io/docs/sign-in#bitbucket");
    expect(link).toHaveAttribute("target", "_blank");
  });
});
