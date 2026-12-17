// The MCP connection dialog.
import blessed from "blessed";
import type { Widgets } from "blessed";
import { panelStyle } from "./tui-theme.ts";
import { text } from "./review-output.ts";
import { clearConnection, clientCommands, maskToken, probeConnection, readConnection, saveConnection } from "./mcp-connection.ts";
import type { McpConnection, ProbeResult } from "./mcp-connection.ts";

export type McpDialogOptions = {
  onStatus: (status: string) => void;
  onClose: () => void;
  copy?: (value: string) => Promise<unknown>;
  probe?: (conn: McpConnection) => Promise<ProbeResult>;
};

export function openMcpDialog(screen: Widgets.Screen, { onStatus, onClose, copy, probe = probeConnection }: McpDialogOptions): void {
  let modal: Widgets.BlessedElement | null = null;
  const close = () => { modal?.destroy(); modal = null; };
  const done = () => { close(); onClose(); screen.render(); };

  function ask(label: string, initial: string, secret = false): Promise<string | null> {
    close();
    return new Promise((resolve) => {
      const box = modal = blessed.box({ parent: screen, top: "center", left: "center", width: "80%", height: 5, border: "line", label: ` ${label} · Enter save · Esc back `, style: panelStyle() });
      const input = blessed.textbox({ parent: box, top: 0, left: 1, right: 1, height: 1, inputOnFocus: false, censor: secret, value: initial, style: { fg: "white" } });
      blessed.text({ parent: box, top: 2, left: 1, right: 1, height: 1, content: secret ? "Settings / Workspace / MCP connections in the web app" : "", style: { fg: "gray" } });
      input.readInput((err, value) => resolve(err || value === undefined || value === null ? null : String(value).trim()));
      screen.render();
    });
  }

  async function connect() {
    const saved = readConnection();
    const url = await ask("CodeOtter server URL", saved?.url || "https://");
    if (!url) return menu();
    const token = await ask("MCP token (blank keeps the saved one)", "", true);
    if (token === null) return menu();
    const org = await ask("Organization (optional)", saved?.org || "");
    if (org === null) return menu();
    const conn = { url, token: token || (saved && saved.url === url ? saved.token : ""), org };
    onStatus("Connecting…");
    try {
      const p = await probe(conn);
      const stored = saveConnection(conn);
      onStatus(`Connected to ${stored.url} · ${p.tools} tools`);
    } catch (err) {
      onStatus(`Could not connect: ${(err as Error).message}`);
    }
    menu();
  }

  async function test() {
    const saved = readConnection();
    if (!saved) { onStatus("Not connected"); return menu(); }
    onStatus("Testing connection…");
    try {
      const p = await probe(saved);
      onStatus(`Connected to ${saved.url} · ${p.server} ${p.version} · ${p.tools} tools`);
    } catch (err) {
      onStatus(`Could not connect: ${(err as Error).message}`);
    }
    menu();
  }

  function menu() {
    close();
    const saved = readConnection();
    const items: { label: string; run: () => void }[] = [
      { label: saved ? `Server  ${saved.url}${saved.org ? `  org ${saved.org}` : ""}  token ${maskToken(saved.token)}` : "Not connected · codeotter mcp serves this checkout", run: menu },
      { label: saved ? "Change connection…" : "Connect…", run: () => void connect() },
      { label: "Test", run: () => void test() },
      { label: "Disconnect", run: () => { onStatus(clearConnection() ? "Disconnected" : "Not connected"); menu(); } },
      ...clientCommands().map((cmd) => ({ label: `Copy  ${cmd}`, run: () => { void (copy ? copy(cmd).then(() => onStatus("Copied"), (e: Error) => onStatus(`Copy failed: ${e.message}`)) : Promise.resolve()); menu(); } })),
    ];
    const list = modal = blessed.list({ parent: screen, top: "center", left: "center", width: "85%", height: items.length + 2, border: "line", label: " MCP connection · Esc back ", keys: true, vi: true, mouse: true, style: panelStyle(), tags: false, items: items.map((i) => text(i.label)) });
    list.on("select", (_, index) => items[index]?.run());
    list.key(["escape", "q"], done);
    list.focus();
    screen.render();
  }

  menu();
}
