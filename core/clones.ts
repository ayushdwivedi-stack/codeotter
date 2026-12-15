// Cached shallow clones of related repositories, for git servers without a code search API (Forgejo and Gitea): the
// default branch at depth 1 under <PR_SCORER_DATA>/clones, searched with `git grep`. core/related.ts is the only caller.
//   - The clone is bare: no working tree, so no checkout filters, hooks or symlinks, and grep reads the fetched commit.
//   - Every git process gets `cwd` and GIT_DIR set to the clone. A damaged clone is an error, never a reason for git to
//     walk up to CodeOtter's own repository (the data directory may sit inside it).
//   - The URL comes from the provider's adapter: the configured origin, which is also the only place the token goes. The
//     token travels in git's environment for the fetch alone (gitFetchEnv, as the sandbox does), never in argv, the
//     clone's config or the grep; redirects are refused.
//   - Bounded by CLONE_LIMITS in size per clone, size over all clones, fetch time and idle time. A fetch may outlive the
//     review that asked for it: that review reports a time-out, the next one finds the clone ready.
import { spawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, stat, utimes } from "node:fs/promises";
import { join, resolve } from "node:path";
import { IS_SERVER } from "./config.ts";
import type { CodeHit, GitFetch } from "./forges.ts";
import { guarded } from "./outbound.ts";
import type { Outcome } from "./outbound.ts";
import { DATA_DIR } from "./providers.ts";
import { gitFetchEnv } from "./sandbox.ts";

export interface CloneLimits {
  repoBytes: number; // one clone on disk; a fetch that passes it is stopped
  totalBytes: number; // all clones; the least recently used go first
  fetchMs: number; // one fetch
  grepMs: number; // one search
  freshMs: number; // a clone fetched this recently is searched as it is
  idleMs: number; // a clone not searched for this long is deleted
  retryMs: number; // a repository over repoBytes or fetchMs is not fetched again for this long
}
export const CLONE_LIMITS: CloneLimits = { repoBytes: 200e6, totalBytes: 1e9, fetchMs: 120e3, grepMs: 8e3, freshMs: 5 * 60e3, idleMs: 24 * 3600e3, retryMs: 6 * 3600e3 };
export const CLONES_DIR = resolve(DATA_DIR, "clones"); // absolute: it is both cwd and GIT_DIR
const GREP_OUTPUT = 8 << 20;
const HEAD_REF = "refs/related/head";
const CLONE_NAME = /^[0-9a-f]{32}$/;
const cloneName = (url: string) => createHash("sha256").update(url).digest("hex").slice(0, 32);
export const cloneDir = (url: string): string => join(CLONES_DIR, cloneName(url));

// <git>
export type CloneSpawn = (cmd: string, args: string[], opts: SpawnOptions) => ChildProcess;
let spawnFn: CloneSpawn = spawn;
export const setCloneSpawn = (fn: CloneSpawn | null): void => { spawnFn = fn || spawn; };
const GIT = process.env.CODEOTTER_GIT || "git";

// `down`: the server did not answer properly, so the clone on disk is not to blame. `limit`: over CLONE_LIMITS.
class CloneError extends Error {
  down = false;
  limit = false;
}
const cloneError = (message: string, flags: { down?: boolean; limit?: boolean } = {}): CloneError => Object.assign(new CloneError(message), flags);
const SERVER_DOWN = /returned error: (?:5\d\d|429)|could not resolve|failed to connect|connection (?:refused|reset|timed out)|timed out|empty reply|unexpected disconnect|early EOF|SSL certificate|SSL_|gnutls|TLS connect/i;

