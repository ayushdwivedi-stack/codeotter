#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { join } from "node:path";
import { existsSync } from "node:fs";

const root = join(import.meta.dirname, "..");
const webDir = join(root, "web");
const isWin = process.platform === "win32";

function hasCommand(cmd: string): boolean {
  const probe = isWin
    ? spawnSync("cmd.exe", ["/d", "/s", "/c", "where", cmd], { stdio: "ignore" })
    : spawnSync("sh", ["-c", `command -v ${cmd}`], { stdio: "ignore" });
  return probe.status === 0;
}

const usePnpm = hasCommand(isWin ? "pnpm.cmd" : "pnpm");
const clientRunner = usePnpm ? (isWin ? "pnpm.cmd" : "pnpm") : (isWin ? "npm.cmd" : "npm");
const webPort = process.env.PORT || "3000";
const apiPort = process.env.API_PORT || (webPort === "4747" ? "4748" : "4747");

console.log("\x1b[36m%s\x1b[0m", "\n🦦 Starting CodeOtter dev environment...");
console.log("\x1b[90m%s\x1b[0m", `• Backend API on http://localhost:${apiPort}`);
console.log("\x1b[90m%s\x1b[0m", `• Frontend Vite Dev Server on http://localhost:${webPort} (via ${clientRunner})\n`);

if (!existsSync(join(webDir, "node_modules"))) {
  console.log("\x1b[33m%s\x1b[0m", `Installing web dependencies with ${clientRunner}...`);
  const installArgs = usePnpm ? ["-C", webDir, "install"] : ["--prefix", webDir, "install", "--include=dev", "--no-audit", "--no-fund"];
  try {
    if (isWin) {
      execFileSync("cmd.exe", ["/d", "/s", "/c", clientRunner, ...installArgs], { stdio: "inherit" });
    } else {
      execFileSync(clientRunner, installArgs, { stdio: "inherit" });
    }
  } catch (err) {
    console.error(`\x1b[31mCould not install web dependencies with ${clientRunner}: ${err instanceof Error ? err.message : String(err)}\x1b[0m`);
    process.exit(1);
  }
}

const server = spawn(process.execPath, [join(root, "core", "server.ts")], {
  cwd: root,
  stdio: ["inherit", "pipe", "pipe"],
  env: { ...process.env, PORT: apiPort },
});

const viteFlags = ["--host", "0.0.0.0", "--port", webPort, "--strictPort"];
const webArgs = usePnpm ? ["-C", webDir, "dev", ...viteFlags] : ["--prefix", webDir, "run", "dev", "--", ...viteFlags];
const webEnv = { ...process.env, PORT: webPort, API_PORT: apiPort };
const web = isWin
  ? spawn("cmd.exe", ["/d", "/s", "/c", clientRunner, ...webArgs], {
      cwd: root,
      stdio: ["inherit", "pipe", "pipe"],
      env: webEnv,
    })
  : spawn(clientRunner, webArgs, {
      cwd: root,
      stdio: ["inherit", "pipe", "pipe"],
      env: webEnv,
    });

function pipePrefixed(stream: Readable, prefix: string, color: string) {
  let buf = "";
  stream.on("data", (chunk: Buffer | string) => {
    buf += chunk.toString();
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim()) console.log(`${color}${prefix}\x1b[0m ${line}`);
    }
  });
}

pipePrefixed(server.stdout, "[server]", "\x1b[35m");
pipePrefixed(server.stderr, "[server:err]", "\x1b[31m");
pipePrefixed(web.stdout, "[vite]", "\x1b[32m");
pipePrefixed(web.stderr, "[vite:err]", "\x1b[33m");

function killTree(child: ChildProcess) {
  if (!child || child.pid === undefined || child.exitCode !== null) return;
  if (isWin) {
    try { spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" }); } catch {}
  } else {
    try { child.kill(); } catch {}
  }
}

let cleaningUp = false;
const cleanup = (code: number | null | undefined) => {
  if (cleaningUp) return;
  cleaningUp = true;
  killTree(server);
  killTree(web);
  process.exit(typeof code === "number" ? code : 0);
};

process.once("SIGINT", () => cleanup(0));
process.once("SIGTERM", () => cleanup(0));
process.once("exit", (code) => cleanup(code));

function onSpawnError(name: string, hint: string) {
  return (err: Error) => {
    console.error(`\x1b[31m[${name}] failed to start: ${err.message}\x1b[0m`);
    if (hint) console.error(`\x1b[31m${hint}\x1b[0m`);
    cleanup(1);
  };
}

server.on("error", onSpawnError("server", `Could not run ${process.execPath}.`));
web.on("error", onSpawnError("vite", `Could not run ${clientRunner}.`));

server.on("exit", (code) => {
  if (!cleaningUp && code !== 0 && code !== null) {
    console.error(`\x1b[31m[server] exited with code ${code}\x1b[0m`);
  }
});
web.on("exit", (code) => {
  if (!cleaningUp && code !== 0 && code !== null) {
    console.error(`\x1b[31m[vite] exited with code ${code}\x1b[0m`);
  }
});
