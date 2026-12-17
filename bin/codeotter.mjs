#!/usr/bin/env node
// The npm entry point.
import * as nodeModule from "node:module";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { registerHooks, stripTypeScriptTypes } = nodeModule;
if (typeof registerHooks !== "function" || typeof stripTypeScriptTypes !== "function") {
  console.error(`CodeOtter needs Node.js 22.18 or newer; this is ${process.version}.`);
  process.exit(1);
}

const root = new URL("../", import.meta.url).href;
const entry = new URL("../tui/codeotter.ts", import.meta.url);

const warningListeners = process.listeners("warning");
process.removeAllListeners("warning");
process.on("warning", (warning) => {
  if (warning.name === "ExperimentalWarning" && warning.message.includes("stripTypeScriptTypes")) return;
  for (const listener of warningListeners) listener.call(process, warning);
});

registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith(root) && url.endsWith(".ts") && !url.slice(root.length).includes("node_modules/")) {
      const source = stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8"), { mode: "strip", sourceUrl: url });
      return { format: "module", source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

if (!process.env.CODEOTTER_HOME?.trim()) process.env.CODEOTTER_HOME = join(homedir(), ".codeotter");

process.argv[1] = fileURLToPath(entry);
await import(entry.href);
