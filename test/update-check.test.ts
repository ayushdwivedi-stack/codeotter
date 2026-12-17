// The release check and codeotter.io links.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const RELEASES_API = "https://api.github.com/repos/dharmeshgurnani/CodeOtter/releases/latest";
const NOTICE_URL = "https://codeotter.io/releases/?utm_source=app&utm_medium=update-notice";

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

test("update check and codeotter.io links", async (ctx) => {
  const home = mkdtempSync(join(tmpdir(), "codeotter-update-"));
  Object.assign(process.env, { CODEOTTER_HOME: home, REPO: "acme/shop", CODEOTTER_UPDATE_CHECK: "0" });
  delete process.env.PB_URL;
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify({ tag_name: "v99.0.0" }), { status: 200, headers: { "content-type": "application/json" } });
  };
  ctx.after(() => { globalThis.fetch = realFetch; rmSync(home, { recursive: true, force: true }); });

  const { availableUpdate } = await import("../core/config.ts");

  {
    assert.equal(availableUpdate(), null);
    assert.equal(calls.length, 0);
  }
  ctx.diagnostic("CODEOTTER_UPDATE_CHECK=0: no notice and no request");

  {
    delete process.env.CODEOTTER_UPDATE_CHECK;
    assert.equal(availableUpdate(), null, "the first call starts the check and has nothing to show yet");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, RELEASES_API);
    assert.equal(calls[0].init?.redirect, "error");
    assert.deepEqual(calls[0].init?.headers, { accept: "application/vnd.github+json", "user-agent": "CodeOtter" });
    assert.ok(calls[0].init?.signal instanceof AbortSignal, "the request has a timeout signal");
  }
  ctx.diagnostic("enabled: one request, to the GitHub releases API, redirects refused");

  {
    let update = availableUpdate();
    for (let i = 0; i < 50 && !update; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      update = availableUpdate();
    }
    assert.deepEqual(update, { version: "99.0.0", url: NOTICE_URL });
    assert.deepEqual(availableUpdate(), { version: "99.0.0", url: NOTICE_URL });
    assert.equal(calls.length, 1, "the answer is cached for 6 hours: no second request");
  }
  ctx.diagnostic("the notice links to codeotter.io/releases tagged utm_source=app, and a second call makes no request");

  {
    const root = join(import.meta.dirname, "..");
    const mediums = new Set<string>();
    let urls = 0;
    for (const file of [...sources(join(root, "core")), ...sources(join(root, "web", "src"))]) {
      for (const [raw] of readFileSync(file, "utf8").matchAll(/https?:\/\/(?:[a-z0-9-]+\.)*codeotter\.io[^\s"'`)<>]*/g)) {
        const query = new URL(raw).searchParams;
        assert.equal(query.get("utm_source"), "app", `${file}: ${raw} must carry utm_source=app`);
        assert.ok(query.get("utm_medium"), `${file}: ${raw} must carry a utm_medium`);
        mediums.add(query.get("utm_medium") ?? "");
        urls++;
      }
    }
    for (const medium of ["update-notice", "sidebar", "header", "home", "login"]) assert.ok(mediums.has(medium), `a link with utm_medium=${medium}`);
    ctx.diagnostic(`${urls} codeotter.io URLs in core/ and web/src/, all utm_source=app, mediums: ${[...mediums].sort().join(", ")}`);
  }
});
