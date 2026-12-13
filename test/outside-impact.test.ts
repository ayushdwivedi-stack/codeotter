// Outside-diff callers: a remote PR never greps the local disk (CodeOtter's own directory); GitHub code search hits count
// only in code files whose matched text calls the symbol. git grep runs only in a checkout, with its cwd.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("outside-diff impact: no local grep for a remote PR, code search keeps real calls only", async (ctx) => {
  const home = mkdtempSync(join(tmpdir(), "codeotter-outside-impact-"));
  const saved = { GH_TOKEN: process.env.GH_TOKEN, PB_URL: process.env.PB_URL };
  Object.assign(process.env, { CODEOTTER_HOME: home, CODEOTTER_UPDATE_CHECK: "0", GH_TOKEN: "test-token" });
  delete process.env.PB_URL;
  const { execFileSync, spawn } = childProcess;
  const execs: { bin: string; args: readonly string[]; cwd?: unknown }[] = [];
  const ghCalls: string[][] = [];
  let grepOut = "";
  let searchOut = "";
  childProcess.execFileSync = ((bin: string, args: readonly string[], opts?: { cwd?: unknown }) => { execs.push({ bin, args, cwd: opts?.cwd }); return grepOut; }) as unknown as typeof execFileSync;
  childProcess.spawn = ((bin: string, args: string[]) => {
    assert.equal(bin, "gh", "only gh is spawned");
    ghCalls.push(args);
    const p = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true });
    process.nextTick(() => { p.stdout.emit("data", searchOut); p.emit("close", 0); });
    return p;
  }) as unknown as typeof spawn;
  syncBuiltinESMExports();
  ctx.after(() => {
    childProcess.execFileSync = execFileSync; childProcess.spawn = spawn; syncBuiltinESMExports();
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmSync(home, { recursive: true, force: true });
  });

  const { sliceOutsideDiffImpact } = await import("../core/diff.ts");
  execs.length = 0; // module load looks for a PocketBase binary; only what the review step runs counts
  const diff = "diff --git a/src/cart.ts b/src/cart.ts\n--- a/src/cart.ts\n+++ b/src/cart.ts\n@@ -1,2 +1,2 @@\n-export function total(items) {\n+export function total(items, tax) {";
  const hit = (path: string, fragment: string) => ({ path, text_matches: [{ fragment }] });

  // --- remote PR: code search only, with text-match data; prose, licences and mentions without a call are dropped
  searchOut = JSON.stringify({ items: [
    hit("README.md", "Call total(items) to sum the cart."),
    hit("LICENSE", "the total(liability) of the authors"),
    hit("src/notes.ts", "// the total is computed elsewhere"),
    hit("src/a.ts", "import { total } from './cart';\nconst sum = total(cart.items);"),
    hit("src/cart.ts", "export function total(items) {"),
  ] });
  const remote = await sliceOutsideDiffImpact("acme/shop", diff, ["src/cart.ts"]);
  assert.equal(execs.length, 0, `nothing runs on the local disk for a remote PR: ${JSON.stringify(execs)}`);
  assert.ok(ghCalls.length > 0, "the code-search fallback ran");
  assert.ok(ghCalls.every((a) => a[0] === "api" && a.includes("Accept: application/vnd.github.text-match+json")), JSON.stringify(ghCalls));
  assert.deepEqual(remote.callers.map((c) => [c.file, c.snippet]), [["src/a.ts", "const sum = total(cart.items);"]]);
  assert.equal(remote.uniqueFiles, 1);
  ctx.diagnostic("remote PR: no git grep, code search keeps src/a.ts only");

  // --- a checkout: git grep runs in it (never without cwd), and code search is not needed
  ghCalls.length = 0;
  grepOut = "src/c.ts:3:  return total(x);\nREADME.md:1: total\n";
  const local = await sliceOutsideDiffImpact("acme/shop", diff, ["src/cart.ts"], home);
  assert.ok(execs.length > 0 && execs.every((e) => e.bin === "git" && e.args[0] === "grep" && e.cwd === home), JSON.stringify(execs));
  assert.equal(ghCalls.length, 0, "no code search when the checkout has callers");
  assert.deepEqual(local.callers.map((c) => [c.file, c.line]), [["src/c.ts", 3]]);
  ctx.diagnostic("checkout: git grep with cwd, non-code files dropped");
});
