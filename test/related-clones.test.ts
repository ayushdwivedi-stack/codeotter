// Related repositories on Forgejo and Gitea (core/clones.ts): no code search API, so a cached shallow clone of the default
// branch and `git grep`. Real git against two local servers (`git http-backend`), each answering only its own token, in a
// temp CODEOTTER_HOME. Every git process CodeOtter starts is recorded: where it ran, what it was given.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import type { SpawnOptions } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { OutsideImpact } from "../core/diff.ts";

type Call = { args: string[]; cwd: string; env: NodeJS.ProcessEnv; shell: SpawnOptions["shell"] };
type Mode = "git" | "down" | "redirect" | "hang";
type Server = { origin: string; root: string; mode: Mode; ok: number; refused: number; close: () => void };

test("related repositories on Forgejo and Gitea: cached clones and git grep", { timeout: 120e3 }, async (ctx) => {
  const work = mkdtempSync(join(tmpdir(), "codeotter-clones-"));
  const home = join(work, "home");
  mkdirSync(home);
  const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(work, "none"), GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.test", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.test" };
  const git = (args: string[], cwd: string) => execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd, env: gitEnv, encoding: "utf8", stdio: "pipe", windowsHide: true }).trim();

  const serve = async (name: string, token: string): Promise<Server> => {
    const s: Server = { origin: "", root: join(work, name), mode: "git", ok: 0, refused: 0, close: () => { srv.closeAllConnections(); srv.close(); } };
    mkdirSync(s.root);
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://local");
      if (s.mode === "hang") return;
      if (s.mode === "down") { res.writeHead(503); res.end(); return; }
      if (s.mode === "redirect") { res.writeHead(302, { location: `${elsewhere.origin}${req.url}` }); res.end(); return; }
      if (req.headers.authorization !== `token ${token}`) { s.refused++; res.writeHead(401, { "www-authenticate": 'Basic realm="t"' }); res.end(); return; }
      if (!existsSync(join(s.root, ...u.pathname.split("/").slice(1, 3)))) { res.writeHead(404); res.end(); return; }
      s.ok++;
      const h = (k: string) => String(req.headers[k] ?? "");
      const p = spawn("git", ["http-backend"], { windowsHide: true, env: { ...gitEnv, GIT_PROJECT_ROOT: s.root, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: u.pathname, REQUEST_METHOD: req.method,
        QUERY_STRING: u.search.slice(1), CONTENT_TYPE: h("content-type"), REMOTE_ADDR: "127.0.0.1", ...(h("content-length") ? { CONTENT_LENGTH: h("content-length") } : {}),
        ...(h("content-encoding") ? { HTTP_CONTENT_ENCODING: h("content-encoding") } : {}), ...(h("git-protocol") ? { GIT_PROTOCOL: h("git-protocol") } : {}) } });
      req.pipe(p.stdin);
      const out: Buffer[] = [];
      p.stdout.on("data", (d: Buffer) => out.push(d));
      p.on("close", () => {
        const all = Buffer.concat(out);
        const end = all.indexOf("\r\n\r\n");
        let status = 200;
        for (const l of all.subarray(0, end).toString().split("\r\n")) {
          const [k, v] = [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1).trim()];
          if (k.toLowerCase() === "status") status = parseInt(v, 10); else if (k) res.setHeader(k, v);
        }
        res.writeHead(status);
        res.end(all.subarray(end + 4));
      });
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    s.origin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    return s;
  };
  const elsewhere = await serve("elsewhere", "none");
  const gitea = await serve("gitea", "gitea-secret-token");
  const forgejo = await serve("forgejo", "forgejo-secret-token");
  // A repository on a server: `files` on its default branch `trunk`, and a side branch that must not be searched.
  const push = (s: Server, repo: string, files: Record<string, string>) => {
    const src = join(work, `src-${repo.replace("/", "-")}`);
    const bare = join(s.root, ...`${repo}.git`.split("/"));
    if (!existsSync(src)) {
      mkdirSync(src);
      git(["init", "-q", "-b", "trunk"], src);
      mkdirSync(bare, { recursive: true });
      git(["init", "-q", "--bare", "-b", "trunk"], bare);
    }
    for (const [f, text] of Object.entries(files)) { mkdirSync(join(src, f, ".."), { recursive: true }); writeFileSync(join(src, f), text); }
    git(["add", "-A"], src);
    git(["commit", "-q", "-m", "change"], src);
    git(["push", "-q", bare, "trunk"], src);
    git(["checkout", "-q", "-B", "side"], src);
    writeFileSync(join(src, "side.ts"), "totalPrice(side);\n");
    git(["add", "-A"], src);
    git(["commit", "-q", "-m", "side"], src);
    git(["push", "-q", "-f", bare, "side"], src);
    git(["checkout", "-q", "trunk"], src);
  };

  Object.assign(process.env, { CODEOTTER_HOME: home, CODEOTTER_UPDATE_CHECK: "0", GITEA_URL: gitea.origin, GITEA_TOKEN: "gitea-secret-token", FORGEJO_URL: forgejo.origin, FORGEJO_TOKEN: "forgejo-secret-token" });
  for (const k of ["PB_URL", "PR_SCORER_DATA", "CODEOTTER_GIT"]) delete process.env[k];
  const calls: Call[] = [];
  try {
    const rel = await import("../core/related.ts");
    const clones = await import("../core/clones.ts");
    const { FORGES } = await import("../core/config.ts");
    const { resetOutbound } = await import("../core/outbound.ts");
    const defaults = { ...clones.CLONE_LIMITS };
    clones.setCloneSpawn((cmd, args, opts) => { calls.push({ args, cwd: String(opts.cwd), env: opts.env || {}, shell: opts.shell }); return spawn(cmd, args, opts); });
    const fetches = () => calls.filter((c) => c.args.includes("fetch")).length;
    const budget = { ...rel.RELATED_BUDGET, perRepoMs: 30e3, totalMs: 60e3 };
    const impact = (repos: string[], symbols = ["totalPrice"], b = budget) => { rel.clearRelatedCache(); return rel.relatedImpact(repos, symbols, "a".repeat(40), b); };
    const at = (r: { relatedCallers: { file: string; line: number }[] }) => r.relatedCallers.map((c) => `${c.file}:${c.line}`);
    const dir = (s: Server, repo: string) => clones.cloneDir(`${s.origin}/${repo}.git`);

    // <search>
    push(gitea, "acme/web", {
      "src/a file.ts": "import { totalPrice } from 'cart';\n\nconst t = totalPrice(items);\n",
      "src/old.ts": "totalPriceOld();\nmyTotalPrice();\n",
      "src/min.ts": `${"x=1;".repeat(500)}totalPrice(min);${"y=2;".repeat(500)}\n`,
      "package.json": '{ "x": "totalPrice" }\n', "PNPM.LOCK": "totalPrice\n", "bin.dat": "totalPrice\0\x01",
      "opts.ts": "run('--open-files-in-pager=boom');\n",
    });
    push(forgejo, "acme/shop", { "shop.ts": "totalPrice(1);\n" });
    const a = await impact(["gitea~acme/web"]);
    assert.deepEqual(a.related, [{ repo: "gitea~acme/web", status: "ok", callers: 2, files: 2 }]);
    assert.deepEqual(at(a), ["src/a file.ts:3", "src/min.ts:1"], "whole words in the default branch; the call rather than the import; no json, lock or binary files");
    assert.match(a.relatedCallers[1].snippet, /totalPrice\(min\)/, "a minified line is cut around the symbol");
    const f = await impact(["forgejo~acme/shop"]);
    assert.deepEqual(at(f), ["shop.ts:1"]);
    assert.ok(f.relatedFormatted.includes("[forgejo~acme/shop] shop.ts:1 uses 'totalPrice'"));
    const record: { outsideDiffImpact: OutsideImpact } = { outsideDiffImpact: { symbols: [], callers: [], outsideCallers: 0, uniqueFiles: 0, formatted: "", ...a } };
    const dev = rel.forViewer(record, ["gitea~acme/api"]);
    assert.deepEqual([dev.outsideDiffImpact.relatedCallers, dev.outsideDiffImpact.related, dev.outsideDiffImpact.relatedHidden], [[], [], 2], "a developer without the repository gets a count only");
    ctx.diagnostic("Gitea and Forgejo: usages from the default branch, whole words, code files, filtered per developer");
    // </search>

    // <safety>
    assert.ok(calls.length > 0);
    for (const c of calls) {
      assert.ok([dir(gitea, "acme/web"), dir(forgejo, "acme/shop")].includes(c.cwd), `cwd is the clone: ${c.cwd}`);
      assert.equal(c.env.GIT_DIR, c.cwd, "git cannot walk up to another repository");
      assert.ok(!c.shell && !c.args.join(" ").includes("secret-token"), "no shell, no token in argv");
      assert.equal(JSON.stringify(c.env).includes("secret-token"), c.args.includes("fetch"), "the token reaches the fetch only");
    }
    const grep = calls.find((c) => c.args[0] === "grep");
    assert.deepEqual(grep?.args.slice(0, 8), ["grep", "-z", "-n", "-I", "-w", "-F", "--no-color", "-e"]);
    assert.deepEqual([grep?.args[8], grep?.args[10]], ["totalPrice", "--"]);
    const onDisk = (d: string): string[] => readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
    assert.ok(onDisk(home).length > 0 && onDisk(home).every((p) => !readFileSync(p).includes("secret-token")), "no token on disk");
    assert.ok(!existsSync(join(dir(gitea, "acme/web"), "src")), "bare: nothing checked out");
    assert.equal(git(["rev-list", "--count", "refs/related/head"], dir(gitea, "acme/web")), "1", "depth 1");
    assert.ok(!existsSync(join(work, "boom")));
    assert.deepEqual(at(await impact(["gitea~acme/web"], ["--open-files-in-pager=boom"])), ["opts.ts:1"], "a symbol is never an option");
    const src = { url: `${gitea.origin}/acme/web.git`, header: "token gitea-secret-token", ref: "HEAD" };
    const service = { key: `gitea:${gitea.origin}`, label: "Gitea" };
    assert.deepEqual(await clones.searchClone(src, service, "totalPrice\nmin", 5), [], "a newline is not a second pattern");
    assert.deepEqual(await clones.searchClone(src, service, "total.rice", 5), [], "fixed string");
    for (const url of ["file:///etc/repo.git", "ssh://h/x.git", "https://user:pw@h/x.git", "--upload-pack=x"]) await assert.rejects(clones.searchClone({ ...src, url }, service, "x", 5), /Refusing a clone URL/);
    ctx.diagnostic("git runs in the clone only, token in the fetch's environment only, symbols as fixed strings");
    // </safety>

    // <cache>
    let n = fetches();
    await impact(["gitea~acme/web"], ["totalPrice", "myTotalPrice"]);
    assert.equal(fetches(), n, "a fresh clone is searched without the network");
    push(gitea, "acme/web", { "src/new.ts": "totalPrice(2);\n" });
    clones.CLONE_LIMITS.freshMs = 0;
    assert.deepEqual(at(await impact(["gitea~acme/web"])), ["src/a file.ts:3", "src/min.ts:1", "src/new.ts:1"], "a stale clone is brought to the new default-branch commit");
    clones.CLONE_LIMITS.freshMs = defaults.freshMs;
    push(gitea, "acme/ops", { "ops.ts": "totalPrice(3);\n" });
    n = fetches();
    await Promise.all([1, 2, 3].map(() => impact(["gitea~acme/ops"])));
    assert.equal(fetches(), n + 1, "one fetch per repository at a time");
    ctx.diagnostic("cache: fresh clones stay offline, stale ones update, concurrent reviews share a fetch");
    // </cache>

    // <isolation>
    const mixed = await impact(["gitea~acme/web", "gitea~acme/gone", "forgejo~acme/shop"]);
    assert.deepEqual(mixed.related.map((r) => r.status), ["ok", "failed", "ok"]);
    assert.match(mixed.related[1].error || "", /not found/i);
    assert.ok(!existsSync(dir(gitea, "acme/gone")), "a failed clone leaves nothing behind");
    clones.CLONE_LIMITS.freshMs = 0;
    // a damaged clone, in a data directory inside another repository, is replaced and never searches that repository
    git(["init", "-q"], home);
    writeFileSync(join(home, "own.ts"), "totalPrice(own);\n");
    git(["add", "own.ts"], home);
    rmSync(join(dir(gitea, "acme/ops"), "objects"), { recursive: true });
    writeFileSync(join(dir(gitea, "acme/ops"), "HEAD"), "broken");
    assert.deepEqual(at(await impact(["gitea~acme/ops"])), ["ops.ts:1"]);
    // server trouble keeps the clone and is reported; a refused token deletes it
    gitea.mode = "down";
    const down = await impact(["gitea~acme/web", "forgejo~acme/shop"]);
    assert.deepEqual(down.related.map((r) => r.status), ["failed", "ok"]);
    assert.match(down.related[0].error || "", /503/);
    assert.ok(existsSync(dir(gitea, "acme/web")));
    gitea.mode = "redirect";
    assert.equal((await impact(["gitea~acme/web"])).related[0].status, "failed");
    assert.equal(elsewhere.ok + elsewhere.refused, 0, "a redirect is not followed");
    gitea.mode = "hang";
    const started = Date.now();
    assert.equal((await impact(["gitea~acme/ops"], ["totalPrice"], { ...budget, perRepoMs: 300 })).related[0].status, "timeout");
    assert.ok(Date.now() - started < 5000);
    gitea.mode = "git";
    resetOutbound();
    await impact(["gitea~acme/web"]);
    assert.ok(existsSync(dir(gitea, "acme/web")));
    FORGES.gitea.token = "revoked";
    assert.match((await impact(["gitea~acme/web"])).related[0].error || "", /Gitea refused the access token/);
    assert.ok(gitea.refused > 0 && !existsSync(dir(gitea, "acme/web")), "no source left once the token is refused");
    FORGES.gitea.token = "";
    assert.match((await impact(["gitea~acme/web"])).related[0].error || "", /access token/);
    FORGES.gitea.token = "gitea-secret-token";
    ctx.diagnostic("isolation: missing, damaged, unreachable, redirecting, hanging and refused repositories fail alone");
    // </isolation>

    // <bounds>
    const noise = (kb: number) => Array.from({ length: kb * 16 }, () => Math.random().toString(36).slice(2).padEnd(63, "q").slice(0, 63)).join("\n");
    push(gitea, "acme/big", { "big.ts": `totalPrice(4);\n${noise(800)}` });
    clones.CLONE_LIMITS.repoBytes = 100e3;
    const big = await impact(["gitea~acme/big"]);
    assert.equal(big.related[0].status, "failed");
    assert.match(big.related[0].error || "", /Larger than/);
    assert.ok(!existsSync(dir(gitea, "acme/big")));
    n = fetches();
    assert.match((await impact(["gitea~acme/big"])).related[0].error || "", /Larger than/);
    assert.equal(fetches(), n, "not downloaded again for every review");
    clones.CLONE_LIMITS.repoBytes = defaults.repoBytes;
    await impact(["gitea~acme/web"]);
    const hoursAgo = (d: string, h: number) => { const t = new Date(Date.now() - h * 3600e3); utimesSync(d, t, t); };
    hoursAgo(dir(forgejo, "acme/shop"), 25);
    await clones.pruneClones();
    assert.deepEqual([existsSync(dir(forgejo, "acme/shop")), existsSync(dir(gitea, "acme/web"))], [false, true], "idle for a day: deleted");
    await impact(["forgejo~acme/shop"]);
    hoursAgo(dir(gitea, "acme/web"), 3);
    hoursAgo(dir(forgejo, "acme/shop"), 2);
    const size = (d: string) => onDisk(d).reduce((sum, p) => sum + statSync(p).size, 0);
    const total = size(clones.CLONES_DIR);
    clones.CLONE_LIMITS.totalBytes = total - 1;
    await clones.pruneClones();
    assert.deepEqual([existsSync(dir(gitea, "acme/web")), existsSync(dir(forgejo, "acme/shop"))], [false, true], "over the total: least recently used first");
    assert.deepEqual(at(await impact(["gitea~acme/web"])).length, 3, "cloned again when needed");
    ctx.diagnostic("bounds: size per clone, total size, idle time; an oversized repository is not fetched again");
    // </bounds>
  } finally {
    for (const s of [gitea, forgejo, elsewhere]) s.close();
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
