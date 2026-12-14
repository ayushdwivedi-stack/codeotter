// `codeotter pr` in CI (COD-1239). The GitHub Action in action.yml runs `codeotter pr <n> --post-comment` on every push to a
// pull request, so the scores comment must be updated in place, `--fail-on-gate` / `--min-score` must apply to `pr` (checked
// after the comment is posted), and the comment ends with the COD-1198 attribution line.
// U1-U8: upsertScoresComment against a fake gh that records argv and stdin. L1: prLocation. G1: gateFailures. A1: prCommentBody
// and CODEOTTER_HIDE_ATTRIBUTION=1. P1-P3 (not on Windows): the real CLI with a fake `gh` first on PATH and a local
// OpenAI-compatible server, in a throwaway home and repository; the provider key is passed only in OPENAI_API_KEY.
// T1: askModel gives a model server on this machine (Ollama on the self-test runner) 900 s per call and a remote API 180 s.
// Nothing here leaves the machine.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { GhRunner, LocalReview } from "../tui/codeotter.ts";
import { reviewAnswer, strictOpenAI, type ChatBody } from "./helpers/openai-strict.ts";

type Call = { args: string[]; input?: string };

// A gh that answers the three kinds of call upsertScoresComment makes (who am I, list comments, save) and records each one.
function fakeGh(replies: { viewer: string | Error; list?: string; saved?: string }) {
  const calls: Call[] = [];
  const gh: GhRunner = (args, input) => {
    calls.push({ args, input });
    if (args.includes("graphql")) {
      if (replies.viewer instanceof Error) throw replies.viewer;
      return `${replies.viewer}\n`;
    }
    if (args.includes("--paginate")) return replies.list ?? "";
    if (args.includes("PATCH") || args.includes("POST")) return replies.saved ?? "";
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  return { gh, calls };
}
// One line of `gh api --paginate ... --jq '.[] | {id, login: .user.login, body} | @json'`.
const listed = (...comments: [number, string, string][]) => comments.map(([id, login, body]) => `${JSON.stringify({ id, login, body })}\n`).join("");
const saves = (calls: Call[]) => calls.filter((c) => c.args.includes("PATCH") || c.args.includes("POST"));

const review = (overrides: Partial<LocalReview> = {}): LocalReview => ({
  title: "Change value",
  summary: "Raises the value.",
  files: [],
  scores: { quality: 80, correctness_risk: 30, test_coverage: 55, readability: 70, pr_hygiene: 90 },
  blast: { score: 40, lines: 12, outsideCallers: 0, outsideFiles: 0 },
  outsideImpact: { outsideCallers: 0, uniqueFiles: 0, callers: [] },
  gates: [],
  findings: [],
  walkthrough: [],
  ...overrides,
});

const DIFF = [
  "diff --git a/app.js b/app.js",
  "index 1111111..2222222 100644",
  "--- a/app.js",
  "+++ b/app.js",
  "@@ -1 +1 @@",
  "-export const value = 1;",
  "+export const value = 2;",
  "",
].join("\n");

// The fake `gh` for P1-P3: a pull request #7 in acme/widgets with an issue-comment store in a JSON file. Every call is logged
// with its argv and, for `--input -`, its stdin. New comments are written by github-actions[bot], as with GITHUB_TOKEN.
const FAKE_GH = `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const at = args.indexOf("--input");
const input = at >= 0 && args[at + 1] === "-" ? readFileSync(0, "utf8") : undefined;
appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ args, input }) + "\\n");
const state = JSON.parse(readFileSync(process.env.FAKE_GH_STATE, "utf8"));
const save = () => writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(state));
const url = "https://github.com/acme/widgets/pull/7";
const method = args.includes("--method") ? args[args.indexOf("--method") + 1] : "GET";
const path = args.find((a) => a.startsWith("repos/")) || "";
const reply = (id) => process.stdout.write(JSON.stringify({ id, html_url: url + "#issuecomment-" + id }));
if (args[0] === "pr" && args[1] === "view" && args[2] === "7") {
  process.stdout.write(JSON.stringify({ number: 7, title: "Change value", body: "Raises the value.", files: [], headRefName: "change-value", baseRefName: "main", url }));
} else if (args[0] === "pr" && args[1] === "diff" && args[2] === "7") {
  process.stdout.write(${JSON.stringify(DIFF)});
} else if (args[0] === "api" && args.includes("graphql")) {
  process.stdout.write("github-actions[bot]\\n");
} else if (args[0] === "api" && method === "GET" && path === "repos/acme/widgets/issues/7/comments?per_page=100") {
  process.stdout.write(state.comments.map((c) => JSON.stringify({ id: c.id, login: c.login, body: c.body }) + "\\n").join(""));
} else if (args[0] === "api" && method === "POST" && path === "repos/acme/widgets/issues/7/comments") {
  const id = state.next++;
  state.comments.push({ id, login: "github-actions[bot]", body: JSON.parse(input).body });
  save();
  reply(id);
} else if (args[0] === "api" && method === "PATCH" && /^repos\\/acme\\/widgets\\/issues\\/comments\\/\\d+$/.test(path)) {
  const comment = state.comments.find((c) => c.id === Number(path.split("/").pop()));
  if (!comment) { process.stderr.write("gh: Not Found (HTTP 404)\\n"); process.exit(1); }
  comment.body = JSON.parse(input).body;
  save();
  reply(comment.id);
} else {
  process.stderr.write("fake gh: unexpected call: " + args.join(" ") + "\\n");
  process.exit(1);
}
`;

test("CLI pr: the scores comment is updated in place, --fail-on-gate runs after posting, attribution, key only in env", async (ctx) => {
  const temp = mkdtempSync(join(tmpdir(), "codeotter-pr-action-"));
  try {
    const home = join(temp, "home"); // empty: no .env, no config.json, so no System One and no gates
    mkdirSync(home);
    Object.assign(process.env, { CODEOTTER_HOME: home, CODEOTTER_UPDATE_CHECK: "0", PB_URL: "" });
    delete process.env.CODEOTTER_HIDE_ATTRIBUTION;
    const cli = await import("../tui/codeotter.ts");
    const { SCORES_MARKER, upsertScoresComment, prLocation, gateFailures, prCommentBody, formatMarkdownComment } = cli;
    const pr = { number: 7, url: "https://github.com/acme/widgets/pull/7" };
    const body = `${SCORES_MARKER}\nScores`;
    const created = JSON.stringify({ id: 99, html_url: `${pr.url}#issuecomment-99` });

    // U1: no comment yet: one POST to the PR's issue comments, the body as JSON on stdin.
    let fake = fakeGh({ viewer: "github-actions[bot]", list: "", saved: created });
    assert.deepEqual(upsertScoresComment(pr, body, fake.gh), { action: "created", id: 99, url: `${pr.url}#issuecomment-99` });
    assert.deepEqual(fake.calls.map((c) => c.args.slice(0, 3)), [["api", "graphql", "-f"], ["api", "--paginate", "repos/acme/widgets/issues/7/comments?per_page=100"], ["api", "--method", "POST"]]);
    assert.deepEqual(saves(fake.calls)[0], { args: ["api", "--method", "POST", "repos/acme/widgets/issues/7/comments", "--input", "-"], input: JSON.stringify({ body }) });
    ctx.diagnostic("U1: no scores comment yet: one POST to repos/acme/widgets/issues/7/comments with the body on stdin");

    // U2: the comment this login posted before is PATCHed and keeps its id.
    fake = fakeGh({ viewer: "github-actions[bot]", list: listed([5, "octocat", "LGTM"], [11, "github-actions[bot]", `${SCORES_MARKER}\nOld scores`]), saved: JSON.stringify({ id: 11, html_url: `${pr.url}#issuecomment-11` }) });
    assert.deepEqual(upsertScoresComment(pr, body, fake.gh), { action: "updated", id: 11, url: `${pr.url}#issuecomment-11` });
    assert.deepEqual(saves(fake.calls), [{ args: ["api", "--method", "PATCH", "repos/acme/widgets/issues/comments/11", "--input", "-"], input: JSON.stringify({ body }) }]);
    ctx.diagnostic("U2: the scores comment this login posted before is PATCHed in place (same id 11)");

    // U3: a marker in another account's comment (the CodeOtter server's app, a person) or not at the start is never edited.
    fake = fakeGh({
      viewer: "github-actions[bot]",
      list: listed(
        [1, "codeotter-rly[bot]", `${SCORES_MARKER}\nServer-mode scores`],
        [2, "octocat", `${SCORES_MARKER}\nCopied by hand`],
        [3, "github-actions[bot]", `Quoting the bot: ${SCORES_MARKER}`],
        [4, "github-actions[bot]-x", `${SCORES_MARKER}\nLook-alike login`],
      ),
      saved: created,
    });
    assert.equal(upsertScoresComment(pr, body, fake.gh).action, "created");
    assert.deepEqual(saves(fake.calls).map((c) => c.args.slice(2, 4)), [["POST", "repos/acme/widgets/issues/7/comments"]]);
    ctx.diagnostic("U3: marker comments by codeotter-rly[bot], a person or a look-alike login, and a mid-text marker, are left alone: a new comment is created");

    // U4: GraphQL may name the token's account without "[bot]" while REST adds it.
    fake = fakeGh({ viewer: "github-actions", list: listed([8, "github-actions[bot]", `\n${SCORES_MARKER}\nOld`]), saved: JSON.stringify({ id: 8 }) });
    assert.deepEqual(upsertScoresComment(pr, body, fake.gh), { action: "updated", id: 8, url: pr.url });
    ctx.diagnostic('U4: viewer "github-actions" matches the REST login "github-actions[bot]"; leading whitespace before the marker is allowed; no html_url falls back to the PR URL');

    // U5: when the token's login cannot be read, nothing is listed or edited: one new comment, and one line on stderr.
    const errors: string[] = [];
    const consoleError = console.error;
    console.error = (...parts: unknown[]) => { errors.push(parts.map(String).join(" ")); };
    try {
      fake = fakeGh({ viewer: new Error("GraphQL: Resource not accessible by integration"), saved: created });
      assert.equal(upsertScoresComment(pr, body, fake.gh).action, "created");
    } finally {
      console.error = consoleError;
    }
    assert.equal(fake.calls.some((c) => c.args.includes("--paginate")), false);
    assert.equal(saves(fake.calls).length, 1);
    assert.deepEqual(errors, ["Could not read the token's GitHub login, so a new scores comment is posted and no comment is edited."]);
    fake = fakeGh({ viewer: "", saved: created });
    console.error = () => {};
    try {
      assert.equal(upsertScoresComment(pr, body, fake.gh).action, "created");
    } finally {
      console.error = consoleError;
    }
    assert.equal(fake.calls.some((c) => c.args.includes("--paginate")), false);
    ctx.diagnostic("U5: an unreadable or empty login lists nothing and edits nothing: one POST and one stderr line");

    // U6: with several of its own marker comments (from an older CLI), the first one listed is the one updated.
    fake = fakeGh({ viewer: "github-actions[bot]", list: listed([21, "github-actions[bot]", `${SCORES_MARKER}\nA`], [22, "github-actions[bot]", `${SCORES_MARKER}\nB`]), saved: JSON.stringify({ id: 21 }) });
    upsertScoresComment(pr, body, fake.gh);
    assert.deepEqual(saves(fake.calls).map((c) => c.args[3]), ["repos/acme/widgets/issues/comments/21"]);
    ctx.diagnostic("U6: with two of its own marker comments, the first listed (oldest) is updated");

    // U7: GitHub Enterprise Server: every call names the host; a URL that is not a PR URL leaves the repository to gh.
    fake = fakeGh({ viewer: "ci-bot", list: "", saved: created });
    upsertScoresComment({ number: 7, url: "https://ghe.example.com/acme/widgets/pull/7" }, body, fake.gh);
    assert.equal(fake.calls.length, 3);
    for (const call of fake.calls) assert.deepEqual(call.args.slice(0, 3), ["api", "--hostname", "ghe.example.com"]);
    fake = fakeGh({ viewer: "ci-bot", list: "", saved: created });
    upsertScoresComment({ number: 7, url: "https://github.com/acme/widgets/pull/7;rm -rf" }, body, fake.gh);
    assert.equal(fake.calls.some((c) => c.args.includes("--hostname")), false);
    assert.deepEqual(saves(fake.calls)[0].args.slice(0, 4), ["api", "--method", "POST", "repos/{owner}/{repo}/issues/7/comments"]);
    ctx.diagnostic("U7: a GHES PR URL adds --hostname ghe.example.com to every call; a malformed URL falls back to gh's {owner}/{repo}");

    // U8: the body never reaches argv, even when it holds shell or gh syntax.
    const tricky = `${SCORES_MARKER}\n$(whoami) \`id\` --method DELETE -f body=x`;
    fake = fakeGh({ viewer: "github-actions[bot]", list: "", saved: created });
    upsertScoresComment(pr, tricky, fake.gh);
    for (const call of fake.calls) assert.equal(call.args.some((a) => a.includes("whoami") || a.includes("DELETE")), false);
    assert.equal(saves(fake.calls)[0].input, JSON.stringify({ body: tricky }));
    ctx.diagnostic("U8: the comment body goes to gh only on stdin, never in argv");

    // L1: the host and owner/repo that may reach gh argv.
    const where: [string, ReturnType<typeof prLocation>][] = [
      ["https://github.com/acme/widgets/pull/7", { host: "github.com", repo: "acme/widgets" }],
      ["https://GitHub.com/acme/my.repo-2/pull/7/", { host: "github.com", repo: "acme/my.repo-2" }],
      ["https://github.com/acme/widgets/pull/7?w=1#top", { host: "github.com", repo: "acme/widgets" }],
      ["http://github.com/acme/widgets/pull/7", null],
      ["https://github.com/acme/widgets/issues/7", null],
      ["https://github.com/acme/widgets/pull/x", null],
      ["https://github.com/-acme/widgets/pull/7", null],
      ["https://github.com/acme/wid%20gets/pull/7", null],
      ["https://github.com/acme/widgets/pull/7/files", null],
      ["7", null],
      ["", null],
    ];
    for (const [url, expected] of where) assert.deepEqual(prLocation(url), expected, url);
    ctx.diagnostic(`L1: prLocation accepts only https://<host>/<owner>/<repo>/pull/<n> (${where.length} cases)`);

    // G1: the check `pr --fail-on-gate` shares with `ci`: Quality below the minimum, or a failed gate (System One only).
    assert.deepEqual(gateFailures(review(), 81), ["Quality score (80) is below minimum threshold (81)"]);
    assert.deepEqual(gateFailures(review(), 80), []);
    assert.deepEqual(gateFailures(review({ gates: [{ id: "tests", label: "Tests", pass: false, explanation: "No tests" }, { id: "title", label: "Title", pass: true, explanation: "" }] }), 0), ["Gate failed: Tests (No tests)"]);
    ctx.diagnostic("G1: Quality 80 fails --min-score 81 and passes 80; a failed gate is reported, a passed one is not");

    // A1: the posted body is the scorecard plus the attribution line; CODEOTTER_HIDE_ATTRIBUTION=1 leaves the line out.
    const posted = await prCommentBody(review(), pr.url);
    const card = formatMarkdownComment(review(), pr.url);
    assert.ok(posted.startsWith(card) && posted.startsWith(SCORES_MARKER));
    const attribution = posted.slice(card.length);
    assert.match(attribution, /^\n\n_Reviewed by \[CodeOtter\]\(https:\/\/github\.com\/dharmeshgurnani\/CodeOtter\?utm_source=pr-comment&utm_medium=bot&utm_campaign=attribution\)/);
    process.env.CODEOTTER_HIDE_ATTRIBUTION = "1";
    try {
      assert.equal(await prCommentBody(review(), pr.url), card);
    } finally {
      delete process.env.CODEOTTER_HIDE_ATTRIBUTION;
    }
    ctx.diagnostic("A1: the comment ends with the attribution line (utm_source=pr-comment); CODEOTTER_HIDE_ATTRIBUTION=1 posts the scorecard alone");

    if (process.platform === "win32") {
      ctx.diagnostic("P1-P3 skipped: the fake gh is a POSIX shell script");
      return;
    }

    // P1-P3: the real CLI. The model server checks the bearer token, so the key must arrive from OPENAI_API_KEY.
    const secret = `sk-test-${process.pid}-${Date.now()}-never-print-me`;
    const repo = join(temp, "repo");
    const bin = join(temp, "bin");
    mkdirSync(repo);
    mkdirSync(bin);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("init", "-b", "main");
    for (const [key, value] of [["core.autocrlf", "false"], ["user.email", "test@example.test"], ["user.name", "Test"], ["commit.gpgsign", "false"]]) git("config", key, value);
    writeFileSync(join(repo, "app.js"), "export const value = 2;\n");
    git("add", "app.js");
    git("commit", "-m", "init");
    writeFileSync(join(temp, "fake-gh.mjs"), FAKE_GH);
    writeFileSync(join(bin, "gh"), `#!/bin/sh\nexec "${process.execPath}" "${join(temp, "fake-gh.mjs")}" "$@"\n`);
    chmodSync(join(bin, "gh"), 0o755);
    const state = join(temp, "comments.json");
    const log = join(temp, "gh-calls.jsonl");
    writeFileSync(log, "");
    const seeded = [
      { id: 1, login: "codeotter-rly[bot]", body: `${SCORES_MARKER}\nServer-mode scores` },
      { id: 2, login: "octocat", body: `Please keep ${SCORES_MARKER} out of quotes` },
    ];
    writeFileSync(state, JSON.stringify({ next: 3, comments: seeded }));

    const bearers: string[] = [];
    const model = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      bearers.push(String(req.headers.authorization ?? ""));
      const { status, json } = strictOpenAI(JSON.parse(Buffer.concat(chunks).toString("utf8")) as ChatBody, reviewAnswer());
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(json));
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", () => resolve()));
    const baseUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
    const env = {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      HOME: temp,
      CODEOTTER_HOME: home,
      CODEOTTER_CONNECTION_FILE: join(temp, "connection.json"),
      CODEOTTER_UPDATE_CHECK: "0",
      PB_URL: "",
      OPENAI_API_KEY: secret,
      FAKE_GH_STATE: state,
      FAKE_GH_LOG: log,
    };
    const script = fileURLToPath(new URL("../tui/codeotter.ts", import.meta.url));
    const run = (minScore: string) => new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
      const args = [script, "pr", "7", "--provider", "openai", "--base-url", baseUrl, "--post-comment", "--fail-on-gate", "--min-score", minScore];
      execFile(process.execPath, args, { cwd: repo, env, encoding: "utf8", timeout: 120000 }, (error, stdout, stderr) => done({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout, stderr }));
    });
    const comments = () => (JSON.parse(readFileSync(state, "utf8")) as { comments: { id: number; login: string; body: string }[] }).comments;
    try {
      const first = await run("81");
      const failure = `exit ${first.code}\nstdout: ${first.stdout.slice(-600)}\nstderr: ${first.stderr.slice(-600)}`;
      assert.equal(first.code, 1, failure);
      assert.match(first.stderr, /Quality score \(80\) is below minimum threshold \(81\)/, failure);
      assert.match(first.stdout, /Posted scorecard comment to PR #7: https:\/\/github\.com\/acme\/widgets\/pull\/7#issuecomment-3/, failure);
      const afterFirst = comments();
      assert.equal(afterFirst.length, 3);
      assert.equal(afterFirst[2].id, 3);
      assert.ok(afterFirst[2].body.startsWith(SCORES_MARKER));
      assert.match(afterFirst[2].body, /utm_source=pr-comment/);
      ctx.diagnostic("P1: pr 7 --post-comment --fail-on-gate --min-score 81 posts comment 3 first, then exits 1 with the Quality line");

      const second = await run("80");
      assert.equal(second.code, 0, `exit ${second.code}\nstderr: ${second.stderr.slice(-600)}`);
      assert.match(second.stdout, /Updated scorecard comment on PR #7: https:\/\/github\.com\/acme\/widgets\/pull\/7#issuecomment-3/);
      const afterSecond = comments();
      assert.deepEqual(afterSecond.slice(0, 2), seeded);
      assert.deepEqual(afterSecond.filter((c) => c.login === "github-actions[bot]" && c.body.trimStart().startsWith(SCORES_MARKER)).map((c) => c.id), [3]);
      assert.equal(afterSecond.length, 3);
      const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Call);
      const writes = calls.filter((c) => c.args.includes("--method")).map((c) => `${c.args[c.args.indexOf("--method") + 1]} ${c.args.find((a) => a.startsWith("repos/"))}`);
      assert.deepEqual(writes, ["POST repos/acme/widgets/issues/7/comments", "PATCH repos/acme/widgets/issues/comments/3"]);
      assert.equal(calls.some((c) => c.args.includes("--hostname")), false);
      ctx.diagnostic("P2: the second run (--min-score 80) exits 0 and PATCHes comment 3; comments 1 (codeotter-rly[bot]) and 2 are unchanged; one marker comment by github-actions[bot]");

      assert.ok(bearers.length > 0);
      assert.deepEqual([...new Set(bearers)], [`Bearer ${secret}`]);
      for (const call of calls) {
        assert.equal(call.args.some((a) => a.includes(secret)), false);
        assert.equal((call.input ?? "").includes(secret), false);
      }
      for (const out of [first.stdout, first.stderr, second.stdout, second.stderr]) assert.equal(out.includes(secret), false);
      ctx.diagnostic(`P3: the key reached the model server only as the bearer token from OPENAI_API_KEY (${bearers.length} requests); it is in no gh argv or stdin and in no CLI output`);
    } finally {
      await new Promise<void>((resolve) => { model.closeAllConnections(); model.close(() => resolve()); });
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

// T1: Ollama on a CI runner runs on the CPU, so a model server on this machine gets the 900 s the bundled local models get; a remote
// endpoint keeps 180 s. The signal is already aborted, so fetch rejects at once and nothing is sent.
test("askModel: a model server on this machine gets 900 s, a remote endpoint 180 s", async () => {
  const { askModel } = await import("../core/models.ts");
  const seen: number[] = [];
  const timeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms: number) => {
    seen.push(ms);
    return timeout.call(AbortSignal, ms);
  };
  try {
    for (const baseUrl of ["http://127.0.0.1:11434/v1", "http://localhost:11434/v1", "https://api.openai.com/v1"]) {
      await assert.rejects(askModel("hi", { provider: "openai", api: "openai", baseUrl, model: "m", apiKey: "k", source: "env", signal: AbortSignal.abort() }));
    }
  } finally {
    AbortSignal.timeout = timeout;
  }
  assert.deepEqual(seen, [900000, 900000, 180000]);
});
