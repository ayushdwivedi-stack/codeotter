// CLI diff stats parser (tui/codeotter.ts parseDiff): only file headers before the first @@ hunk header
// are skipped, so added lines starting with "++ " and removed lines starting with "-- " inside a hunk are counted.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("CLI parseDiff: hunk lines starting with -- or ++ are counted", async (ctx) => {
  // tui/codeotter.ts loads $CODEOTTER_HOME/.env (else the working directory's .env) when it is imported: point it at an empty folder first.
  const home = mkdtempSync(join(tmpdir(), "codeotter-cli-parse-diff-"));
  Object.assign(process.env, { CODEOTTER_HOME: home, CODEOTTER_UPDATE_CHECK: "0", PB_URL: "" });
  ctx.after(() => rmSync(home, { recursive: true, force: true }));
  const { parseDiff } = await import("../tui/codeotter.ts");

  // (1) SQL comment replacement: removed "-- users table" appears as "--- users table" inside the hunk.
  {
    const diff = [
      "diff --git a/schema.sql b/schema.sql",
      "index 1111111..2222222 100644",
      "--- a/schema.sql",
      "+++ b/schema.sql",
      "@@ -1,2 +1,2 @@",
      "--- users table",
      "+-- users table, one row per account",
      "-CREATE TABLE users (id INT);",
      "+CREATE TABLE users (id INT PRIMARY KEY);",
      "",
    ].join("\n");
    assert.deepEqual(parseDiff(diff), [{ path: "schema.sql", additions: 2, deletions: 2 }]);
  }
  ctx.diagnostic("SQL diff with removed '-- ' comment and changed CREATE TABLE counts 2 additions, 2 deletions");

  // (2) Added line whose content starts with "++ " appears as "+++ " inside the hunk.
  {
    const diff = [
      "diff --git a/counter.c b/counter.c",
      "index 1111111..2222222 100644",
      "--- a/counter.c",
      "+++ b/counter.c",
      "@@ -1,3 +1,4 @@",
      " int main(void) {",
      "+++ count;",
      "   return 0;",
      " }",
      "",
    ].join("\n");
    assert.deepEqual(parseDiff(diff), [{ path: "counter.c", additions: 1, deletions: 0 }]);
  }
  ctx.diagnostic("added line starting with '++ ' inside a hunk is counted as an addition");

  // (3) New file ("--- /dev/null") and deleted file ("+++ /dev/null").
  {
    const newFileDiff = [
      "diff --git a/added.sql b/added.sql",
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ b/added.sql",
      "@@ -0,0 +1,2 @@",
      "+-- new file comment",
      "+SELECT 1;",
      "",
    ].join("\n");
    assert.deepEqual(parseDiff(newFileDiff), [{ path: "added.sql", additions: 2, deletions: 0 }]);

    const deletedFileDiff = [
      "diff --git a/removed.sql b/removed.sql",
      "deleted file mode 100644",
      "index 1111111..0000000",
      "--- a/removed.sql",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "--- old file comment",
      "-SELECT 1;",
      "",
    ].join("\n");
    assert.deepEqual(parseDiff(deletedFileDiff), [{ path: "removed.sql", additions: 0, deletions: 2 }]);
  }
  ctx.diagnostic("new file ('--- /dev/null') and deleted file ('+++ /dev/null') headers are skipped while hunk lines are counted");

  // (4) Two files in one diff: inHunk resets on the next "diff --git" and counts do not leak between files.
  {
    const multiFileDiff = [
      "diff --git a/first.sql b/first.sql",
      "index 1111111..2222222 100644",
      "--- a/first.sql",
      "+++ b/first.sql",
      "@@ -1,2 +1,2 @@",
      "--- old note",
      "+-- new note",
      " SELECT 1;",
      "diff --git a/second.c b/second.c",
      "index 3333333..4444444 100644",
      "--- a/second.c",
      "+++ b/second.c",
      "@@ -1,2 +1,3 @@",
      " void step(void) {",
      "+++ n;",
      " }",
      "",
    ].join("\n");
    assert.deepEqual(parseDiff(multiFileDiff), [
      { path: "first.sql", additions: 1, deletions: 1 },
      { path: "second.c", additions: 1, deletions: 0 },
    ]);
  }
  ctx.diagnostic("two files in one diff keep separate counts and skip the second file's --- / +++ headers");
});

test("CLI parseDiff: quoted paths keep their own name and line counts", async (ctx) => {
  // Same bootstrap as above: an empty $CODEOTTER_HOME keeps the module import away from a real .env.
  const home = mkdtempSync(join(tmpdir(), "codeotter-cli-parse-diff-quoted-"));
  Object.assign(process.env, { CODEOTTER_HOME: home, CODEOTTER_UPDATE_CHECK: "0", PB_URL: "" });
  ctx.after(() => rmSync(home, { recursive: true, force: true }));
  const { parseDiff } = await import("../tui/codeotter.ts");

  // git quotes a non-ASCII path and writes each byte as \ plus three octal digits (#167).
  const quotedDiff = [
    "diff --git a/app.ts b/app.ts",
    "index 1111111..2222222 100644",
    "--- a/app.ts",
    "+++ b/app.ts",
    "@@ -1 +1,2 @@",
    " a",
    "+b",
    'diff --git "a/caf\\303\\251.md" "b/caf\\303\\251.md"',
    "new file mode 100644",
    "index 0000000..3333333",
    "--- /dev/null",
    '+++ "b/caf\\303\\251.md"',
    "@@ -0,0 +1,2 @@",
    "+y",
    "+z",
    "",
  ].join("\n");
  assert.deepEqual(parseDiff(quotedDiff), [
    { path: "app.ts", additions: 1, deletions: 0 },
    { path: "café.md", additions: 2, deletions: 0 },
  ]);

  // A quoted path that holds a tab name decodes to one file name.
  const escapes = [
    'diff --git "a/tab\\there.md" "b/tab\\there.md"',
    "--- \"a/tab\\there.md\"",
    "+++ \"b/tab\\there.md\"",
    "@@ -1 +1,2 @@",
    " a",
    "+b",
    "",
  ].join("\n");
  assert.deepEqual(parseDiff(escapes), [{ path: "tab\there.md", additions: 1, deletions: 0 }]);
  ctx.diagnostic("quoted headers decode git's octal escapes and keep their own counts");
});