interface GitRun { code: number | null; out: string; stopped: "" | "time" | "size" | "output" }
interface GitOptions { dir: string; env: NodeJS.ProcessEnv; timeoutMs: number; cap?: number; maxBytes?: number }
// One git process inside a clone. `out` is stdout, or stderr's `fatal:` line when git failed. Past `cap` characters of
// output, `maxBytes` on disk or the time limit the process is killed.
function git(args: string[], { dir, env, timeoutMs, cap = 64e3, maxBytes }: GitOptions): Promise<GitRun> {
  return new Promise((done, reject) => {
    const p = spawnFn(GIT, args, { cwd: dir, env: { ...env, GIT_DIR: dir, LC_ALL: "C" }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const chunks: Buffer[] = [];
    let size = 0;
    let err = "";
    let settled = false;
    const settle = (fn: () => void) => { if (settled) return; settled = true; clearTimeout(timer); clearInterval(watch); fn(); };
    const text = () => Buffer.concat(chunks).toString("utf8");
    const stop = (stopped: GitRun["stopped"]) => settle(() => { try { p.kill("SIGKILL"); } catch {} done({ code: null, out: text(), stopped }); });
    const timer = setTimeout(() => stop("time"), Math.max(1, timeoutMs));
    const watch = maxBytes ? setInterval(() => { void diskUse(dir).then((n) => { if (n > maxBytes) stop("size"); }); }, 250) : undefined;
    p.stdout?.on("data", (d: Buffer) => { if (settled) return; chunks.push(d); size += d.length; if (size > cap) stop("output"); });
    p.stderr?.on("data", (d: Buffer) => { err = (err + String(d)).slice(0, 8000); });
    p.on("error", (e: NodeJS.ErrnoException) => settle(() => reject(new Error(e.code === "ENOENT" ? "git not found on PATH" : e.message))));
    p.on("close", (code) => settle(() => {
      const said = err.split("\n").map((l) => l.trim()).filter(Boolean);
      done({ code, out: code === 0 || !said.length ? text() : said.find((l) => /^(?:fatal|error):/.test(l)) || said[said.length - 1], stopped: "" });
    }));
  });
}
// </git>

// <disk>
async function diskUse(dir: string): Promise<number> {
  const files = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  const sizes = await Promise.all(files.filter((f) => f.isFile()).map((f) => stat(join(f.parentPath, f.name)).then((s) => s.size, () => 0)));
  return sizes.reduce((a, b) => a + b, 0);
}
const using = new Map<string, number>(); // searches running per clone: never deleted under them
// Retries: on Windows a killed git's children hold their files for a moment.
async function drop(name: string): Promise<void> {
  ready.delete(name);
  await rm(join(CLONES_DIR, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
// Deletes clones idle for idleMs, then the least recently used until the rest fit totalBytes.
export async function pruneClones(): Promise<void> {
  const names = (await readdir(CLONES_DIR).catch((): string[] => [])).filter((n) => CLONE_NAME.test(n));
  const clones = await Promise.all(names.map(async (name) => {
    const dir = join(CLONES_DIR, name);
    return { name, used: await stat(dir).then((s) => s.mtimeMs, () => 0), bytes: await diskUse(dir) };
  }));
  let total = clones.reduce((n, c) => n + c.bytes, 0);
  for (const c of clones.sort((a, b) => a.used - b.used)) {
    if (using.has(c.name) || (Date.now() - c.used <= CLONE_LIMITS.idleMs && total <= CLONE_LIMITS.totalBytes)) continue;
    await drop(c.name);
    total -= c.bytes;
  }
}
if (IS_SERVER) {
  void pruneClones();
  setInterval(() => { void pruneClones(); }, 3600e3).unref();
}
// </disk>

// <fetch>
// The outbound limits key and the name in its messages (core/outbound.ts).
export interface CloneService { key: string; label: string }
const ready = new Map<string, { sha: string; at: number }>();
const fetching = new Map<string, Promise<string>>();
const refused = new Map<string, { until: number; error: string }>();

const outcome = (e: unknown): Outcome => (e instanceof CloneError && !e.limit ? (e.down ? "fail" : "ok") : "none");
// Fetch the remote's HEAD (its default branch) into the clone and return the commit.
async function fetchHead(src: GitFetch, service: CloneService, dir: string): Promise<string> {
  const { repoBytes, fetchMs } = CLONE_LIMITS;
  const env = gitFetchEnv({ ...src, header: "" }, CLONES_DIR);
  const deadline = Date.now() + fetchMs;
  const local = async (args: string[]) => {
    const r = await git(args, { dir, env, timeoutMs: deadline - Date.now() });
    if (r.code !== 0) throw cloneError(`git ${args[0]}: ${r.out.trim().slice(0, 300) || `exit ${r.code}`}`);
    return r.out.trim();
  };
  await local(["init", "-q", "--bare", "--template="]);
  // packs are kept as they arrive (few files to measure) and nothing runs in the background
  const config = ["http.followRedirects=false", "protocol.allow=never", `protocol.${new URL(src.url).protocol.slice(0, -1)}.allow=always`, "credential.helper=", "core.hooksPath=/dev/null",
    "gc.auto=0", "maintenance.auto=false", "fetch.unpackLimit=1", "pack.threads=1", "http.lowSpeedLimit=1", "http.lowSpeedTime=30"].flatMap((c) => ["-c", c]);
  await guarded(service.key, service.label, async () => {
    const r = await git([...config, "fetch", "-q", "--depth=1", "--no-tags", "--no-recurse-submodules", src.url, `+${src.ref}:${HEAD_REF}`],
      { dir, env: gitFetchEnv(src, CLONES_DIR), timeoutMs: deadline - Date.now(), maxBytes: repoBytes });
    if (r.stopped === "time") throw cloneError(`Not cloned within ${Math.round(fetchMs / 1000)} s`, { limit: true });
    if (r.stopped === "size" || await diskUse(dir) > repoBytes) throw cloneError(`Larger than ${Math.round(repoBytes / 1e6)} MB at depth 1`, { limit: true });
    // git has no prompt to fall back on when the server refuses the header
    if (/could not read (?:Username|Password)|Authentication failed/i.test(r.out)) throw cloneError(`${service.label} refused the access token for this repository`);
    if (r.code !== 0) throw cloneError(`git fetch: ${r.out.trim().slice(0, 300) || `exit ${r.code}`}`, { down: SERVER_DOWN.test(r.out.replace(/'[^']*'/g, "")) });
  }, undefined, outcome);
  return local(["rev-parse", "--verify", "-q", `${HEAD_REF}^{commit}`]);
}
async function refresh(src: GitFetch, service: CloneService, name: string): Promise<string> {
  const dir = join(CLONES_DIR, name);
  const had = existsSync(dir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    return await fetchHead(src, service, dir).catch(async (e: unknown) => {
      // A clone that was there before: kept while the server is down, else replaced once. That covers a damaged clone and
      // one grown past the limit, and leaves nothing on disk of a repository the token can no longer read.
      if (!had || !(e instanceof CloneError) || e.down) throw e;
      await drop(name);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      return fetchHead(src, service, dir);
    });
  } catch (e) {
    if (!had || (e instanceof CloneError && !e.down)) await drop(name);
    if (e instanceof CloneError && e.limit) refused.set(name, { until: Date.now() + CLONE_LIMITS.retryMs, error: e.message });
    throw e;
  }
}
// The commit to search, fetched now unless it is fresh. One fetch per clone at a time.
function openClone(src: GitFetch, service: CloneService, name: string): Promise<string> {
  const hit = ready.get(name);
  if (hit && Date.now() - hit.at < CLONE_LIMITS.freshMs && existsSync(join(CLONES_DIR, name))) return Promise.resolve(hit.sha);
  const no = refused.get(name);
  if (no && Date.now() < no.until) return Promise.reject(new Error(no.error));
  let p = fetching.get(name);
  if (!p) {
    p = refresh(src, service, name).then(async (sha) => {
      refused.delete(name);
      ready.set(name, { sha, at: Date.now() });
      await pruneClones();
      return sha;
    }).finally(() => fetching.delete(name));
    fetching.set(name, p);
  }
  return p;
}
// </fetch>

// <search>
// A long (minified) line is cut to the part around the symbol.
function around(line: string, term: string): string {
  if (line.length <= 400) return line;
  const at = line.search(new RegExp(`(?<![\\w$])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w$])`));
  return line.slice(Math.max(0, at - 60), Math.max(0, at) + 340);
}
// `term` as a whole word in the default branch: one hit per file, a call (`term(`) when the file has one. `skip`: file
// name endings left out of the search.
export async function searchClone(src: GitFetch, service: CloneService, term: string, limit: number, skip: string[] = []): Promise<CodeHit[]> {
  if (!/^https?:\/\/[^/@]+\//.test(src.url)) throw new Error("Refusing a clone URL that is not plain HTTP(S)");
  if (!term || /[\r\n\0]/.test(term)) return []; // git grep reads a newline as a second pattern
  const name = cloneName(src.url);
  const dir = join(CLONES_DIR, name);
  using.set(name, (using.get(name) || 0) + 1);
  try {
    const sha = await openClone(src, service, name);
    await utimes(dir, new Date(), new Date()).catch(() => {}); // last use, read by pruneClones
    const r = await git(["grep", "-z", "-n", "-I", "-w", "-F", "--no-color", "-e", term, sha, "--", ...skip.map((s) => `:(exclude,icase)*.${s}`)],
      { dir, env: gitFetchEnv({ ...src, header: "" }, CLONES_DIR), timeoutMs: CLONE_LIMITS.grepMs, cap: GREP_OUTPUT });
    if (r.stopped === "time") throw new Error(`Search took over ${Math.round(CLONE_LIMITS.grepMs / 1000)} s`);
    if (r.code === 1) return []; // no match
    if (r.code !== 0 && !r.stopped) throw new Error(`git grep: ${r.out.trim().slice(0, 300) || `exit ${r.code}`}`);
    const files = new Map<string, CodeHit>();
    for (const row of r.out.split("\n")) {
      // <commit>:<path> NUL <line> NUL <text>; older git ends the line number with ":"
      const m = /^([^\0]+)\0(\d+)[\0:](.*)$/s.exec(row);
      if (!m || !m[1].startsWith(`${sha}:`)) continue;
      const path = m[1].slice(sha.length + 1);
      const had = files.get(path);
      if (!had || (!had.snippet.includes(`${term}(`) && m[3].includes(`${term}(`))) files.set(path, { path, line: Number(m[2]), snippet: around(m[3], term) });
    }
    return [...files.values()].slice(0, limit);
  } finally {
    const n = (using.get(name) || 1) - 1;
    if (n) using.set(name, n); else using.delete(name);
  }
}
// </search>
