// Sandbox runs against a live Docker daemon, on every provider's head-fetch layout. Opt-in (CODEOTTER_LIVE_DOCKER=1, or
// `pnpm test:sandbox`) and a reachable daemon, else skipped. Only throwaway containers, repositories and temp
// directories are written.
//
// - A disposable Gitea (or Forgejo, CODEOTTER_SANDBOX_GITEA_IMAGE) over HTTPS with its own throwaway CA: a private
//   repository whose test passes on main, a
//   same-repository pull request whose test fails, and a pull request from a fork whose test passes. The real flow:
//   the adapter's PR normalization, prFetchSource(), runSandbox() with the real `git` and `docker` (fetch on the host
//   with a read-only token in git's environment, the SHA checked, setup then test in hardened containers).
// - The providers whose servers do not run locally (GitHub, GitLab, Bitbucket Cloud and Data Center, Azure DevOps, and
//   Forgejo's copy of the Gitea adapter) through local HTTPS git servers (`git http-backend`) that reproduce each one's
//   URL path and ref layout (refs/pull/<n>/head, refs/merge-requests/<n>/head, refs/pull-requests/<n>/from, source
//   branches of a fork) and refuse any request without that provider's exact Authorization header. Self-hosted providers
//   are configured at the local origin; github.com, bitbucket.org and dev.azure.com URLs keep their path and get the
//   local origin. All of these run at once: each result must be its own.
// - The container's own view: no network in the test step (only lo), root filesystem read-only, no capabilities,
//   no_new_privs, a non-root user, no Docker socket, no token in its environment or in .git. A time-out and a cancel
//   each leave no container and no temp tree behind.
// - CodeOtter in its own container (CODEOTTER_SANDBOX_IMAGE names a built image, else this part is skipped): the image
//   with exactly the socket, volume and environment that docker-compose.yml + bin/deploy/sandbox.yml give it. Without
//   the override the settings page says what is missing; with it, sandbox runs are enabled through the settings API and
//   two reviews of the live pull requests end in failed and passed, with the same container guarantees. A time-out, a
//   cancel and a `docker stop` mid-run leave no test container and an empty volume.
import assert from "node:assert/strict";
import https from "node:https";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { AddressInfo } from "node:net";

const GITEA_IMAGE = process.env.CODEOTTER_SANDBOX_GITEA_IMAGE || "gitea/gitea:1.24.6";
const RUN_IMAGE = "alpine:3.20";
const APP_IMAGE = process.env.CODEOTTER_SANDBOX_IMAGE || "";
// the Gitea adapter (core/forges.ts) serves both; set CODEOTTER_SANDBOX_GITEA_IMAGE=codeberg.org/forgejo/forgejo:15 for Forgejo
const SERVER = /forgejo/.test(GITEA_IMAGE) ? "Forgejo" : "Gitea";

function dockerUp(): string {
  if (process.env.CODEOTTER_LIVE_DOCKER !== "1" && !process.argv.includes("--live")) return "set CODEOTTER_LIVE_DOCKER=1 (or pass --live) to run against the local Docker daemon";
  try { execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], { stdio: "pipe", windowsHide: true, timeout: 15000 }); return ""; }
  catch { return "no Docker daemon answered"; }
}
const skip = dockerUp();

interface Call { cmd: string; args: string[]; env: NodeJS.ProcessEnv }
interface Seen { ok: number; refused: number; paths: string[] }
type Json = Record<string, unknown>;
type Sandbox = typeof import("../../core/sandbox.ts");

