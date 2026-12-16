// The reviewed commit as the review agent sees it: read, search and list, nothing else. The commit is fetched into a
// temporary repository and never checked out, so no file, hook or filter of the pull request runs; git plumbing reads blobs
// by name from a fixed list of the commit's files. Paths the repository's filters exclude are not on that list.
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathAllowed } from "./repo-rules.ts";
import type { RepoRules } from "./repo-rules.ts";
import { fetchCommit, gitFetchEnv } from "./sandbox.ts";
import type { FetchSource } from "./sandbox.ts";

export interface RepoFiles {
  read(path: string, start?: number, end?: number): Promise<string>;
  grep(pattern: string, path?: string): Promise<string>;
  list(path?: string): string;
  close(): void;
}
type Filters = Pick<RepoRules, "pathInclude" | "pathExclude">;
const MAX_LINES = 400;
const MAX_MATCHES = 60;
const MAX_ENTRIES = 200;
const MAX_BYTES = 8 * 1024 * 1024;

// Read-only git in `dir`: no host configuration, no credentials, no pager. Exit code 1 of `git grep` means no match.
function gitIn(dir: string, home: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((res, rej) => {
    const env = { ...gitFetchEnv({ url: "", header: "", ref: "" }, home), GIT_DIR: join(dir, ".git"), LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" }; // GIT_DIR: git never walks up to another repository
    execFile(process.env.CODEOTTER_GIT || "git", ["--literal-pathspecs", "-C", dir, ...args], { env, maxBuffer: MAX_BYTES, timeout: 20000, windowsHide: true, ...(signal ? { signal } : {}) }, (e, out, err) => {
      if (!e || (args[0] === "grep" && e.code === 1)) return res(out);
      rej(new Error(String(err || e.message).trim().split("\n")[0].slice(0, 300)));
    });
  });
}
const clean = (path = ""): string => path.trim().replace(/\\/g, "/").replace(/^(\.?\/)+/, "").replace(/\/+$/, "").replace(/^\.$/, "");

// Opens a commit already present in the repository at `dir`.
export async function openCommit(dir: string, sha: string, filters: Filters, { home = dir, signal, close = () => {} }: { home?: string; signal?: AbortSignal; close?: () => void } = {}): Promise<RepoFiles> {
  if (!/^[0-9a-f]{40,64}$/i.test(sha)) throw new Error("Not a commit SHA");
  // regular files only: no symbolic links, no submodules
  const files = new Set((await gitIn(dir, home, ["ls-tree", "-r", "-z", sha], signal)).split("\0").flatMap((line) => {
    const m = /^100\d{3} blob [0-9a-f]+\t([\s\S]+)$/.exec(line);
    return m && pathAllowed(m[1], filters) ? [m[1]] : [];
  }));
  return {
    close,
    async read(path, start = 1, end) {
      const p = clean(path);
      if (!files.has(p)) throw new Error(`No file ${p || "(empty path)"} in this commit`);
      const text = await gitIn(dir, home, ["cat-file", "blob", `${sha}:${p}`], signal);
      if (text.includes("\0")) return `${p} is a binary file`;
      const lines = text.replace(/\n$/, "").split("\n");
      const from = Math.max(1, Math.floor(start) || 1);
      const to = Math.min(lines.length, Math.floor(end ?? 0) || Infinity, from + MAX_LINES - 1);
      if (from > lines.length) return `${p} has ${lines.length} lines`;
      const body = lines.slice(from - 1, to).map((l, i) => `${from + i}\t${l.slice(0, 500)}`).join("\n");
      return to < lines.length ? `${body}\n(${lines.length} lines in all; read on from ${to + 1})` : body;
    },
    async grep(pattern, path) {
      if (!pattern.trim()) throw new Error("Empty pattern");
      const p = clean(path);
      const out = await gitIn(dir, home, ["grep", "-n", "-I", "-z", "--no-color", "--no-textconv", "-E", "-e", pattern.slice(0, 300), sha, ...(p ? ["--", p] : [])], signal);
      const hits = out.split("\n").flatMap((l) => {
        const [name, line, ...text] = l.split("\0");
        const file = name.slice(sha.length + 1);
        return files.has(file) ? [`${file}:${line}: ${text.join("").trim().slice(0, 200)}`] : [];
      });
      if (!hits.length) return "No matches";
      return hits.length > MAX_MATCHES ? `${hits.slice(0, MAX_MATCHES).join("\n")}\n(${hits.length - MAX_MATCHES} more; narrow the pattern or path)` : hits.join("\n");
    },
    list(path) {
      const p = clean(path);
      const prefix = p ? `${p}/` : "";
      const entries = [...new Set([...files].filter((f) => f.startsWith(prefix)).map((f) => { const [head, ...rest] = f.slice(prefix.length).split("/"); return rest.length ? `${head}/` : head; }))].sort();
      if (!entries.length) throw new Error(`No directory ${p || "/"} in this commit`);
      return entries.length > MAX_ENTRIES ? `${entries.slice(0, MAX_ENTRIES).join("\n")}\n(${entries.length - MAX_ENTRIES} more)` : entries.join("\n");
    },
  };
}

// Fetches the pull request's head and opens it. close() removes the temporary repository.
export async function fetchRepoFiles(src: FetchSource, sha: string, filters: Filters, signal?: AbortSignal): Promise<RepoFiles> {
  const base = mkdtempSync(join(tmpdir(), "codeotter-files-"));
  const close = () => { try { rmSync(base, { recursive: true, force: true, maxRetries: 3 }); } catch {} };
  try {
    const home = join(base, "home");
    const dir = join(base, "repo");
    mkdirSync(home);
    mkdirSync(dir);
    writeFileSync(join(home, "gitconfig"), "");
    await fetchCommit(src, sha, dir, home, 180000, signal);
    return await openCommit(dir, sha, filters, { home, close, ...(signal ? { signal } : {}) });
  } catch (e) {
    close();
    throw e;
  }
}
