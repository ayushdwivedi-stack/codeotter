// The Markdown scorecard `codeotter pr <number> --post-comment` posts (tui/codeotter.ts formatMarkdownComment): marker, score
// rows and labels, optional gate and summary sections, findings with locations and suggestion blocks, and the footer.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { LocalReview } from "../tui/codeotter.ts";

test("CLI PR comment: scorecard Markdown", async (ctx) => {
  // tui/codeotter.ts loads $CODEOTTER_HOME/.env when it is imported: point it at an empty folder first.
  const home = mkdtempSync(join(tmpdir(), "codeotter-cli-comment-"));
  Object.assign(process.env, { CODEOTTER_HOME: home, CODEOTTER_UPDATE_CHECK: "0", PB_URL: "" });
  ctx.after(() => rmSync(home, { recursive: true, force: true }));
  const { formatMarkdownComment } = await import("../tui/codeotter.ts");
  const review = (overrides: Partial<LocalReview> = {}): LocalReview => ({
    title: "Fix parser",
    summary: "Tightens the parser.",
    files: [],
    scores: { quality: 80, correctness_risk: 30, test_coverage: 55, readability: 70, pr_hygiene: 90 },
    blast: { score: 40, lines: 12, outsideCallers: 0, outsideFiles: 0 },
    outsideImpact: { outsideCallers: 0, uniqueFiles: 0, callers: [] },
    gates: [],
    findings: [],
    walkthrough: [],
    ...overrides,
  });

  const base = formatMarkdownComment(review());
  const lines = base.split("\n");
  assert.equal(lines[0], "<!-- codeotter:scores -->");
  ctx.diagnostic("the comment starts with the codeotter:scores marker");

  const rows: [string, number][] = [
    ["Quality", 80],
    ["Blast Radius", 40],
    ["Correctness Risk", 30],
    ["Test Coverage", 55],
    ["Readability", 70],
    ["PR Hygiene", 90],
  ];
  for (const [metric, score] of rows) {
    const matching = lines.filter((line) => line.startsWith(`| **${metric}** |`));
    assert.equal(matching.length, 1, metric);
    assert.ok(matching[0].includes(`| **${score}** / 100 |`), matching[0]);
  }
  ctx.diagnostic("one row per score, each showing the input number");

  const qualityLabel = (quality: number) =>
    formatMarkdownComment(review({ scores: { ...review().scores, quality } }))
      .split("\n")
      .find((line) => line.startsWith("| **Quality** |"))!
      .split("|")[3]
      .trim();
  assert.equal(qualityLabel(0), "Broken or wrong");
  assert.equal(qualityLabel(12), "Broken or wrong");
  assert.equal(qualityLabel(13), "Works but sloppy");
  assert.equal(qualityLabel(100), "Exemplary");
  ctx.diagnostic("scores 0, 12, 13 and 100 get the label at Math.round(score / 25)");

  assert.ok(!base.includes("Pre-Merge Gate Status"));
  const gated = formatMarkdownComment(
    review({
      gates: [
        { id: "tests", label: "Tests added", pass: true, explanation: "New spec." },
        { id: "secrets", label: "No secrets", pass: false, explanation: "Token in config." },
      ],
    }),
  );
  assert.ok(gated.includes("#### 🛡️ Pre-Merge Gate Status"));
  assert.ok(gated.includes("| **Tests added** | ✅ Passed | New spec. |"));
  assert.ok(gated.includes("| **No secrets** | ❌ Failed | Token in config. |"));
  ctx.diagnostic("the gate section appears only with gates, with Passed and Failed rows");

  assert.ok(base.includes("#### 📝 Summary"));
  assert.ok(!formatMarkdownComment(review({ summary: "" })).includes("Summary"));
  ctx.diagnostic("an empty summary has no Summary heading");

  const withFindings = formatMarkdownComment(
    review({
      findings: [
        { file: "src/a.ts", line: 12, severity: "high", title: "Off by one", detail: "", suggestion: "i < n" },
        { file: "src/b.ts", line: null, severity: "note", title: "Naming", detail: "", suggestion: "" },
      ],
    }),
  );
  assert.ok(withFindings.includes("`src/a.ts:12`: **Off by one**"));
  assert.ok(withFindings.includes("`src/b.ts`: **Naming**"));
  assert.ok(withFindings.includes("  ```suggestion\n  i < n\n  ```"));
  assert.equal(withFindings.match(/```suggestion/g)?.length, 1);
  ctx.diagnostic("findings print file:line or the file alone, and a suggestion gets a suggestion block");
  const multilineSuggestion = formatMarkdownComment(
    review({
      findings: [
        { file: "src/a.ts", line: 12, severity: "high", title: "Off by one", detail: "", suggestion: "const x = 1;\nconst y = 2;" },
        { file: "src/b.ts", line: 3, severity: "note", title: "Naming", detail: "", suggestion: "" },
      ],
    }),
  );
  assert.ok(multilineSuggestion.includes("  ```suggestion\n  const x = 1;\n  const y = 2;\n  ```"));
  assert.ok(multilineSuggestion.includes("\n- **[NOTE]** `src/b.ts:3`: **Naming**"));
  ctx.diagnostic("multiline suggestions stay indented inside their list item and do not swallow later findings");
  assert.ok(base.endsWith("*Generated autonomously by [CodeOtter](https://github.com/dharmeshgurnani/CodeOtter)*"));
  ctx.diagnostic("the comment ends with the footer link");
});
