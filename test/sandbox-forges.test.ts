// Sandbox head fetch on every provider: what each adapter's fetchSource() names (URL on the provider's own origin, the
// Authorization header in the provider's scheme, the ref holding the PR head) for same-repository and fork pull requests,
// which refs and URLs the checkout refuses, and that no token ever reaches docker's argv or a container's environment.
// child_process is stubbed (setSandboxSpawn): nothing runs docker or git, nothing leaves the machine. The live run
// against a Docker daemon is test/integration/sandbox.test.ts.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import type { ChildProcess, SpawnOptions } from "node:child_process";

interface Call { cmd: string; args: string[]; env: NodeJS.ProcessEnv }
const b64 = (s: string) => Buffer.from(s).toString("base64");

test("sandbox head fetch on every provider", async (ctx) => {
  const home = mkdtempSync(join(tmpdir(), "codeotter-sbx-forges-"));
  process.env.CODEOTTER_HOME = home;
  process.env.PR_SCORER_DATA = join(home, "data");
  process.env.REPO = "acme/app"; // config.ts asks gh for the checkout's repository otherwise
  process.env.GH_TOKEN = "ghp_unit_token";
  delete process.env.GITHUB_TOKEN;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error("no network in this test"); }) as typeof fetch;
  const S = await import("../core/sandbox.ts");
  const { makeForge } = await import("../core/forges.ts");
  const { prFetchSource } = await import("../core/git.ts");
  type Kind = Parameters<typeof makeForge>[1]["kind"];
  const forge = (id: string, kind: Kind, url: string, token: string, more: { user?: string; fixed?: boolean } = {}) => makeForge(id, { kind, label: id, url, token, ...more });

  try {
    // GitHub: refs/pull/<n>/head on github.com (forks included: the base repository keeps every PR head), the token as
    // x-access-token Basic, which git accepts for installation tokens, OAuth tokens and PATs alike.
    const gh = await prFetchSource({ url: "https://github.com/acme/app/pull/7", number: 7, headRepo: "evil/fork", headRefName: "x" });
    assert.deepEqual(gh, { url: "https://github.com/acme/app.git", header: `Basic ${b64("x-access-token:ghp_unit_token")}`, ref: "refs/pull/7/head" });
    ctx.diagnostic("GitHub: refs/pull/7/head, x-access-token Basic, fork head from the base repository");

    // Forgejo and Gitea: the base repository's refs/pull/<n>/head, even for a fork; `token <t>`.
    for (const [id, token] of [["forgejo", "fj_unit"], ["gitea", "gt_unit"]] as const) {
      const f = forge(id, "gitea", `https://${id}.test`, token);
      const fork = f.normalize({ number: 7, head: { ref: "feat", sha: "a".repeat(40), repo: { full_name: "evil/app" } } }, `${id}~acme/app`);
      assert.equal(fork.headRepo, `${id}~evil/app`);
      const src = f.fetchSource(`${id}~acme/app`, 7, fork);
      assert.deepEqual(src, { url: `https://${id}.test/acme/app.git`, header: `token ${token}`, ref: "refs/pull/7/head" });
    }
    ctx.diagnostic("Forgejo / Gitea: refs/pull/7/head on the base repository for forks, token header");

    // GitLab: refs/merge-requests/<n>/head on the target project (a fork's MR head is kept there too), oauth2 Basic; nested
    // groups keep their path.
    const gl = forge("gitlab", "gitlab", "https://gitlab.test", "glpat_unit");
    assert.deepEqual(gl.fetchSource("gitlab~grp/sub/app", 7, { headRepo: "gitlab~evil/app", headRefName: "feat" }),
      { url: "https://gitlab.test/grp/sub/app.git", header: `Basic ${b64("oauth2:glpat_unit")}`, ref: "refs/merge-requests/7/head" });
    ctx.diagnostic("GitLab: refs/merge-requests/7/head on the target project, oauth2 Basic");

    // Bitbucket Data Center: /scm/<PROJECT>/<repo>.git, refs/pull-requests/<n>/from (kept on the target for forks), Bearer.
    const dc = forge("bitbucketdc", "bitbucketdc", "https://bbdc.test", "dc_unit");
    const dcFork = dc.normalize({ id: 7, fromRef: { displayId: "feat", latestCommit: "a".repeat(40), repository: { project: { key: "~EVIL" }, slug: "app" } } }, "bitbucketdc~PROJ/app");
    assert.equal(dcFork.headRepo, "bitbucketdc~~EVIL/app");
    assert.deepEqual(dc.fetchSource("bitbucketdc~PROJ/app", 7, dcFork), { url: "https://bbdc.test/scm/PROJ/app.git", header: "Bearer dc_unit", ref: "refs/pull-requests/7/from" });
    ctx.diagnostic("Bitbucket Data Center: refs/pull-requests/7/from on the target, Bearer");

    // Bitbucket Cloud: no pull refs; the source branch, from the fork when there is one, on bitbucket.org only. Access
    // tokens are x-token-auth; an API token (account email set) is x-bitbucket-api-token-auth.
    const bb = forge("bitbucket", "bitbucket", "https://bitbucket.org", "bb_unit", { fixed: true });
    const bbSame = bb.normalize({ id: 7, source: { branch: { name: "feature/#12-fix" }, repository: { links: { html: { href: "https://bitbucket.org/acme/app" } } } } }, "bitbucket~acme/app");
    assert.deepEqual(bb.fetchSource("bitbucket~acme/app", 7, bbSame), { url: "https://bitbucket.org/acme/app.git", header: `Basic ${b64("x-token-auth:bb_unit")}`, ref: "refs/heads/feature/#12-fix" });
    const bbFork = bb.normalize({ id: 7, source: { branch: { name: "feat" }, repository: { links: { html: { href: "https://bitbucket.org/forker/app-fork" } } } } }, "bitbucket~acme/app");
    assert.equal(bbFork.headRepo, "bitbucket~forker/app-fork");
    assert.equal(bb.fetchSource("bitbucket~acme/app", 7, bbFork).url, "https://bitbucket.org/forker/app-fork.git");
    const bbApi = forge("bitbucket", "bitbucket", "https://bitbucket.org", "bb_unit", { fixed: true, user: "me@example.test" });
    assert.equal(bbApi.fetchSource("bitbucket~acme/app", 7, bbSame).header, `Basic ${b64("x-bitbucket-api-token-auth:bb_unit")}`);
    // a fork named by an untrusted full_name that is not workspace/repo, another provider's repository, or no branch: refused
    const odd = bb.normalize({ id: 7, source: { branch: { name: "feat" }, repository: { full_name: "evil/../../x" } } }, "bitbucket~acme/app");
    assert.throws(() => bb.fetchSource("bitbucket~acme/app", 7, odd), /Not a head repository/);
    assert.throws(() => bb.fetchSource("bitbucket~acme/app", 7, { headRepo: "gitea~acme/app", headRefName: "feat" }), /Not a head repository/);
    assert.throws(() => bb.fetchSource("bitbucket~acme/app", 7, { headRepo: "bitbucket~acme/app", headRefName: "" }), /no source branch/);
    ctx.diagnostic("Bitbucket Cloud: source branch, fork repository, x-token-auth / x-bitbucket-api-token-auth; odd forks refused");

    // Azure DevOps: no head ref (refs/pull/<n>/merge is a merge commit); the source branch, from the fork when there is
    // one, on dev.azure.com; the PAT as Basic with an empty user. Project names with spaces are encoded.
    const az = forge("azure", "azure", "https://dev.azure.com", "az_unit", { fixed: true });
    const azSame = az.normalize({ pullRequestId: 7, sourceRefName: "refs/heads/feat", targetRefName: "refs/heads/main" }, "azure~org/My Project/app");
    assert.deepEqual(az.fetchSource("azure~org/My Project/app", 7, azSame), { url: "https://dev.azure.com/org/My%20Project/_git/app", header: `Basic ${b64(":az_unit")}`, ref: "refs/heads/feat" });
    const azFork = az.normalize({ pullRequestId: 7, sourceRefName: "refs/heads/feat", forkSource: { repository: { webUrl: "https://dev.azure.com/org/Forks/_git/app-fork" } } }, "azure~org/My Project/app");
    assert.equal(azFork.headRepo, "azure~org/Forks/app-fork");
    assert.equal(az.fetchSource("azure~org/My Project/app", 7, azFork).url, "https://dev.azure.com/org/Forks/_git/app-fork");
    assert.throws(() => az.fetchSource("azure~org/My Project/app", 7, { headRepo: "azure~org/only-two", headRefName: "feat" }), /Not a head repository/);
    ctx.diagnostic("Azure DevOps: source branch, fork repository, PAT Basic");

    // Refs the checkout takes: the namespaces above, spelled as git accepts them; never an option, refspec or traversal.
    for (const ok of ["refs/pull/7/head", "refs/merge-requests/7/head", "refs/pull-requests/7/from", "refs/heads/feature/#12-fix", "refs/heads/user@x", "refs/heads/fix+1", "refs/heads/café"]) assert(S.safeRef(ok), ok);
    for (const bad of ["refs/heads/", "refs/heads/-x", "refs/heads/+x", "refs/heads/a..b", "refs/heads/a:b", "refs/heads/a b", "refs/heads/x.lock", "refs/heads/x@{1}",
      "refs/heads/.x", "refs/heads/a/.x", "refs/heads/a/", "refs/heads/a.", "refs/heads/a//b", "refs/heads/@", "refs/heads/a\\b", "refs/heads/a~1", "refs/heads/a^", "refs/heads/a*", "refs/heads/a\nb", "refs/tags/v1", "--upload-pack=x"]) assert(!S.safeRef(bad), JSON.stringify(bad));
    ctx.diagnostic("refs: git's naming rules, no options, refspecs or traversal");

    // A full stubbed run per provider: the token is in git's environment only, never on any argv, never in docker's
    // environment or argv, and the container is told nothing but HOME and CI.
    const SHA = "c".repeat(40);
    const calls: Call[] = [];
    S.setSandboxSpawn((cmd: string, args: string[], opts: SpawnOptions): ChildProcess => {
      calls.push({ cmd, args, env: { ...(opts.env || {}) } });
      const p = new EventEmitter() as ChildProcess & EventEmitter;
      const stdout = new PassThrough(), stderr = new PassThrough();
      Object.assign(p, { stdout, stderr, kill: () => true });
      const out = cmd === "docker" && args[0] === "version" ? "29.0.0\n" : cmd === "docker" && args[0] === "info" ? "true true true\n" : args.includes("rev-parse") ? `${SHA}\n` : cmd === "docker" && args[0] === "run" ? "ok 1 - adds\n" : "";
      setImmediate(() => { stdout.end(out); stderr.end(); setImmediate(() => p.emit("close", 0)); });
      return p;
    });
    const settings = { ...S.SANDBOX_DEFAULTS, enabled: true, image: "alpine:3.20", setup: "true", setupNetwork: true, test: "sh test.sh" };
    const sources: [string, { url: string; header: string; ref: string }, string][] = [
      ["github", gh, "ghp_unit_token"],
      ["forgejo", forge("forgejo", "gitea", "https://forgejo.test", "fj_unit").fetchSource("forgejo~acme/app", 7, {}), "fj_unit"],
      ["gitea", forge("gitea", "gitea", "https://gitea.test", "gt_unit").fetchSource("gitea~acme/app", 7, {}), "gt_unit"],
      ["gitlab", gl.fetchSource("gitlab~grp/sub/app", 7, {}), "glpat_unit"],
      ["bitbucketdc", dc.fetchSource("bitbucketdc~PROJ/app", 7, {}), "dc_unit"],
      ["bitbucket", bb.fetchSource("bitbucket~acme/app", 7, bbFork), "bb_unit"],
      ["azure", az.fetchSource("azure~org/My Project/app", 7, azFork), "az_unit"],
    ];
    for (const [id, src, token] of sources) {
      calls.length = 0;
      const r = await S.runSandbox({ settings, sha: SHA, source: async () => src, files: [] });
      assert.equal(r.status, "passed", `${id}: ${r.error}`);
      const secrets = [token, src.header, src.header.split(" ")[1]];
      const leaks = (s: string) => secrets.some((x) => s.includes(x));
      const fetchCall = calls.find((c) => c.cmd === "git" && c.args.includes("fetch"));
      assert(fetchCall, id);
      assert.equal(fetchCall.env.GIT_CONFIG_VALUE_0, `Authorization: ${src.header}`, id);
      assert.equal(fetchCall.args.at(-1), src.ref, id);
      assert.equal(fetchCall.args.at(-2), src.url, id);
      for (const c of calls) {
        assert(!c.args.some(leaks), `${id}: token on ${c.cmd} argv`);
        if (c.cmd === "docker") assert(!Object.values(c.env).some((v) => v !== undefined && leaks(v)), `${id}: token in docker's environment`);
        if (c.cmd === "git" && c !== fetchCall) assert.equal(c.env.GIT_CONFIG_VALUE_0, `Authorization: ${src.header}`, id); // same env, never argv
      }
      const runs = calls.filter((c) => c.cmd === "docker" && c.args[0] === "run");
      assert.equal(runs.length, 2, id);
      for (const c of runs) assert.deepEqual(c.args.filter((_, i) => c.args[i - 1] === "--env"), ["HOME=/tmp", "CI=true"], id);
      assert.equal(runs[1].args[runs[1].args.indexOf("--network") + 1], "none", id);
    }
    ctx.diagnostic("every provider: token only in git's environment, never on argv or in docker's environment");

    // Credentials in the URL itself, a non-HTTPS URL or an unsafe ref: refused before git runs.
    calls.length = 0;
    const refused = async (src: { url: string; header: string; ref: string }) => (await S.runSandbox({ settings, sha: SHA, source: src, files: [] })).error || "";
    assert.match(await refused({ ...gh, url: "https://x-access-token:ghp_unit_token@github.com/acme/app.git" }), /credentials/);
    assert.match(await refused({ ...gh, url: "http://github.com/acme/app.git" }), /non-HTTPS/);
    assert.match(await refused({ ...gh, url: "https://github.com/acme/app.git --upload-pack=x" }), /non-HTTPS/);
    assert.match(await refused({ ...gh, ref: "refs/heads/a:refs/heads/b" }), /Refusing ref/);
    assert(!calls.some((c) => c.cmd === "git"), "git never ran for a refused source");
    ctx.diagnostic("credentials in the URL, plain HTTP and refspecs refused");

    // git's TLS trust for a self-hosted server behind a private CA reaches git; other host variables do not.
    const env = S.gitFetchEnv(gh, "/h", { PATH: "/bin", GIT_SSL_CAINFO: "/ca.pem", SSL_CERT_DIR: "/certs", GIT_SSL_NO_VERIFY: "1", GH_TOKEN: "t", HTTPS_PROXY: "http://u:p@proxy" });
    assert.equal(env.GIT_SSL_CAINFO, "/ca.pem");
    assert.equal(env.SSL_CERT_DIR, "/certs");
    assert.equal(env.GIT_SSL_NO_VERIFY, undefined);
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.HTTPS_PROXY, undefined);
    ctx.diagnostic("git gets the host's CA settings, nothing else");
  } finally {
    S.setSandboxSpawn(null);
    globalThis.fetch = realFetch;
    rmSync(home, { recursive: true, force: true });
  }
});
