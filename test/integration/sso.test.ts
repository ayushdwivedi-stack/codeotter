// Enterprise SSO against a live Keycloak: the real server (node core/server.ts) and the real PocketBase in a throwaway
// home, with every sign-in driven through the redirects a browser follows (start, Keycloak's login form, callback).
// Opt-in (CODEOTTER_LIVE_DOCKER=1, or `pnpm test:sso`); needs .pb/pocketbase[.exe] (or TEST_PB_BIN) and Docker, or a
// Keycloak that is already running: CODEOTTER_KEYCLOAK_URL with CODEOTTER_KEYCLOAK_ADMIN ("user:password"). Otherwise
// skipped. Written: a throwaway container, or two realms deleted at the end; two child processes on free ports; a temp
// directory.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const IMAGE = process.env.CODEOTTER_KEYCLOAK_IMAGE || "quay.io/keycloak/keycloak:26.8.2";
const RUNNING = (process.env.CODEOTTER_KEYCLOAK_URL || "").replace(/\/+$/, "");
const ROOT = join(import.meta.dirname, "..", "..");
const POCKETBASE = process.env.TEST_PB_BIN || join(ROOT, ".pb", process.platform === "win32" ? "pocketbase.exe" : "pocketbase");

function unavailable(): string {
  if (process.env.CODEOTTER_LIVE_DOCKER !== "1" && !process.argv.includes("--live")) return "set CODEOTTER_LIVE_DOCKER=1 (or pass --live) to run against a live Keycloak";
  if (!RUNNING) try { execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], { stdio: "pipe", windowsHide: true, timeout: 15000 }); } catch { return "no Docker daemon answered"; }
  try { execFileSync(POCKETBASE, ["--version"], { stdio: "pipe", windowsHide: true, timeout: 15000 }); } catch { return `no PocketBase binary at ${POCKETBASE} (set TEST_PB_BIN)`; }
  return "";
}
const skip = unavailable();

type Json = Record<string, unknown>;
type Account = { id: string; email: string; name: string; role: string; verified: boolean };
type Identity = { provider: string; recordRef: string };
type Row = { id: string; edited?: boolean; toggle?: boolean; cells: Record<string, { text?: string }>; settings: { values: Json } };
type Browser = ReturnType<typeof browser>;
type SignIn = { location: string; error: string; me: { id: string; role: string; email: string } | null; go: Browser };