test("sandbox runs on a live Docker daemon, every provider", { skip: skip || false, timeout: 20 * 60e3 }, async (ctx) => {
  const work = mkdtempSync(join(tmpdir(), "codeotter-live-sbx-"));
  const container = `codeotter-sbx-gitea-${randomBytes(4).toString("hex")}`;
  const servers: https.Server[] = [];
  const appName = `codeotter-sbx-app-${randomBytes(4).toString("hex")}`;
  const appVolume = `${appName}-trees`;
  let giteaStarted = false;
  const docker = (args: string[], timeout = 300000) => execFileSync("docker", args, { encoding: "utf8", stdio: "pipe", windowsHide: true, timeout });
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const gid = typeof process.getgid === "function" ? process.getgid() : undefined;
  const t0 = Date.now();
  const log = (s: string) => ctx.diagnostic(`${((Date.now() - t0) / 1000).toFixed(1)}s ${s}`);
  let S0: Sandbox | null = null;

  try {
    // ---------------------------------------------------------------------------------------------------------------
    // Images, a CA for the test, git as the test's own tool (no system or user config).
    docker(["pull", "-q", RUN_IMAGE]);
    docker(["pull", "-q", GITEA_IMAGE], 600000);
    const tls = join(work, "tls");
    mkdirSync(tls);
    docker(["run", "--rm", ...(uid !== undefined && gid !== undefined ? ["--user", `${uid}:${gid}`] : []), "-v", `${tls}:/tls`, "-w", "/tls", "--entrypoint", "gitea", GITEA_IMAGE, "cert", "--host", "127.0.0.1,localhost", "--ca"]);
    chmodSync(join(tls, "key.pem"), 0o644); // the Gitea container's own user reads it; a throwaway key
    const ca = readFileSync(join(tls, "cert.pem"));
    const key = readFileSync(join(tls, "key.pem"));
    const emptyConfig = join(work, "gitconfig");
    writeFileSync(emptyConfig, "");
    const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: emptyConfig, GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.test", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.test" };
    const git = (args: string[], cwd = work) => execFileSync("git", ["-c", "core.autocrlf=false", "-c", "init.defaultBranch=main", ...args], { cwd, env: gitEnv, encoding: "utf8", stdio: "pipe", windowsHide: true }).trim();
    log(`images ready, test CA made (${RUN_IMAGE}, ${GITEA_IMAGE})`);

    // The project: a shell test runner printing TAP. main passes; `fail` breaks add(); `fork-pass` only edits the README.
    const src = join(work, "src");
    mkdirSync(src);
    const put = (f: string, s: string) => writeFileSync(join(src, f), s);
    git(["init", "-q"], src);
    put("math.sh", "add() { echo $(($1 + $2)); }\nsub() { echo $(($1 - $2)); }\n");
    put("test.sh", [". ./math.sh", "fail=0",
      'if [ "$(add 2 3)" = 5 ]; then echo "ok 1 - adds"; else echo "not ok 1 - adds"; fail=1; fi',
      'if [ "$(sub 5 3)" = 2 ]; then echo "ok 2 - subtracts"; else echo "not ok 2 - subtracts"; fail=1; fi',
      'echo "1..2"', "exit $fail", ""].join("\n"));
    put("README.md", "# app\n");
    git(["add", "-A"], src); git(["commit", "-q", "-m", "app with passing tests"], src);
    git(["checkout", "-q", "-b", "fail"], src);
    put("math.sh", "add() { echo $(($1 - $2)); }\nsub() { echo $(($1 - $2)); }\n");
    git(["commit", "-q", "-am", "add subtracts"], src);
    git(["checkout", "-q", "-b", "fork-pass", "main"], src);
    put("README.md", "# app\n\nFrom a fork.\n");
    git(["commit", "-q", "-am", "readme"], src);
    const sha = { main: git(["rev-parse", "main"], src), fail: git(["rev-parse", "fail"], src), forkPass: git(["rev-parse", "fork-pass"], src) };

    // ---------------------------------------------------------------------------------------------------------------
    // Local HTTPS git servers, one origin per provider, each answering only its provider's exact Authorization header.
    const gitServer = async (root: string, expected: string): Promise<{ origin: string; seen: Seen }> => {
      const seen: Seen = { ok: 0, refused: 0, paths: [] };
      const srv = https.createServer({ cert: ca, key }, (req, res) => {
        const u = new URL(req.url || "/", "https://local");
        if (req.headers.authorization !== expected) { seen.refused++; res.writeHead(401, { "www-authenticate": 'Basic realm="test"' }); res.end(); return; }
        seen.ok++;
        const path = decodeURIComponent(u.pathname);
        seen.paths.push(path);
        const h = (k: string) => { const v = req.headers[k]; return typeof v === "string" ? v : ""; };
        const env: NodeJS.ProcessEnv = { ...gitEnv, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: path, REQUEST_METHOD: req.method || "GET",
          QUERY_STRING: u.search.slice(1), CONTENT_TYPE: h("content-type"), REMOTE_ADDR: "127.0.0.1",
          ...(h("content-length") ? { CONTENT_LENGTH: h("content-length") } : {}), ...(h("content-encoding") ? { HTTP_CONTENT_ENCODING: h("content-encoding") } : {}),
          ...(h("git-protocol") ? { GIT_PROTOCOL: h("git-protocol") } : {}) };
        const p = spawn("git", ["http-backend"], { env, windowsHide: true });
        req.pipe(p.stdin);
        let head = Buffer.alloc(0);
        let sent = false;
        p.stdout.on("data", (d: Buffer) => {
          if (sent) { res.write(d); return; }
          head = Buffer.concat([head, d]);
          const crlf = head.indexOf("\r\n\r\n"), lf = head.indexOf("\n\n");
          const [end, sep] = crlf >= 0 && (lf < 0 || crlf < lf) ? [crlf, 4] : lf >= 0 ? [lf, 2] : [-1, 0];
          if (end < 0) return;
          let status = 200;
          const headers: Record<string, string> = {};
          for (const l of head.subarray(0, end).toString().split(/\r?\n/)) {
            const i = l.indexOf(":");
            if (i < 0) continue;
            const k = l.slice(0, i).trim(), v = l.slice(i + 1).trim();
            if (k.toLowerCase() === "status") status = parseInt(v, 10); else headers[k] = v;
          }
          res.writeHead(status, headers);
          sent = true;
          res.write(head.subarray(end + sep));
        });
        p.stderr.on("data", () => {});
        p.on("close", () => { if (!sent) res.writeHead(500); res.end(); });
      });
      srv.listen(0, "127.0.0.1");
      await once(srv, "listening");
      servers.push(srv);
      return { origin: `https://localhost:${(srv.address() as AddressInfo).port}`, seen };
    };
    // A bare repository at `path` under the provider's root, with refs pointing at the project's commits.
    const bare = (root: string, path: string, refs: Record<string, string>) => {
      const dir = join(root, ...path.split("/"));
      mkdirSync(dir, { recursive: true });
      git(["init", "-q", "--bare", dir]);
      git(["push", "-q", dir, ...Object.entries(refs).map(([from, to]) => `${from}:${to}`)], src);
    };
    const b64 = (s: string) => Buffer.from(s).toString("base64");
    const tok = { github: "ghs_live_github", gitlab: "glpat-live-gitlab", bitbucketdc: "dc-live-token", bitbucket: "bb-live-token", azure: "az-live-pat", forgejo: "fj-live-token" };
    const expected = {
      github: `Basic ${b64(`x-access-token:${tok.github}`)}`,
      gitlab: `Basic ${b64(`oauth2:${tok.gitlab}`)}`,
      bitbucketdc: `Bearer ${tok.bitbucketdc}`,
      bitbucket: `Basic ${b64(`x-token-auth:${tok.bitbucket}`)}`,
      azure: `Basic ${b64(`:${tok.azure}`)}`,
      forgejo: `token ${tok.forgejo}`,
    };
    const roots = Object.fromEntries(Object.keys(expected).map((id) => [id, join(work, "srv", id)])) as Record<keyof typeof expected, string>;
    bare(roots.github, "acme/app.git", { main: "refs/heads/main", fail: "refs/pull/7/head", "fork-pass": "refs/pull/8/head" });
    bare(roots.gitlab, "grp/sub/app.git", { main: "refs/heads/main", fail: "refs/merge-requests/7/head", "fork-pass": "refs/merge-requests/8/head" });
    bare(roots.bitbucketdc, "scm/PROJ/app.git", { main: "refs/heads/main", fail: "refs/pull-requests/7/from", "fork-pass": "refs/pull-requests/8/from" });
    bare(roots.forgejo, "acme/app.git", { main: "refs/heads/main", fail: "refs/pull/7/head", "fork-pass": "refs/pull/8/head" });
    bare(roots.bitbucket, "acme/app.git", { main: "refs/heads/main", fail: "refs/heads/fix/#7-add" });
    bare(roots.bitbucket, "forker/app-fork.git", { main: "refs/heads/main", "fork-pass": "refs/heads/fork-pass" });
    bare(roots.azure, "org/My Project/_git/app", { main: "refs/heads/main", fail: "refs/heads/fail" });
    bare(roots.azure, "org/Forks/_git/app-fork", { main: "refs/heads/main", "fork-pass": "refs/heads/fork-pass" });
    const local = Object.fromEntries(await Promise.all(Object.entries(expected).map(async ([id, h]) => [id, await gitServer(roots[id as keyof typeof expected], h)]))) as Record<keyof typeof expected, { origin: string; seen: Seen }>;
    log("local HTTPS git servers up with each provider's ref layout");

    // ---------------------------------------------------------------------------------------------------------------
    // Disposable Gitea over HTTPS: private repository, a failing same-repository PR, a passing PR from a fork.
    const freePort = () => new Promise<number>((res) => { const s = https.createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as AddressInfo).port; s.close(() => res(p)); }); });
    const gport = await freePort(), appPort = await freePort();
    const gitea = `https://localhost:${gport}`; // a DNS name: schannel (git on Windows) will not match an IP address
    // the key goes in with docker cp (a bind mount keeps the host's owner and mode, which Gitea's user may not read)
    docker(["create", "--rm", "--name", container, "-p", `127.0.0.1:${gport}:${gport}`, "-p", `127.0.0.1:${appPort}:4747`, // 4747: the CodeOtter container joins this network
      "-e", `GITEA__server__HTTP_PORT=${gport}`,
      "-e", "GITEA__security__INSTALL_LOCK=true", "-e", "GITEA__database__DB_TYPE=sqlite3", "-e", "GITEA__service__DISABLE_REGISTRATION=true",
      "-e", "GITEA__server__PROTOCOL=https", "-e", "GITEA__server__CERT_FILE=/tls/cert.pem", "-e", "GITEA__server__KEY_FILE=/tls/key.pem",
      "-e", `GITEA__server__ROOT_URL=${gitea}/`, GITEA_IMAGE]);
    giteaStarted = true;
    docker(["cp", `${tls}${process.platform === "win32" ? "\\" : "/"}.`, `${container}:/tls`]);
    docker(["start", container]);
    const call = (method: string, path: string, auth: string, body?: unknown) => new Promise<{ status: number; json: Json }>((res, rej) => {
      const r = https.request(`${gitea}/api/v1/${path}`, { method, ca, headers: { authorization: auth, "content-type": "application/json" }, timeout: 15000 }, (resp) => {
        let text = "";
        resp.on("data", (d) => { text += d; });
        resp.on("end", () => { try { res({ status: resp.statusCode || 0, json: text ? JSON.parse(text) as Json : {} }); } catch { res({ status: resp.statusCode || 0, json: {} }); } });
      });
      r.on("error", rej);
      r.on("timeout", () => r.destroy(new Error("timeout")));
      r.end(body === undefined ? undefined : JSON.stringify(body));
    });
    for (let i = 0; ; i++) {
      if ((await call("GET", "version", "").catch(() => ({ status: 0 }))).status === 200) break;
      if (i > 120) throw new Error(`Gitea did not start: ${docker(["logs", container]).slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 500));
    }
    const password = `Sbx-${randomBytes(12).toString("hex")}`;
    docker(["exec", "--user", "git", container, "gitea", "--config", "/data/gitea/conf/app.ini", "admin", "user", "create", "--username", "reviewer", "--password", password, "--email", "reviewer@example.test", "--admin", "--must-change-password=false"]);
    const admin = `Basic ${b64(`reviewer:${password}`)}`;
    const ok = async (method: string, path: string, body?: unknown): Promise<Json> => {
      const r = await call(method, path, admin, body);
      assert(r.status >= 200 && r.status < 300, `${method} ${path}: ${r.status} ${JSON.stringify(r.json).slice(0, 300)}`);
      return r.json;
    };
    // the token the sandbox fetches with can only read repositories
    const readToken = String((await ok("POST", "users/reviewer/tokens", { name: "sandbox-read", scopes: ["read:repository"] })).sha1);
    await ok("POST", "user/repos", { name: "app", private: true, default_branch: "main" });
    const pushAs = ["-c", `http.sslCAInfo=${join(tls, "cert.pem")}`, "-c", `http.extraHeader=Authorization: ${admin}`];
    git([...pushAs, "push", "-q", `${gitea}/reviewer/app.git`, "main", "fail"], src);
    await ok("POST", "orgs", { username: "forkers" });
    await ok("POST", "repos/reviewer/app/forks", { organization: "forkers" });
    git([...pushAs, "push", "-q", `${gitea}/forkers/app.git`, "fork-pass"], src);
    // Forgejo indexes pushed branches in the background: a pull request can 404 for a moment after the push
    const openPr = async (body: Json): Promise<Json> => {
      for (let i = 0; ; i++) {
        const r = await call("POST", "repos/reviewer/app/pulls", admin, body);
        if (r.status === 201 || i > 40) return ok("GET", `repos/reviewer/app/pulls/${Number(r.json.number) || 0}`);
        await new Promise((res) => setTimeout(res, 500));
      }
    };
    const pr1 = await openPr({ title: "Add subtracts", head: "fail", base: "main" });
    const pr2 = await openPr({ title: "Readme from a fork", head: "forkers:fork-pass", base: "main" });
    log(`${SERVER} ${GITEA_IMAGE} over HTTPS: private repo, PR #${pr1.number} (same repository), PR #${pr2.number} (from forkers/app)`);

    // ---------------------------------------------------------------------------------------------------------------
    // CodeOtter, configured at these origins. config.ts reads the environment once, at import.
    Object.assign(process.env, {
      CODEOTTER_HOME: join(work, "home"), PR_SCORER_DATA: join(work, "home", "data"), REPO: "acme/app",
      GH_TOKEN: tok.github, GITEA_URL: gitea, GITEA_TOKEN: readToken, FORGEJO_URL: local.forgejo.origin, FORGEJO_TOKEN: tok.forgejo,
      GITLAB_URL: local.gitlab.origin, GITLAB_TOKEN: tok.gitlab, BITBUCKET_DC_URL: local.bitbucketdc.origin, BITBUCKET_DC_TOKEN: tok.bitbucketdc,
      BITBUCKET_TOKEN: tok.bitbucket, AZURE_DEVOPS_TOKEN: tok.azure, GIT_SSL_CAINFO: join(tls, "cert.pem"),
    });
    delete process.env.GITHUB_TOKEN;
    delete process.env.BITBUCKET_USER;
    const S: Sandbox = await import("../../core/sandbox.ts");
    S0 = S;
    const { prFetchSource, forgeOf } = await import("../../core/git.ts");
    const calls: Call[] = [];
    S.setSandboxSpawn((cmd: string, args: string[], opts: SpawnOptions): ChildProcess => {
      calls.push({ cmd, args, env: { ...(opts.env || {}) } });
      return spawn(cmd, args, opts);
    });
    const docker0 = await S.dockerStatus();
    assert(docker0.ok, docker0.error);
    log(`Docker ${docker0.version} reachable through the sandbox's own check`);

    const probe = [
      'echo "uid=$(id -u)"', 'echo "net=$(ls /sys/class/net | tr "\\n" " ")"', "awk '$2==\"/\"{print \"rootfs=\" substr($4,1,2)}' /proc/mounts",
      "grep -E '^(CapEff|NoNewPrivs):' /proc/self/status", "if [ -S /var/run/docker.sock ]; then echo sock=yes; else echo sock=no; fi",
      "env | sort", "cat .git/config", "sh test.sh",
    ].join("; ");
    const settings = { ...S.SANDBOX_DEFAULTS, enabled: true, image: RUN_IMAGE, setup: 'echo "setup-net=$(ls /sys/class/net | tr "\\n" " ")"', setupNetwork: true, test: probe, timeoutSec: 180 };
    const appToken = String((await ok("POST", "users/reviewer/tokens", { name: "app-read", scopes: ["read:repository", "read:issue", "read:user"] })).sha1);
    const tokens = [readToken, appToken, password, ...Object.values(tok)];
    const leaks = (s: string) => tokens.filter((t) => s.includes(t) || s.includes(b64(t)) || s.includes(b64(`x-access-token:${t}`)) || s.includes(b64(`oauth2:${t}`)) || s.includes(b64(`x-token-auth:${t}`)) || s.includes(b64(`:${t}`)));
    const mountOf = (args: string[]) => /source=([^,]+),/.exec(args[args.indexOf("--mount") + 1])![1];
    const exists = (name: string) => docker(["ps", "-a", "-q", "--filter", `name=^${name}$`]).trim() !== "";
    const containersOf = (from: number) => calls.slice(from).filter((c) => c.cmd === "docker" && c.args[0] === "run");

    // ---------------------------------------------------------------------------------------------------------------
    // Gitea, live: the adapter's normalization of the server's PR JSON, prFetchSource(), runSandbox().
    const giteaPr = async (n: number) => forgeOf("gitea~reviewer/app").normalize((await ok("GET", `repos/reviewer/app/pulls/${n}`)), "gitea~reviewer/app");
    const p1 = await giteaPr(Number(pr1.number)), p2 = await giteaPr(Number(pr2.number));
    assert.equal(p1.headRefOid, sha.fail);
    assert.equal(p2.headRepo, "gitea~forkers/app");
    const before = calls.length;
    const r1 = await S.runSandbox({ settings, sha: p1.headRefOid, source: () => prFetchSource(p1), files: ["math.sh"] });
    assert.equal(r1.status, "failed", r1.error);
    assert.equal(r1.exitCode, 1);
    assert.deepEqual(r1.failedTests, ["adds"]);
    assert.match(r1.output, /not ok 1 - adds/);
    // inside the container: no network for the test step, read-only root, no capabilities, no_new_privs, non-root,
    // no Docker socket, no token anywhere it can see
    const isolated = (out: string): number => {
      assert.match(out, /setup-net=.*eth0/, "setup had the network the admin turned on");
      assert.match(out, /\nnet=lo \n/, "test step: loopback only");
      assert.match(out, /rootfs=ro/);
      assert.match(out, /CapEff:\s+0000000000000000/);
      assert.match(out, /NoNewPrivs:\s+1/);
      assert.match(out, /sock=no/);
      const uid = Number(/uid=(\d+)/.exec(out)![1]);
      assert.notEqual(uid, 0, "non-root");
      assert.deepEqual(leaks(out), [], "no token in the container's environment or .git");
      return uid;
    };
    const uidIn = isolated(r1.output);
    assert.deepEqual(r1.steps.map((s) => [s.step, s.network, s.exitCode]), [["setup", true, 0], ["test", false, 1]]);
    const runs1 = containersOf(before);
    assert.equal(runs1.length, 2);
    for (const c of runs1) {
      assert.equal(c.args[c.args.indexOf("--network") + 1], c === runs1[0] ? "bridge" : "none");
      for (const f of ["--read-only", "--rm"]) assert(c.args.includes(f), f);
      assert.equal(c.args[c.args.indexOf("--cap-drop") + 1], "ALL");
      assert.equal(c.args[c.args.indexOf("--security-opt") + 1], "no-new-privileges");
      assert(!existsSync(mountOf(c.args)), "temp tree removed");
      assert(!exists(c.args[c.args.indexOf("--name") + 1]), "container removed");
    }
    log(`${SERVER} PR #${p1.number} (same repository): failed as expected, failed tests [${r1.failedTests.join(", ")}], uid ${uidIn}, test step loopback only, rootfs ro, CapEff 0, NoNewPrivs 1`);
    const r2 = await S.runSandbox({ settings, sha: p2.headRefOid, source: () => prFetchSource(p2), files: ["README.md"] });
    assert.equal(r2.status, "passed", r2.error);
    assert.equal(r2.exitCode, 0);
    log(`${SERVER} PR #${p2.number} (from a fork, fetched as refs/pull/${p2.number}/head on the base): passed`);
    // a wrong token is refused by the server: nothing runs
    const bad = await S.runSandbox({ settings, sha: p1.headRefOid, source: async () => ({ ...(await prFetchSource(p1)), header: "token wrong" }), files: [] });
    assert.equal(bad.status, "error");
    assert.match(bad.error || "", /git fetch/);
    assert.equal(bad.steps.length, 0);
    log(`${SERVER} with a wrong token: "${bad.error}", no container`);

    // ---------------------------------------------------------------------------------------------------------------
    // Every provider's layout at once: same-repository PRs fail, fork PRs pass, each result its own.
    const azureRepo = "azure~org/My Project/app";
    const bb = forgeOf("bitbucket~acme/app"), az = forgeOf(azureRepo);
    const bbSame = bb.normalize({ id: 7, source: { branch: { name: "fix/#7-add" }, repository: { links: { html: { href: "https://bitbucket.org/acme/app" } } } } }, "bitbucket~acme/app");
    const bbFork = bb.normalize({ id: 8, source: { branch: { name: "fork-pass" }, repository: { links: { html: { href: "https://bitbucket.org/forker/app-fork" } } } } }, "bitbucket~acme/app");
    const azSame = az.normalize({ pullRequestId: 7, sourceRefName: "refs/heads/fail" }, azureRepo);
    const azFork = az.normalize({ pullRequestId: 8, sourceRefName: "refs/heads/fork-pass", forkSource: { repository: { webUrl: "https://dev.azure.com/org/Forks/_git/app-fork" } } }, azureRepo);
    // fixed public origins keep their path and take the local server's origin
    const swap = (id: keyof typeof local) => async (pr: { url: string; number: number; headRepo?: string; headRefName?: string }) => {
      const s = await prFetchSource(pr);
      return { ...s, url: s.url.replace(/^https:\/\/(?:github\.com|bitbucket\.org|dev\.azure\.com)(?=\/)/, local[id].origin) };
    };
    type Case = { id: keyof typeof local; pr: { url: string; number: number; headRepo?: string; headRefName?: string }; sha: string; want: "passed" | "failed"; ref: string; path: string };
    const cases: Case[] = [
      { id: "github", pr: { url: "https://github.com/acme/app/pull/7", number: 7 }, sha: sha.fail, want: "failed", ref: "refs/pull/7/head", path: "/acme/app.git" },
      { id: "github", pr: { url: "https://github.com/acme/app/pull/8", number: 8 }, sha: sha.forkPass, want: "passed", ref: "refs/pull/8/head", path: "/acme/app.git" },
      { id: "gitlab", pr: { url: `${local.gitlab.origin}/grp/sub/app/-/merge_requests/7`, number: 7 }, sha: sha.fail, want: "failed", ref: "refs/merge-requests/7/head", path: "/grp/sub/app.git" },
      { id: "gitlab", pr: { url: `${local.gitlab.origin}/grp/sub/app/-/merge_requests/8`, number: 8, headRepo: "gitlab~forker/app" }, sha: sha.forkPass, want: "passed", ref: "refs/merge-requests/8/head", path: "/grp/sub/app.git" },
      { id: "bitbucketdc", pr: { url: `${local.bitbucketdc.origin}/projects/PROJ/repos/app/pull-requests/7`, number: 7 }, sha: sha.fail, want: "failed", ref: "refs/pull-requests/7/from", path: "/scm/PROJ/app.git" },
      { id: "bitbucketdc", pr: { url: `${local.bitbucketdc.origin}/projects/PROJ/repos/app/pull-requests/8`, number: 8, headRepo: "bitbucketdc~~FORKER/app" }, sha: sha.forkPass, want: "passed", ref: "refs/pull-requests/8/from", path: "/scm/PROJ/app.git" },
      { id: "forgejo", pr: { url: `${local.forgejo.origin}/acme/app/pulls/7`, number: 7 }, sha: sha.fail, want: "failed", ref: "refs/pull/7/head", path: "/acme/app.git" },
      { id: "forgejo", pr: { url: `${local.forgejo.origin}/acme/app/pulls/8`, number: 8, headRepo: "forgejo~forker/app" }, sha: sha.forkPass, want: "passed", ref: "refs/pull/8/head", path: "/acme/app.git" },
      { id: "bitbucket", pr: bbSame, sha: sha.fail, want: "failed", ref: "refs/heads/fix/#7-add", path: "/acme/app.git" },
      { id: "bitbucket", pr: bbFork, sha: sha.forkPass, want: "passed", ref: "refs/heads/fork-pass", path: "/forker/app-fork.git" },
      { id: "azure", pr: azSame, sha: sha.fail, want: "failed", ref: "refs/heads/fail", path: "/org/My Project/_git/app" },
      { id: "azure", pr: azFork, sha: sha.forkPass, want: "passed", ref: "refs/heads/fork-pass", path: "/org/Forks/_git/app-fork" },
    ];
    const quick = { ...settings, setup: "", test: "sh test.sh" };
    const from = calls.length;
    const results = await Promise.all(cases.map(async (c) => {
      const source = await swap(c.id)(c.pr);
      assert.equal(source.ref, c.ref, `${c.id} #${c.pr.number} ref`);
      assert.equal(decodeURIComponent(new URL(source.url).pathname), c.path, `${c.id} #${c.pr.number} path`);
      return { c, r: await S.runSandbox({ settings: quick, sha: c.sha, source, files: [] }) };
    }));
    for (const { c, r } of results) {
      assert.equal(r.status, c.want, `${c.id} #${c.pr.number}: ${r.error || r.output.slice(-300)}`);
      assert.equal(r.sha, c.sha);
      assert.deepEqual(r.failedTests, c.want === "failed" ? ["adds"] : [], `${c.id} #${c.pr.number}`);
    }
    for (const id of Object.keys(local) as (keyof typeof local)[]) {
      assert(local[id].seen.ok > 0, `${id} server reached`);
      assert.equal(local[id].seen.refused, 0, `${id}: every request carried ${id}'s Authorization header`);
    }
    const sbxRuns = containersOf(from);
    assert.equal(sbxRuns.length, cases.length);
    assert.equal(new Set(sbxRuns.map((c) => c.args[c.args.indexOf("--name") + 1])).size, cases.length, "one container per run");
    assert.equal(new Set(sbxRuns.map((c) => mountOf(c.args))).size, cases.length, "one temp tree per run");
    for (const c of sbxRuns) assert(!existsSync(mountOf(c.args)), "temp tree removed");
    log(`${cases.length} concurrent runs across GitHub, GitLab, Bitbucket DC, Forgejo, Bitbucket Cloud, Azure DevOps layouts: ${results.map(({ c, r }) => `${c.id}#${c.pr.number}=${r.status}`).join(" ")}`);

    // No token on any docker argv or in docker's environment; git had it in its environment only.
    for (const c of calls) {
      assert.deepEqual(c.args.flatMap(leaks), [], `${c.cmd} argv`);
      if (c.cmd === "docker") assert.deepEqual(Object.values(c.env).flatMap((v) => (v ? leaks(v) : [])), [], "docker environment");
    }
    assert(calls.some((c) => c.cmd === "git" && c.args.includes("fetch") && /^Authorization: /.test(String(c.env.GIT_CONFIG_VALUE_0))));
    log(`${calls.filter((c) => c.cmd === "docker" && c.args[0] === "run").length} docker runs, ${calls.filter((c) => c.cmd === "git").length} git calls: no token on argv or in docker's environment`);

    // ---------------------------------------------------------------------------------------------------------------
    // Time-out and cancel: the container and the temp tree are gone afterwards.
    const slow = { ...quick, test: "sleep 300", timeoutSec: 8 };
    let mark = calls.length;
    const timed = await S.runSandbox({ settings: slow, sha: p1.headRefOid, source: () => prFetchSource(p1), files: [] });
    assert.equal(timed.status, "timeout", timed.error);
    const [tRun] = containersOf(mark);
    const tName = tRun.args[tRun.args.indexOf("--name") + 1];
    assert(!exists(tName), "timed-out container removed");
    assert(!existsSync(mountOf(tRun.args)), "timed-out temp tree removed");
    assert.deepEqual(S.liveSandboxes(), []);
    log(`time-out after ${(timed.ms / 1000).toFixed(1)} s: container ${tName} and its temp tree removed`);

    mark = calls.length;
    const ac = new AbortController();
    const pending = S.runSandbox({ settings: { ...slow, timeoutSec: 120 }, sha: p1.headRefOid, source: () => prFetchSource(p1), files: [], signal: ac.signal });
    let cName = "";
    for (let i = 0; i < 600 && !cName; i++) {
      const [c] = containersOf(mark);
      const name = c ? c.args[c.args.indexOf("--name") + 1] : "";
      if (name && docker(["ps", "-q", "--filter", `name=^${name}$`, "--filter", "status=running"]).trim()) cName = name;
      else await new Promise((r) => setTimeout(r, 100));
    }
    assert(cName, "the cancelled run's container started");
    ac.abort();
    const cancelled = await pending;
    assert.equal(cancelled.status, "error");
    assert.match(cancelled.error || "", /Cancelled/);
    const [cRun] = containersOf(mark);
    assert(!exists(cName), "cancelled container removed");
    assert(!existsSync(mountOf(cRun.args)), "cancelled temp tree removed");
    log(`cancel while running: container ${cName} and its temp tree removed`);

    // Nothing this test started is left behind.
    const ours = new Set(calls.filter((c) => c.cmd === "docker" && c.args[0] === "run").map((c) => c.args[c.args.indexOf("--name") + 1]));
    const left = docker(["ps", "-a", "--filter", "label=codeotter.sandbox=1", "--format", "{{.Names}}"]).split("\n").filter((n) => ours.has(n.trim()));
    assert.deepEqual(left, []);
    log(`${ours.size} sandbox containers started, none left`);

    // ---------------------------------------------------------------------------------------------------------------
    // CodeOtter itself in a container, started with what the Compose files give it.
    if (!APP_IMAGE) { log("CODEOTTER_SANDBOX_IMAGE not set: containerized CodeOtter not tested"); return; }
    const root = join(import.meta.dirname, "..", "..");
    const compose = join(work, "compose");
    mkdirSync(compose);
    copyFileSync(join(root, "docker-compose.yml"), join(compose, "docker-compose.yml"));
    copyFileSync(join(root, "bin", "deploy", "sandbox.yml"), join(compose, "sandbox.yml"));
    writeFileSync(join(compose, ".env"), "");
    type Mount = { type: string; source: string; target: string };
    type Compose = { services: { codeotter: { environment?: Record<string, string>; volumes: Mount[] } }; volumes: Record<string, { name: string }> };
    const merged = (...files: string[]) => JSON.parse(docker(["compose", "--project-directory", compose, ...files.flatMap((f) => ["-f", join(compose, f)]), "config", "--format", "json"])) as Compose;
    const plain = merged("docker-compose.yml").services.codeotter;
    assert(!plain.volumes.some((v) => /docker/.test(v.source)), "the default Compose file gives CodeOtter no Docker socket");
    const opted = merged("docker-compose.yml", "sandbox.yml");
    const volumeName = opted.volumes.sandbox.name;
    const optIn = opted.services.codeotter;
    const extra = optIn.volumes.filter((v) => !plain.volumes.some((p) => p.target === v.target));
    assert.deepEqual(extra.map((v) => v.target).sort(), ["/sandbox", "/var/run/docker.sock"]);
    assert.equal(optIn.environment?.CODEOTTER_SANDBOX_VOLUME, volumeName);
    const optInArgs = [
      ...Object.entries(optIn.environment || {}).flatMap(([k, v]) => ["-e", `${k}=${v === volumeName ? appVolume : v}`]),
      ...extra.flatMap((v) => ["-v", `${v.type === "volume" ? appVolume : v.source}:${v.target}`]),
    ];
    // in Gitea's network namespace, so the server's own https://localhost:<port> links work in there too
    const startApp = async (args: string[]) => {
      docker(["create", "--name", appName, "--network", `container:${container}`, ...args,
        "-e", `GITEA_URL=${gitea}`, "-e", `GITEA_TOKEN=${appToken}`, "-e", "GIT_SSL_CAINFO=/tls/cert.pem", "-e", "NODE_EXTRA_CA_CERTS=/tls/cert.pem",
        "-e", `PB_ADMIN_PASSWORD=${password}`, "-e", "CODEOTTER_UPDATE_CHECK=0", "-e", "REPO=acme/app",
        "-e", "LLM_BASE_URL=http://127.0.0.1:9099/v1", "-e", "LLM_MODEL=fixture", "-e", "LLM_API_KEY=fixture", APP_IMAGE]);
      docker(["cp", `${tls}${process.platform === "win32" ? "\\" : "/"}.`, `${appName}:/tls`]);
      docker(["start", appName]);
      for (let i = 0; !(await fetch(`http://127.0.0.1:${appPort}/healthz`).catch(() => null))?.ok; i++) {
        if (i > 120) throw new Error(`CodeOtter did not start: ${docker(["logs", appName]).slice(-2000)}`);
        await new Promise((r) => setTimeout(r, 500));
      }
    };
    const app = async <T>(path: string, body?: unknown): Promise<T> => {
      // one connection each: the docker() calls block this process past the server's keep-alive
      const headers = { "content-type": "application/json", connection: "close" };
      const r = await fetch(`http://127.0.0.1:${appPort}${path}`, body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) });
      const text = await r.text();
      if (!r.ok) throw new Error(`${path}: ${r.status} ${text.slice(0, 500)}`);
      return JSON.parse(text) as T;
    };
    const repoId = "gitea~reviewer/app";
    const repoPage = `/api/settings/repo?org=gitea~reviewer&repo=${encodeURIComponent(repoId)}`;
    type Page = { values: { sandbox: { docker?: string; enabled: boolean } } };
    const onboard = () => app("/api/settings/repos?org=gitea~reviewer", { repos: { list: [], add: `${gitea}/reviewer/app` } });
    const sandboxSettings = { enabled: true, image: RUN_IMAGE, setup: settings.setup, setupNetwork: true, test: `ls -A /sandbox; ${probe}`, targets: "", timeoutSec: 120 };

    await startApp([]);
    await onboard();
    assert.match((await app<Page>(repoPage)).values.sandbox.docker || "", /no Docker socket.*Render, Railway/);
    await assert.rejects(app(repoPage, { sandbox: sandboxSettings }), /no Docker socket/);
    docker(["rm", "-f", "-v", appName]);
    log("containerized, default Compose file: settings say the container has no Docker socket, enabling refused");

    await startApp(optInArgs);
    await onboard();
    assert.equal((await app<Page>(repoPage)).values.sandbox.docker, undefined);
    await app(repoPage, { sandbox: sandboxSettings });
    assert.equal((await app<Page>(repoPage)).values.sandbox.enabled, true);
    const answer = JSON.stringify({ summary: "Arithmetic.", verdict: "comment", scores: { quality: 60, correctness_risk: 50, test_coverage: 50, readability: 80, pr_hygiene: 80, blast_radius: 10 }, walkthrough: [], findings: [] });
    docker(["exec", "-d", appName, "node", "-e", `require("http").createServer((q,r)=>{r.setHeader("content-type","application/json");q.resume().on("end",()=>r.end(JSON.stringify({choices:[{message:{content:process.argv[1]}}]})))}).listen(9099,"127.0.0.1")`, answer]);
    const siblings = () => docker(["ps", "-a", "-q", "--filter", "label=codeotter.sandbox=1", "--filter", `volume=${appVolume}`]).trim();
    const trees = () => docker(["run", "--rm", "-v", `${appVolume}:/sandbox`, RUN_IMAGE, "ls", "-A", "/sandbox"]).trim();
    type Scored = { sandbox?: import("../../core/sandbox.ts").SandboxRun };
    const score = (n: unknown) => app<Scored>(`/api/score?org=gitea~reviewer&pr=${encodeURIComponent(`${gitea}/reviewer/app/pulls/${Number(n)}`)}`);
    const c1 = (await score(pr1.number)).sandbox!;
    assert.equal(c1.status, "failed", c1.error);
    assert.deepEqual([c1.exitCode, c1.failedTests], [1, ["adds"]]);
    assert.match(c1.output, /ls: \/sandbox: No such file/, "the test container sees only its own tree");
    const cUid = isolated(c1.output);
    const c2 = (await score(pr2.number)).sandbox!;
    assert.equal(c2.status, "passed", c2.error);
    assert.equal(c2.exitCode, 0);
    isolated(c2.output);
    assert.equal(siblings(), "");
    assert.equal(trees(), "");
    log(`containerized, docker-compose.yml + sandbox.yml: enabled in settings; PR #${c1.sha.slice(0, 7)} failed [${c1.failedTests.join(", ")}], fork PR ${c2.sha.slice(0, 7)} passed; uid ${cUid}, loopback only, rootfs ro, CapEff 0, no socket, no tokens; volume empty`);

    // Time-out and cancel, with the image's own module.
    const inside = `const S = await import("/app/core/sandbox.ts");
      const i = JSON.parse(process.env.RUN_INPUT), ac = new AbortController();
      if (i.abortMs) setTimeout(() => ac.abort(), i.abortMs);
      const r = await S.runSandbox({ ...i, files: [], signal: ac.signal });
      console.log(JSON.stringify(r)); process.exit(0);`;
    const runInside = (i: Record<string, unknown>) => JSON.parse(docker(["exec", "-e", `RUN_INPUT=${JSON.stringify(i)}`, appName, "node", "--input-type=module", "-e", inside]).trim().split("\n").pop()!) as import("../../core/sandbox.ts").SandboxRun;
    const source = await prFetchSource(p1);
    const cTimed = runInside({ settings: slow, sha: sha.fail, source });
    assert.equal(cTimed.status, "timeout", cTimed.error);
    assert.deepEqual([siblings(), trees()], ["", ""], "timed-out container and tree removed");
    const cCancelled = runInside({ settings: { ...slow, timeoutSec: 120 }, sha: sha.fail, source, abortMs: 5000 });
    assert.match(cCancelled.error || "", /Cancelled/);
    assert.equal(cCancelled.steps.length, 1, "cancelled while the test step ran");
    assert.deepEqual([siblings(), trees()], ["", ""], "cancelled container and tree removed");
    log("containerized: time-out and cancel leave no container and an empty volume");

    // Stopping CodeOtter (an update restarts it) mid-run: the sibling would outlive it.
    await app(repoPage, { sandbox: { ...sandboxSettings, setup: "", test: "sleep 300" } });
    const interrupted = app(`/api/score?force=1&org=gitea~reviewer&pr=${encodeURIComponent(`${gitea}/reviewer/app/pulls/${Number(pr1.number)}`)}`).catch(() => null);
    for (let i = 0; !siblings(); i++) { if (i > 100) throw new Error("the interrupted run never started"); await new Promise((r) => setTimeout(r, 200)); }
    assert.notEqual(trees(), "");
    docker(["stop", "-t", "30", appName]);
    await interrupted;
    assert.deepEqual([siblings(), trees()], ["", ""], "stopped mid-run: container and tree removed");
    log("containerized: docker stop mid-run leaves no container and an empty volume");
  } finally {
    S0?.setSandboxSpawn(null);
    for (const s of servers) { s.closeAllConnections(); s.close(); }
    if (APP_IMAGE) {
      try { docker(["rm", "-f", "-v", appName], 60000); } catch {}
      try { docker(["volume", "rm", "-f", appVolume], 60000); } catch {}
    }
    if (giteaStarted) { try { docker(["rm", "-f", "-v", container], 60000); } catch {} }
    if (!work.startsWith(join(tmpdir(), "codeotter-live-sbx-"))) throw new Error("Unsafe cleanup path");
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
