// Related repositories against a live Forgejo or Gitea (core/clones.ts through core/related.ts): a private repository
// cloned with a read-only token, its default branch searched with git grep, refreshed after a push, and deleted from disk
// once the token is revoked. Opt-in (CODEOTTER_LIVE_DOCKER=1, or `pnpm test:related`) and a reachable Docker daemon, else
// skipped. The image is CODEOTTER_RELATED_IMAGE (default Gitea). Only a throwaway container and a temp directory are written.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const IMAGE = process.env.CODEOTTER_RELATED_IMAGE || "gitea/gitea:1.24.6";
const provider = /forgejo/.test(IMAGE) ? "forgejo" : "gitea";
const ENV = provider.toUpperCase();

function dockerUp(): string {
  if (process.env.CODEOTTER_LIVE_DOCKER !== "1" && !process.argv.includes("--live")) return "set CODEOTTER_LIVE_DOCKER=1 (or pass --live) to run against the local Docker daemon";
  try { execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], { stdio: "pipe", windowsHide: true, timeout: 15000 }); return ""; }
  catch { return "no Docker daemon answered"; }
}
const skip = dockerUp();

test(`related repositories on a live ${provider}`, { skip: skip || false, timeout: 10 * 60e3 }, async (ctx) => {
  const home = mkdtempSync(join(tmpdir(), "codeotter-live-related-"));
  const container = `codeotter-related-${randomBytes(4).toString("hex")}`;
  const docker = (args: string[], timeout = 60000) => execFileSync("docker", args, { encoding: "utf8", stdio: "pipe", windowsHide: true, timeout });
  const password = "CodeOtter-Test-Only-2026!";
  let started = false;
  try {
    docker(["pull", "-q", IMAGE], 600000);
    docker(["run", "--detach", "--rm", "--name", container, "-p", "127.0.0.1::3000", "-e", `${ENV}__security__INSTALL_LOCK=true`, "-e", `${ENV}__database__DB_TYPE=sqlite3`, IMAGE]);
    started = true;
    const origin = `http://${docker(["port", container, "3000/tcp"]).trim().split("\n")[0].trim()}`;
    for (let i = 0; ; i++) {
      if (await fetch(`${origin}/api/v1/version`, { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false)) break;
      assert.ok(i < 120, `${IMAGE} did not start`);
      await new Promise((r) => setTimeout(r, 500));
    }
    docker(["exec", "--user", "git", container, provider, "--config", "/data/gitea/conf/app.ini", "admin", "user", "create", "--username", "acme", "--password", password, "--email", "acme@example.test", "--admin", "--must-change-password=false"]);
    const api = async <T = unknown>(method: string, path: string, body?: unknown): Promise<T> => {
      const r = await fetch(`${origin}/api/v1/${path}`, { method, headers: { authorization: `Basic ${Buffer.from(`acme:${password}`).toString("base64")}`, "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const text = await r.text();
      if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text.slice(0, 300)}`);
      return (text ? JSON.parse(text) : null) as T;
    };
    const file = (repo: string, path: string, text: string, more: Record<string, unknown> = {}) => api("POST", `repos/acme/${repo}/contents/${path}`, { content: Buffer.from(text).toString("base64"), ...more });
    await api("POST", "user/repos", { name: "web", auto_init: true, default_branch: "trunk", private: true });
    await file("web", "src/checkout.ts", "import { totalPrice } from 'cart';\nexport const t = totalPrice(items);\n");
    await file("web", "src/old.ts", "totalPriceOld();\n");
    await file("web", "draft.ts", "totalPrice(draft);\n", { branch: "trunk", new_branch: "draft" });
    const token = await api<{ id: number; sha1: string }>("POST", "users/acme/tokens", { name: "read-only", scopes: ["read:repository"] });
    ctx.diagnostic(`${IMAGE} seeded: a private repository with default branch trunk, a read:repository token`);

    Object.assign(process.env, { CODEOTTER_HOME: home, CODEOTTER_UPDATE_CHECK: "0", [`${ENV}_URL`]: origin, [`${ENV}_TOKEN`]: token.sha1 });
    for (const k of ["PB_URL", "PR_SCORER_DATA", provider === "gitea" ? "FORGEJO_URL" : "GITEA_URL"]) delete process.env[k];
    const rel = await import("../../core/related.ts");
    const { CLONE_LIMITS, cloneDir, CLONES_DIR } = await import("../../core/clones.ts");
    const id = `${provider}~acme/web`;
    const search = (repos: string[]) => { rel.clearRelatedCache(); return rel.relatedImpact(repos, ["totalPrice"], "a".repeat(40), { ...rel.RELATED_BUDGET, perRepoMs: 60e3, totalMs: 90e3 }); };
    const at = (r: Awaited<ReturnType<typeof search>>) => r.relatedCallers.map((c) => `${c.repo} ${c.file}:${c.line}`);

    const first = await search([id, `${provider}~acme/gone`]);
    assert.deepEqual(first.related.map((r) => r.status), ["ok", "failed"], JSON.stringify(first.related));
    assert.deepEqual(at(first), [`${id} src/checkout.ts:2`]);
    const files = readdirSync(CLONES_DIR, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
    assert.ok(files.length > 0 && files.every((p) => !readFileSync(p).includes(token.sha1)), "no token on disk");
    ctx.diagnostic("private repository cloned and searched on its default branch; a missing repository fails alone; no token on disk");

    await file("web", "src/later.ts", "totalPrice(later);\n");
    CLONE_LIMITS.freshMs = 0;
    assert.deepEqual(at(await search([id])), [`${id} src/checkout.ts:2`, `${id} src/later.ts:1`]);
    await api("DELETE", `users/acme/tokens/${token.id}`);
    const revoked = await search([id]);
    assert.equal(revoked.related[0].status, "failed");
    assert.ok(!existsSync(cloneDir(`${origin}/acme/web.git`)));
    ctx.diagnostic(`a push is picked up; a revoked token fails (${revoked.related[0].error}) and deletes the clone`);
  } finally {
    if (started) docker(["rm", "-f", container]);
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
