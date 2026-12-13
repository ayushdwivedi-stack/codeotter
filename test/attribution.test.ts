// The open-source line under the footer link of every comment CodeOtter posts on a pull request (the scores comment, the
// review summary, the triage comment and the PR tool comments): on by default, gone with CODEOTTER_HIDE_ATTRIBUTION=1.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadTools } from "./helpers/pr-tools.ts";

// The line as the product spec words it, not read back from the code under test.
// Plain markdown, no HTML, so every forge renders it.
const LINE = "_Reviewed by [CodeOtter](https://github.com/dharmeshgurnani/CodeOtter?utm_source=pr-comment&utm_medium=bot&utm_campaign=attribution), open-source self-hosted AI code review. ⭐ if it helped._";

test("review comments end with the open-source attribution unless it is turned off", async (ctx) => {
  const home = mkdtempSync(join(tmpdir(), "codeotter-attribution-"));
  const hadFlag = process.env.CODEOTTER_HIDE_ATTRIBUTION;
  Object.assign(process.env, { CODEOTTER_HOME: home, CODEOTTER_UPDATE_CHECK: "0" });
  delete process.env.PB_URL;
  delete process.env.CODEOTTER_HIDE_ATTRIBUTION;
  ctx.after(() => {
    if (hadFlag === undefined) delete process.env.CODEOTTER_HIDE_ATTRIBUTION;
    else process.env.CODEOTTER_HIDE_ATTRIBUTION = hadFlag;
    rmSync(home, { recursive: true, force: true });
  });

  const { attribution } = await import("../core/config.ts");
  const { formatReviewComment, formatScoresComment } = await import("../core/comments.ts");
  const { formatTriageComment } = await import("../core/review.ts");
  const url = "https://github.com/acme/shop/pull/7";
  const record = {
    pr: { url, number: 7, title: "fix totals", author: { login: "dev" }, baseRefName: "main", headRefName: "fix", changedFiles: 1, additions: 2, deletions: 1, files: [] },
    blast: { score: 10, files: 1, lines: 4, dirs: 1, hotspots: [], testFiles: 0, outsideCallers: 0, outsideFiles: 0 },
    review: { summary: "ok", verdict: "comment" as const, scores: { quality: 80, correctness_risk: 10, test_coverage: 50, readability: 80, pr_hygiene: 80 }, findings: [], walkthrough: [] },
  };
  const triage = { url, repo: "acme/shop", number: 7, title: "fix totals", headSha: "abc1234def", at: "2026-12-13T00:00:00Z", risk: 30, blast: 10, verdict: "ok" as const, stopAt: 75, model: "s1", seconds: 2 };
  // The four templates; the tool comment is the real <pr-tools> block with the forge and model stubbed, `attribution` the real one.
  const comments = async (): Promise<Record<string, string>> => {
    const t = loadTools({ answer: '{"title":"T","type":[],"summary":["s"],"files":[]}', attribution });
    await t.runPrTool(url, "describe");
    await t.runPrTool(url, "describe", { action: "comment" });
    return { scores: formatScoresComment(record), review: formatReviewComment(record), triage: formatTriageComment(triage), tool: t.calls.comments[0].extra[0][1] };
  };

  // --- default: each comment ends with its footer link, a blank line, then the line once
  const shown = await comments();
  for (const [name, body] of Object.entries(shown)) {
    assert.match(body, /\)(\*\*)?\n\n_Reviewed by \[CodeOtter\]/, `${name}: ${body.slice(-400)}`);
    assert.ok(body.endsWith(`\n\n${LINE}`) && !body.includes("<sub>"), `${name}: ${body.slice(-400)}`);
    assert.equal(body.split(LINE).length, 2, `${name}: the line appears once`);
  }
  assert.ok(shown.scores.includes("🔗 **[View full review details on CodeOtter →]") && shown.tool.includes("🔗 **[Open on CodeOtter →]") && shown.triage.includes("· [Full review]("));
  ctx.diagnostic("scores comment, review summary, triage comment and tool comment end with the footer link, then the line");

  // --- CODEOTTER_HIDE_ATTRIBUTION=1: each comment is exactly what it was, footer link last
  process.env.CODEOTTER_HIDE_ATTRIBUTION = "1";
  const hidden = await comments();
  for (const [name, body] of Object.entries(hidden)) {
    assert.ok(!body.includes("Reviewed by [CodeOtter]") && !body.includes("utm_campaign=attribution"), name);
    assert.equal(body, shown[name].slice(0, -`\n\n${LINE}`.length), `${name}: nothing else changed`);
    assert.match(body, /\)(\*\*)?$/, name);
  }
  ctx.diagnostic("CODEOTTER_HIDE_ATTRIBUTION=1 leaves each comment as it was");

  // --- only 1 opts out; the variable is read on each call
  for (const v of ["0", ""]) {
    process.env.CODEOTTER_HIDE_ATTRIBUTION = v;
    assert.equal(attribution(), `\n\n${LINE}`, `"${v}" keeps the line`);
  }
  process.env.CODEOTTER_HIDE_ATTRIBUTION = "1";
  assert.equal(attribution(), "");
  delete process.env.CODEOTTER_HIDE_ATTRIBUTION;
  assert.equal(attribution(), `\n\n${LINE}`);
  ctx.diagnostic("0 and empty keep the line; the variable is read on each call");
});