const freePort = () => new Promise<number>((resolve, reject) => {
  const s = createServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => { const a = s.address(); s.close(() => (a && typeof a === "object" ? resolve(a.port) : reject(new Error("no port")))); });
});
async function until(what: string, seconds: number, ok: () => Promise<boolean>) {
  for (const end = Date.now() + seconds * 1000; ; ) {
    if (await ok().catch(() => false)) return;
    assert.ok(Date.now() < end, `${what} did not start`);
    await new Promise((r) => setTimeout(r, 500));
  }
}
// A browser for one person: cookies per origin, redirects handed back to the caller.
function browser() {
  const jar = new Map<string, Map<string, string>>();
  return async (url: string, init: RequestInit = {}): Promise<Response> => {
    const cookies = jar.get(new URL(url).origin) || new Map<string, string>();
    jar.set(new URL(url).origin, cookies);
    const r = await fetch(url, { ...init, redirect: "manual", headers: { ...init.headers, cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; ") }, signal: AbortSignal.timeout(30000) });
    for (const line of r.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(";");
      const at = pair.indexOf("=");
      if (attrs.some((a) => /^\s*max-age=0\s*$/i.test(a))) cookies.delete(pair.slice(0, at));
      else cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return r;
  };
}

test("enterprise SSO on a live Keycloak", { skip: skip || false, timeout: 10 * 60e3 }, async (ctx) => {
  const home = mkdtempSync(join(tmpdir(), "codeotter-live-sso-"));
  const run = randomBytes(4).toString("hex");
  const container = `codeotter-sso-${run}`;
  const docker = (args: string[], timeout = 60000) => execFileSync("docker", args, { encoding: "utf8", stdio: "pipe", windowsHide: true, timeout });
  const password = randomBytes(12).toString("hex");
  const [kcUser, kcPassword] = RUNNING ? (process.env.CODEOTTER_KEYCLOAK_ADMIN || "admin:admin").split(":") : ["admin", password];
  let cleanRealms = async () => {};
  const children = new Set<ChildProcess>();
  const stop = (p: ChildProcess) => new Promise<void>((resolve) => { children.delete(p); if (p.exitCode !== null || p.signalCode !== null) return resolve(); p.once("exit", () => resolve()); p.kill(); });
  let started = false;
  try {
    let keycloak = RUNNING;
    if (!keycloak) {
      docker(["pull", "-q", IMAGE], 600000);
      docker(["run", "--detach", "--rm", "--name", container, "--memory", "1g", "-p", "127.0.0.1::8080", "-e", "KC_BOOTSTRAP_ADMIN_USERNAME=admin", "-e", `KC_BOOTSTRAP_ADMIN_PASSWORD=${password}`, IMAGE, "start-dev"]);
      started = true;
      keycloak = `http://localhost:${docker(["port", container, "8080/tcp"]).trim().split("\n")[0].trim().split(":").pop()}`;
    }
    const [appPort, pbPort] = [await freePort(), await freePort()];
    const appUrl = `http://localhost:${appPort}`, pbUrl = `http://127.0.0.1:${pbPort}`;

    // ---- PocketBase, as bin/start.sh runs it, and the app ----
    const dirs = ["--dir", join(home, "pb_data"), "--migrationsDir", join(ROOT, "core", "pb_migrations")];
    const pbAdmin = { PB_ADMIN_EMAIL: "admin@codeotter.test", PB_ADMIN_PASSWORD: password };
    execFileSync(POCKETBASE, ["superuser", "upsert", pbAdmin.PB_ADMIN_EMAIL, password, ...dirs], { stdio: "pipe", windowsHide: true });
    children.add(spawn(POCKETBASE, ["serve", `--http=127.0.0.1:${pbPort}`, ...dirs], { stdio: "ignore", windowsHide: true }));
    await until("PocketBase", 30, async () => (await fetch(`${pbUrl}/api/health`)).ok);
    const startApp = async (env: Record<string, string> = {}) => {
      const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(PR_SCORER_|CODEOTTER_|FORGEJO_|GITEA_|GITLAB_|BITBUCKET_|AZURE_|RENDER_|RAILWAY_)/.test(k)));
      const p = spawn(process.execPath, [join(ROOT, "core", "server.ts")], { stdio: "ignore", windowsHide: true, env: { ...inherited, ...pbAdmin, CODEOTTER_HOME: home, PR_SCORER_DATA: join(home, "local"), PB_URL: pbUrl, PORT: String(appPort), APP_URL: appUrl, REPO: "acme/api", CODEOTTER_UPDATE_CHECK: "0", GH_TOKEN: "none", GITHUB_TOKEN: "", ...env } });
      children.add(p);
      await until("CodeOtter", 60, async () => (await fetch(`${appUrl}/healthz`)).ok);
      return p;
    };
    let app = await startApp();

    // ---- what is stored: accounts, identities and settings, read as PocketBase's superuser ----
    const su = await (await fetch(`${pbUrl}/api/collections/_superusers/auth-with-password`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identity: pbAdmin.PB_ADMIN_EMAIL, password }) })).json() as { token: string };
    const pb = async <T>(path: string, method = "GET", body?: unknown): Promise<T> => {
      const r = await fetch(`${pbUrl}/api/collections/${path}`, { method, headers: { authorization: su.token, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      assert.ok(r.ok, `${method} ${path}: ${r.status}`);
      return (r.status === 204 ? null : await r.json()) as T;
    };
    const accounts = async () => (await pb<{ items: Account[] }>("users/records?perPage=200&sort=created")).items;
    const identities = async () => (await pb<{ items: Identity[] }>("_externalAuths/records?perPage=200")).items;
    const setting = async <T>(key: string) => (await pb<{ items: { value: T }[] }>(`settings/records?filter=${encodeURIComponent(`key="${key}"`)}`)).items[0]?.value;

    // ---- Keycloak: a realm, a confidential client and its people ----
    await until("Keycloak", 180, async () => (await fetch(`${keycloak}/realms/master/.well-known/openid-configuration`)).ok);
    const kc = async (method: string, path: string, body?: unknown): Promise<Json[]> => {
      const t = await (await fetch(`${keycloak}/realms/master/protocol/openid-connect/token`, { method: "POST", body: new URLSearchParams({ grant_type: "password", client_id: "admin-cli", username: kcUser, password: kcPassword }) })).json() as { access_token: string };
      const r = await fetch(`${keycloak}/admin${path}`, { method, headers: { authorization: `Bearer ${t.access_token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const text = await r.text();
      assert.ok(r.ok, `${method} ${path}: ${r.status} ${text.slice(0, 300)}`);
      return text ? JSON.parse(text) as Json[] : [];
    };
    const clientSecret = randomBytes(16).toString("hex");
    const person = (email: string, emailVerified = true) => ({ username: email.replace("@", "."), email, emailVerified, enabled: true, firstName: email.split("@")[0], lastName: "Test", credentials: [{ type: "password", value: password, temporary: false }] });
    const realm = (name: string, users: unknown[]) => kc("POST", "/realms", { realm: name, enabled: true, users, clients: [{ clientId: "codeotter", secret: clientSecret, publicClient: false, standardFlowEnabled: true, redirectUris: [`${appUrl}/auth/callback`], attributes: { "pkce.code.challenge.method": "S256" } }] });
    const [acme, elsewhere] = [`acme-${run}`, `other-${run}`];
    if (RUNNING) cleanRealms = async () => { for (const name of [acme, elsewhere]) await kc("DELETE", `/realms/${name}`).catch((e: Error) => ctx.diagnostic(`realm ${name} left behind: ${e.message}`)); };
    await realm(acme, [person("olive@acme.test"), person("bob@acme.test"), person("carol@acme.test", false), person("dave@partner.test"), person("erin@acme.test"), person("frank@acme.test", false), person("mallory@evil.test")]);
    await realm(elsewhere, []);
    const issuer = `${keycloak}/realms/${acme}`;
    const version = ((await kc("GET", "/serverinfo")) as unknown as { systemInfo?: { version?: string } }).systemInfo?.version;
    ctx.diagnostic(`Keycloak ${version} at ${keycloak}: a realm with a confidential client that requires PKCE`);

    // ---- one sign-in, as a browser does it ----
    async function signIn(email: string): Promise<SignIn> {
      const go = browser();
      const start = await go(`${appUrl}/api/auth/start?provider=sso&back=/settings/accounts`);
      const { url, error } = await start.json() as { url: string; error?: string };
      assert.equal(start.status, 200, error);
      assert.ok(url.startsWith(`${issuer}/protocol/openid-connect/auth?`), url);
      const form = await go(url);
      const action = /<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"/.exec(await form.text())?.[1];
      assert.ok(action, `Keycloak's login form (${form.status})`);
      const posted = await go(action.replaceAll("&amp;", "&"), { method: "POST", body: new URLSearchParams({ username: email, password }) });
      const callback = posted.headers.get("location") || "";
      assert.ok(callback.startsWith(`${appUrl}/auth/callback?`), `Keycloak sends ${email} back (${posted.status} ${callback})`);
      const done = await go(callback);
      assert.equal(done.status, 302);
      const location = done.headers.get("location") || "";
      const me = await (await go(`${appUrl}/api/me`)).json() as { user: SignIn["me"] };
      return { location, error: new URL(location, appUrl).searchParams.get("login_error") || "", me: me.user, go };
    }
    const NOT_INVITED = "Not invited: ask an owner for an invite";
    async function refused(email: string, why: string) {
      const [before, links] = [await accounts(), await identities()];
      const s = await signIn(email);
      assert.equal(s.error, NOT_INVITED, why);
      assert.equal(s.me, null, `${why}: no session`);
      assert.deepEqual((await accounts()).map((a) => a.id), before.map((a) => a.id), `${why}: the account is deleted`);
      assert.equal((await identities()).length, links.length, `${why}: its identity is deleted`);
    }

    // ---- settings, saved the way the page posts its table ----
    const visitor = browser();
    let admin = visitor; // the owner's browser once someone has signed in
    const settings = async (page: string, body?: unknown, go = admin) => {
      const r = await go(`${appUrl}/api/settings/${page}`, { headers: { "content-type": "application/json" }, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json() as Json & { error?: string } };
    };
    const signinRows = (body: Json) => (body.values as { signin: { rows: Row[] } }).signin.rows;
    const saveProvider = async (id: string, values: Json, toggle = true) => {
      const rows = signinRows((await settings("oauth")).body).map((r) => (r.id === id ? { ...r, edited: true, toggle, settings: { values: { ...r.settings.values, ...values } } } : r));
      return settings("oauth", { signin: { rows } });
    };
    const invite = (login: string, role = "developer", repos: string[] = []) => settings("accounts", { invite: { login, provider: "sso", role, repos } });
    const loginPage = async () => ((await (await fetch(`${appUrl}/api/login`)).json()) as { providers: { id: string; label: string }[] }).providers;
    const startStatus = async (provider: string) => { const r = await fetch(`${appUrl}/api/auth/start?provider=${provider}`); return { status: r.status, body: await r.json() as { url?: string; error?: string } }; };

    {
      const missing = await saveProvider("sso", { issuer: `${keycloak}/realms/nope`, clientId: "codeotter", clientSecret });
      assert.match(missing.body.error || "", /OIDC discovery failed at .*\/realms\/nope\/\.well-known\/openid-configuration: 404/);
      const saved = await saveProvider("sso", { issuer, displayName: "Keycloak", clientId: "codeotter", clientSecret });
      assert.equal(saved.status, 200, saved.body.error);
      const row = signinRows(saved.body).find((r) => r.id === "sso");
      assert.equal(row?.cells.status.text, "Connected");
      assert.equal(row?.cells.server.text, issuer.replace("http://", ""));
      const doc = await (await fetch(`${issuer}/.well-known/openid-configuration`)).json() as Record<string, string>;
      const stored = (await pb<{ oauth2: { providers: (Json & { name: string })[] } }>("users")).oauth2.providers.find((p) => p.name === "oidc2");
      assert.deepEqual([stored?.authURL, stored?.tokenURL, stored?.userInfoURL, stored?.extra], [doc.authorization_endpoint, doc.token_endpoint, doc.userinfo_endpoint, { issuers: [doc.issuer], jwksURL: doc.jwks_uri }]);
      assert.deepEqual(await loginPage(), [{ id: "sso", label: "Keycloak" }]);
    }
    ctx.diagnostic("Auth providers: configured from the issuer's discovery document; an issuer without one is refused");

    {
      const olive = await signIn("olive@acme.test");
      assert.equal(olive.location, "/settings/accounts", olive.error);
      assert.equal(olive.me?.role, "owner", "the first account is the owner");
      admin = olive.go;
      assert.equal((await settings("oauth", undefined, visitor)).status, 403, "bootstrap is over for anonymous visitors");
    }
    ctx.diagnostic("the first account to sign in through Keycloak is the owner");

    const pendingInvites = async () => ((await setting<{ login: string }[]>("invites")) || []).map((i) => i.login);
    {
      assert.match((await invite("bob@acme.test")).body.error || "", /allowed domain/, "no allowed domains: no SSO invites");
      assert.equal((await saveProvider("sso", { domains: "acme.test, partner.test" })).status, 200);
      for (const email of ["bob@acme.test", "carol@acme.test", "dave@partner.test"]) assert.equal((await invite(email, "developer", ["acme/api"])).status, 200);
      assert.match((await invite("mallory@evil.test")).body.error || "", /allowed domain/);
      const bob = await signIn("bob@acme.test");
      assert.equal(bob.me?.role, "developer", bob.error);
      const stored = (await accounts()).find((a) => a.id === bob.me?.id);
      assert.deepEqual([stored?.email, stored?.verified], ["bob@acme.test", true], "PocketBase keeps Keycloak's verified email");
      assert.deepEqual((await setting<Record<string, string[]>>("access"))?.[bob.me?.id || ""], ["acme/api"]);
      assert.deepEqual(await pendingInvites(), ["carol@acme.test", "dave@partner.test"], "the invite is used up");
      const again = await signIn("bob@acme.test");
      assert.equal(again.me?.id, bob.me?.id, "a second sign-in is the same account");
      assert.equal((await settings("oauth", undefined, bob.go)).status, 403, "a developer has no Admin pages");
    }
    ctx.diagnostic("a verified email in an allowed domain matches its invite: role and repositories applied, invite used up");

    {
      await refused("carol@acme.test", "invited, but Keycloak says the email is unverified");
      assert.equal((await saveProvider("sso", { domains: "acme.test" })).status, 200);
      await refused("dave@partner.test", "invited, but the domain is no longer allowed");
      await refused("mallory@evil.test", "never invited, outside the domains");
      assert.deepEqual(await pendingInvites(), ["carol@acme.test", "dave@partner.test"], "a refusal leaves the invite");
      const [carol] = await kc("GET", `/realms/${acme}/users?email=carol@acme.test&exact=true`);
      await kc("PUT", `/realms/${acme}/users/${String(carol.id)}`, { ...carol, emailVerified: true });
      assert.equal((await signIn("carol@acme.test")).me?.role, "developer", "the same person, once Keycloak has verified the email");
    }
    ctx.diagnostic("an unverified email and a domain outside the list are refused, account and identity deleted");

    {
      // PocketBase never takes an unverified email, so its half of the check hides the other. Here it holds a verified one
      // (a refused account it failed to delete) and only Keycloak's own claim says unverified.
      assert.equal((await invite("frank@acme.test")).status, 200);
      const [frank] = await kc("GET", `/realms/${acme}/users?email=frank@acme.test&exact=true`);
      const left = await pb<Account & { collectionId: string }>("users/records", "POST", { email: "frank@acme.test", verified: true, password, passwordConfirm: password });
      await pb("_externalAuths/records", "POST", { collectionRef: left.collectionId, recordRef: left.id, provider: "oidc2", providerId: frank.id });
      const s = await signIn("frank@acme.test");
      assert.equal(s.error, NOT_INVITED, "verified in PocketBase, unverified in Keycloak");
      assert.equal((await accounts()).some((a) => a.id === left.id), false, "and the account is deleted");
      assert.ok((await pendingInvites()).includes("frank@acme.test"));
    }
    ctx.diagnostic("PocketBase's verified flag alone is not enough: Keycloak's email_verified claim must say so too");

    {
      await refused("erin@acme.test", "auto-admit is off");
      assert.equal((await saveProvider("sso", { autoAdmit: true })).status, 200);
      const erin = await signIn("erin@acme.test");
      assert.equal(erin.me?.role, "developer", erin.error);
      assert.deepEqual((await setting<Record<string, string[]>>("access"))?.[erin.me?.id || ""], [], "no repositories");
      await refused("frank@acme.test", "auto-admit needs a verified email");
      await refused("mallory@evil.test", "auto-admit stays inside the domains");
    }
    ctx.diagnostic("auto-admit: an allowed domain enters as developer with no repositories; unverified and foreign emails do not");

    {
      // GitHub stands for "the other providers": its authorize URL is built here, GitHub itself is never contacted
      assert.equal((await saveProvider("github", { clientId: "other-provider", clientSecret: "unused" })).status, 200);
      assert.deepEqual((await loginPage()).map((p) => p.id), ["github", "sso"]);
      assert.equal((await startStatus("github")).status, 200);
      assert.equal((await saveProvider("sso", { require: true })).status, 200);
      assert.deepEqual((await loginPage()).map((p) => p.id), ["sso"], "hidden");
      assert.equal((await startStatus("github")).body.error, "Sign in with SSO", "refused");
      assert.equal((await signIn("olive@acme.test")).me?.role, "owner", "SSO still signs in");
      await stop(app);
      app = await startApp({ PR_SCORER_RECOVERY: "1" });
      assert.deepEqual((await loginPage()).map((p) => p.id), ["github", "sso"], "recovery shows them again");
      assert.match((await startStatus("github")).body.url || "", /^https:\/\/github\.com\/login\/oauth\/authorize\?/, "and starts them");
      await stop(app);
      app = await startApp();
      assert.equal((await startStatus("github")).body.error, "Sign in with SSO", "refused again without it");
    }
    ctx.diagnostic("Require SSO hides and refuses the other provider, except with PR_SCORER_RECOVERY=1");

    {
      const other = { issuer: `${keycloak}/realms/${elsewhere}` };
      const locked = /Cannot change the SSO issuer while accounts are linked to it/;
      assert.match((await saveProvider("sso", other)).body.error || "", locked);
      assert.equal((await saveProvider("sso", {}, false)).status, 200);
      assert.match((await saveProvider("sso", { ...other, clientId: "codeotter", clientSecret })).body.error || "", locked, "nor by turning SSO off and on");
      assert.equal((await setting<{ issuer: string }>("sso"))?.issuer, issuer);
      assert.equal((await saveProvider("sso", { clientId: "codeotter", clientSecret })).status, 200, "the same issuer is fine");
      assert.equal((await signIn("olive@acme.test")).me?.role, "owner", "and its accounts still sign in");
      for (const i of await pb<{ items: { id: string }[] }>("_externalAuths/records?perPage=200").then((r) => r.items)) await pb(`_externalAuths/records/${i.id}`, "DELETE");
      const moved = await saveProvider("sso", other);
      assert.equal(moved.status, 200, moved.body.error);
      assert.equal((await setting<{ issuer: string }>("sso"))?.issuer, other.issuer, "with no linked identity it can change");
    }
    ctx.diagnostic("the issuer cannot change while oidc2 identities exist");
  } finally {
    await cleanRealms();
    await Promise.all([...children].map(stop));
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    if (started) docker(["rm", "-f", container]);
  }
});
