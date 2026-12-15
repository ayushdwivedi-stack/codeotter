// bin/calibrate-triage.ts: the threshold maths and rule, and a run over a labelled set with a stubbed System One that goes
// through the product's own scoreTriage() and is not asked twice for the same change.
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Change, Scored } from "../bin/calibrate-triage.ts";

test("triage calibration: metrics, threshold rule, scoring with a cache", async (ctx) => {
  const home = mkdtempSync(join(tmpdir(), "codeotter-calibration-"));
  Object.assign(process.env, { CODEOTTER_HOME: home, PB_URL: "http://127.0.0.1:9", CODEOTTER_UPDATE_CHECK: "0" });
  const realFetch = globalThis.fetch;
  ctx.after(() => { globalThis.fetch = realFetch; rmSync(home, { recursive: true, force: true }); });
  const { auc, parseSet, recommend, report, scoreSet, thresholdRows, wilsonLow } = await import("../bin/calibrate-triage.ts");
  const { TRIAGE_STOP } = await import("../core/review.ts");
  const { s1ConfigFrom } = await import("../core/models.ts");

  const many = (label: Scored["label"], risk: number, n: number): Scored[] => Array.from({ length: n }, (_, i) => ({ id: `${label}-${risk}-${i}`, label, risk, blast: 0 }));
  // 20 bad: 10 at 100, 5 at 75, 5 at 25. 20 clean: 2 at 75, 8 at 50, 10 at 0.
  const scored = [...many("reverted", 100, 10), ...many("incident", 75, 5), ...many("reverted", 25, 5), ...many("clean", 75, 2), ...many("clean", 50, 8), ...many("clean", 0, 10)];
  const rows = thresholdRows(scored, [25, 50, 75, 100]);
  const at = (t: number) => { const r = rows.find((x) => x.threshold === t); assert.ok(r); return r; };
  assert.deepEqual(rows.map((r) => r.stopped), [30, 25, 17, 10], "a score equal to the threshold stops");
  assert.deepEqual(rows.map((r) => r.recall), [1, 0.75, 0.75, 0.5]);
  assert.equal(at(25).precision, 20 / 30);
  assert.equal(at(75).precision, 15 / 17);
  assert.equal(at(75).f1, 30 / 37);
  assert.equal(at(75).stopRate, 17 / 40);
  assert.equal(at(75).cleanStopped, 2 / 20);
  assert.deepEqual([thresholdRows(many("clean", 0, 1).concat(many("reverted", 0, 1)), [25])[0].precision], [null], "nothing stopped has no precision");
  assert.throws(() => thresholdRows(many("clean", 0, 3), [25]), /at least one/);
  assert.ok(Math.abs(wilsonLow(15, 17) - 0.6566) < 0.001 && wilsonLow(0, 0) === 0);
  assert.equal(auc([...many("reverted", 75, 2), ...many("clean", 75, 2)]), 0.5);
  assert.equal(auc([...many("reverted", 100, 2), ...many("clean", 75, 2)]), 1);
  ctx.diagnostic("precision, recall, F1, stop rate, Wilson bound and AUC match hand-computed values");

  // 25 has full recall and 67% precision, but its lower bound (49%) does not beat the 50% of stopping at random
  assert.equal(recommend(rows, 0.5, { rule: "recall", minPrecision: 0.6 })?.threshold, 75, "equal recall at 50 and 75: the more precise one");
  assert.equal(recommend(rows, 0.4, { rule: "recall", minPrecision: 0.6 })?.threshold, 25);
  assert.equal(recommend(rows, 0.5, { rule: "recall", minPrecision: 0.9 })?.threshold, 100);
  assert.equal(recommend(rows, 0.4, { rule: "f1", minPrecision: 0 })?.threshold, 75);
  const flat = [...many("reverted", 50, 20), ...many("clean", 50, 20)];
  assert.equal(recommend(thresholdRows(flat, [25, 50, 75, 100]), 0.5, { rule: "recall", minPrecision: 0 }), null, "no separation, no threshold");
  const about = { model: "stub", current: 75, failed: ["acme/api#9 (clean): HTTP 406"] };
  const md = report(scored, rows, [25, 50, 75, 100], { rule: "recall", minPrecision: 0.6 }, about);
  assert.ok(md.includes("| 75 | 17 | 88% | 75% | 0.81 | 43% | 10% |") && md.includes("**Recommended threshold: 75**") && md.includes("15 reverted, 5 incident, 20 clean), 1 not scored") && md.includes("- acme/api#9 (clean): HTTP 406"), md);
  assert.ok(report(flat, thresholdRows(flat, [25]), [25], { rule: "recall", minPrecision: 0.6 }, about).includes("threshold: none.** No threshold passes the rule; keep the current default (75)"));
  assert.ok(!report(scored, thresholdRows(scored, [70, 75]), [25], { rule: "recall", minPrecision: 0.6 }, about).includes("threshold: 70"), "only values the setting takes are recommended");
  ctx.diagnostic("the rule picks the highest recall above the floor and beyond chance, else recommends nothing");

  assert.ok((TRIAGE_STOP.default - TRIAGE_STOP.min) % TRIAGE_STOP.step === 0 && TRIAGE_STOP.default <= TRIAGE_STOP.max);
  const ok = (r: string) => /^[\w.-]+\/[\w.-]+$/.test(r);
  const set = parseSet(['{"repo":"acme/api","pr":1,"label":"reverted","note":"reverted by #2"}', "", '{"repo":"acme/api","pr":3,"label":"clean"}', '{"diff":"a.diff","title":"x","label":"incident"}'].join("\n"), ok);
  assert.deepEqual(set.map((r) => [r.pr ?? r.diff, r.label]), [[1, "reverted"], [3, "clean"], ["a.diff", "incident"]]);
  for (const [line, why] of [['{"repo":"acme/api","pr":1,"label":"bad"}', /Line 1: label/], ['{"repo":"acme","pr":1,"label":"clean"}', /owner\/name/], ['{"repo":"a/b","label":"clean"}', /either pr or diff/], ["x", /not JSON/], ['{"repo":"a/b","pr":1,"label":"clean"}\n{"repo":"a/b","pr":1,"label":"reverted"}', /Line 2: a\/b#1 is already/]] as const) assert.throws(() => parseSet(line, ok), why);
  ctx.diagnostic("the set is validated line by line, duplicates refused");

  let calls = 0;
  let down = false;
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), "https://api.typesafe.ai/v1/systemone");
    calls++;
    if (down) return new Response("no", { status: 400 });
    const body = JSON.parse(String(init?.body)) as { state: { pull_request: string }; questions: Record<string, { type: string }> };
    assert.deepEqual(Object.keys(body.questions), ["score_correctness_risk", "score_blast_radius"], "the questions triage asks");
    return new Response(JSON.stringify({ answers: { score_correctness_risk: { score: body.state.pull_request.includes("Title: risky") ? 3 : 1 }, score_blast_radius: { score: 2 } } }), { status: 200 });
  };
  const c = s1ConfigFrom({ provider: "jev", model: "jev-1.13.0", apiKey: "k" });
  assert.ok(c.enabled && c.apiKey === "k");
  let loads = 0;
  const load = async (r: { pr?: number }): Promise<Change> => {
    loads++;
    if (r.pr === 4) throw new Error("diff too large");
    return { pr: { url: "", number: Number(r.pr), title: r.pr === 1 ? "risky" : "safe", body: "", author: { login: "" }, baseRefName: "", headRefName: "", changedFiles: 1, additions: 1, deletions: 0, files: [{ path: "a.ts", additions: 1, deletions: 0 }] }, diff: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,2 @@\n a\n+b\n" };
  };
  const prs = parseSet([1, 3, 4].map((n) => JSON.stringify({ repo: "acme/api", pr: n, label: n === 1 ? "reverted" : "clean" })).join("\n"), ok);
  const cache = join(home, "cache");
  const first = await scoreSet(prs, c, cache, load);
  assert.deepEqual(first.scored, [{ id: "acme/api#1", label: "reverted", risk: 75, blast: 50 }, { id: "acme/api#3", label: "clean", risk: 25, blast: 50 }]);
  assert.deepEqual(first.failed, ["acme/api#4 (clean): diff too large"], "a pull request that cannot be read gets no score");
  assert.equal(calls, 2);
  appendFileSync(join(cache, "answers.jsonl"), '{"key":"half');
  assert.deepEqual((await scoreSet(prs, c, cache, load)).scored, first.scored);
  assert.deepEqual([calls, loads], [2, 4], "a re-run asks and reads only what is missing");
  await scoreSet(prs.slice(0, 1), { ...c, model: "jev-latest" }, cache, load);
  assert.equal(calls, 3, "another model is asked again");
  ctx.diagnostic("scores come from scoreTriage; a re-run uses the cache; failures are listed, never scored");

  down = true;
  const more = parseSet([11, 12, 13, 14, 15, 16].map((n) => JSON.stringify({ repo: "acme/api", pr: n, label: "clean" })).join("\n"), ok);
  await assert.rejects(scoreSet(more, { ...c, model: "down" }, cache, load), /Stopped after 5 failures in a row.*TypeSafe Jev 400/);
  assert.equal(calls, 8);
  ctx.diagnostic("a failing model stops the run");
});
