import assert from 'node:assert/strict';
import { execFileSync, spawn as spawnProcess, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { test } from 'node:test';

test('CLI: help, version, MCP, installation isolation', async (ctx) => {

// Never read or write the real ~/.codeotter/connection.json.
const connTemp = mkdtempSync(join(tmpdir(), 'codeotter-conn-'));
process.env.CODEOTTER_CONNECTION_FILE = join(connTemp, 'connection.json');
delete process.env.CODEOTTER_URL;
const cli = fileURLToPath(new URL('../tui/codeotter.ts', import.meta.url));
const run = (args: string[], input?: string): string => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', input, timeout: 10000 });
assert.match(run(['--help']), /CodeOtter CLI/);
assert.match(run(['--version']), /\d+\.\d+\.\d+/);
const EXPECTED_LOCAL_TOOLS = [
  'codeotter_review_diff',
  'codeotter_get_gates',
  'codeotter_review_local',
  'codeotter_blast_radius',
  'codeotter_check_gates',
  'codeotter_review_pr',
];
const messages = [
  { jsonrpc: '2.0', id: 1, method: 'initialize' },
  { jsonrpc: '2.0', method: 'notifications/initialized' },
  { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'codeotter_get_gates', arguments: {} } },
  { jsonrpc: '2.0', id: 4, method: 'prompts/list' },
];
const responses = run(['mcp'], messages.map(message => JSON.stringify(message)).join('\n') + '\n').trim().split('\n').map(line => JSON.parse(line));
assert.equal(responses.length, 4, 'MCP stdout contains only protocol responses (notifications get no reply)');
assert.equal(responses[0].result.serverInfo.name, 'codeotter-mcp');
assert.deepEqual(responses[1].result.tools.map((tool: { name: string }) => tool.name), EXPECTED_LOCAL_TOOLS);
const definitions = JSON.parse(responses[2].result.content[0].text);
assert(definitions.gates.length > 0);
assert(Object.keys(definitions.rubrics).length > 0);
assert(responses[3].result.prompts.length >= 3);
const temp = mkdtempSync(join(tmpdir(), 'codeotter-cli-env-'));
try {
  const installation = join(temp, 'installation');
  mkdirSync(installation);
  writeFileSync(join(temp, '.env'), 'CODEOTTER_TEST_INSTALLATION=wrong\n');
  writeFileSync(join(installation, '.env'), 'CODEOTTER_TEST_INSTALLATION=selected\n');
  const probe = `await import(${JSON.stringify(new URL('../tui/codeotter.ts', import.meta.url).href)}); console.log(process.env.CODEOTTER_TEST_INSTALLATION)`;
  const env: NodeJS.ProcessEnv = { ...process.env, CODEOTTER_HOME: installation };
  delete env.CODEOTTER_TEST_INSTALLATION;
  const result = execFileSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: temp, env, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.trim(), 'selected', 'Explicit installation ignores the working directory env');

  // Argument validation: bad flags and unknown commands exit 2 before any git or model work runs.
  // `temp` is not a git repository, so a review that slipped past validation would fail with exit 1, not 2.
  const spawn = (args: string[], input = '') => spawnSync(process.execPath, [cli, ...args], { cwd: temp, env, encoding: 'utf8', input, timeout: 10000 });

  // Colour follows FORCE_COLOR like Node's own: on even when stdout is a pipe (CI logs), off for 0.
  // `review --diff` on an empty file prints the coloured "No changes detected" line and exits 0.
  const emptyDiff = join(temp, 'empty.diff');
  writeFileSync(emptyDiff, '');
  const colourRun = (forceColor: string) => spawnSync(process.execPath, [cli, 'review', '--diff', emptyDiff], { cwd: temp, env: { ...env, FORCE_COLOR: forceColor }, encoding: 'utf8', timeout: 10000 });
  const forced = colourRun('1');
  assert.equal(forced.status, 0, forced.stderr);
  assert.match(forced.stdout, /No changes detected/);
  assert.match(forced.stdout, /\x1b\[/, 'FORCE_COLOR=1 keeps colour when stdout is not a terminal');
  const disabled = colourRun('0');
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.match(disabled.stdout, /No changes detected/);
  assert.doesNotMatch(disabled.stdout, /\x1b\[/, 'FORCE_COLOR=0 turns colour off');
  // `node --test` sets FORCE_COLOR=1 for each test file when its own output is coloured, so leave the inherited value out here.
  const plainEnv: NodeJS.ProcessEnv = { ...env };
  delete plainEnv.FORCE_COLOR;
  const notForced = spawnSync(process.execPath, [cli, 'review', '--diff', emptyDiff], { cwd: temp, env: plainEnv, encoding: 'utf8', timeout: 10000 });
  assert.doesNotMatch(notForced.stdout, /\x1b\[/, 'without FORCE_COLOR a pipe stays plain');
  const noValue = spawn(['--min-score']);
  assert.equal(noValue.status, 2, '--min-score without a value exits 2');
  assert.match(noValue.stderr, /Missing value for --min-score/);
  const notNumber = spawn(['--min-score', 'abc']);
  assert.equal(notNumber.status, 2, '--min-score abc exits 2');
  assert.match(notNumber.stderr, /--min-score/);
  // A flag given twice uses its last value, and that value is the one checked (#188).
  const lastInvalid = spawn(['review', '--diff', emptyDiff, '--min-score', '50', '--min-score', '500']);
  assert.equal(lastInvalid.status, 2, 'the last --min-score is the one used and checked');
  assert.match(lastInvalid.stderr, /got "500"/);
  const lastValid = spawn(['review', '--diff', emptyDiff, '--min-score', '500', '--min-score', '50']);
  assert.equal(lastValid.status, 0, 'a later value overrides an earlier one');
  const lastMissing = spawn(['review', '--diff', emptyDiff, '--min-score', '50', '--min-score']);
  assert.equal(lastMissing.status, 2, 'a last --min-score without a value exits 2');
  assert.match(lastMissing.stderr, /Missing value for --min-score/);
  const aliasLast = spawn(['ci', '--base', 'main', '-b', '']);
  assert.equal(aliasLast.status, 2, '-b after --base is the one used');
  assert.equal(aliasLast.stderr.trim(), 'Missing value for --base');
  const outOfRange = spawn(['ci', '--min-score', '150', '--diff', emptyDiff]);
  assert.equal(outOfRange.status, 2, '--min-score 150 exits 2');
  assert.match(outOfRange.stderr, /0 to 100/);
  const aboveMax = spawn(['ci', '--min-score', '101', '--diff', emptyDiff]);
  assert.equal(aboveMax.status, 2, '--min-score 101 exits 2');
  assert.match(aboveMax.stderr, /0 to 100/);
  const inRange = spawn(['ci', '--min-score', '100', '--diff', emptyDiff]);
  assert.equal(inRange.status, 0, '--min-score 100 exits 0');
  const flagAsValue = spawn(['--base', '--json']);
  assert.equal(flagAsValue.status, 2, 'a flag where a value belongs exits 2');
  assert.match(flagAsValue.stderr, /Missing value for --base/);
  // An empty value is a usage error for --base, --diff and --min-score: it used to read as "not
  // given" (or as a zero score), so `ci --base "$BASE"` with an unset BASE in CI reviewed the
  // clean working tree and passed the gate without reviewing the branch.
  const equalsBase = spawn(['ci', '--base=']);
  assert.equal(equalsBase.status, 2, '--base= exits 2');
  assert.equal(equalsBase.stderr.trim(), 'Missing value for --base');
  const emptyBase = spawn(['ci', '-b', '']);
  assert.equal(emptyBase.status, 2, '-b "" exits 2');
  assert.equal(emptyBase.stderr.trim(), 'Missing value for --base');
  const emptyDiffFlag = spawn(['ci', '--diff', '']);
  assert.equal(emptyDiffFlag.status, 2, '--diff "" exits 2');
  assert.equal(emptyDiffFlag.stderr.trim(), 'Missing value for --diff');
  const equalsMinScore = spawn(['ci', '--min-score=', '--diff', emptyDiff]);
  assert.equal(equalsMinScore.status, 2, '--min-score= exits 2');
  assert.equal(equalsMinScore.stderr.trim(), 'Missing value for --min-score');
  // Whitespace counts as empty too: Number(" ") is 0, which used to let every score pass the gate.
  const spaceMinScore = spawn(['ci', '--min-score', ' ', '--diff', emptyDiff]);
  assert.equal(spaceMinScore.status, 2, '--min-score " " exits 2');
  assert.equal(spaceMinScore.stderr.trim(), 'Missing value for --min-score');
  // Other value flags keep treating "" as "not given": `--model "$MODEL"` must still work.
  const emptyModel = spawn(['review', '--model', '', '--diff', emptyDiff]);
  assert.equal(emptyModel.status, 0, 'an empty --model still means "not given"');
  const unknown = spawn(['frobnicate']);
  assert.equal(unknown.status, 2, 'unknown command exits 2');
  assert.match(unknown.stderr, /Unknown command: frobnicate/);
  assert.match(unknown.stderr, /USAGE/, 'help goes to stderr for an unknown command');
  assert.equal(unknown.stdout.trim(), '', 'nothing on stdout for an unknown command');
  assert.doesNotMatch(unknown.stderr, /did you mean/, 'a word that is not close to a command gets no hint');
  const typoCommand = spawn(['reveiw']);
  assert.equal(typoCommand.status, 2, 'a mistyped command exits 2');
  assert.match(typoCommand.stderr, /Unknown command: reveiw \(did you mean review\?\)/, 'a mistyped command suggests the real command on the same line');
  assert.match(typoCommand.stderr, /USAGE/, 'help still goes to stderr for a mistyped command');
  const typoConnect = spawn(['conect']);
  assert.equal(typoConnect.status, 2, 'conect exits 2');
  assert.match(typoConnect.stderr, /did you mean connect\?/);
  const shortWord = spawn(['xy']);
  assert.equal(shortWord.status, 2, 'a two-letter word exits 2');
  assert.match(shortWord.stderr, /Unknown command: xy/);
  assert.doesNotMatch(shortWord.stderr, /did you mean/, 'a one- or two-letter word gets no hint');
  const helpOk = spawn(['help']);
  assert.equal(helpOk.status, 0, 'help exits 0');
  assert.match(helpOk.stdout, /USAGE/, 'help goes to stdout');
  assert.match(helpOk.stdout, /GitHub pull request/, 'help says pr is for GitHub pull requests');

  const emptyPath = join(temp, 'empty-bin');
  mkdirSync(emptyPath);
  const prNoGhEnv: NodeJS.ProcessEnv = { ...env, PATH: emptyPath };
  delete prNoGhEnv.Path;
  const prNoGh = spawnSync(process.execPath, [cli, 'pr', '42'], { cwd: temp, env: prNoGhEnv, encoding: 'utf8', timeout: 10000 });
  assert.equal(prNoGh.status, 1, 'codeotter pr without gh exits 1');
  assert.match(prNoGh.stderr, /GitHub CLI/, 'codeotter pr without gh names the GitHub CLI');
  assert.doesNotMatch(prNoGh.stderr, /ENOENT/, 'codeotter pr without gh does not expose raw ENOENT');
  const prNoGhJson = spawnSync(process.execPath, [cli, 'pr', '42', '--json'], { cwd: temp, env: prNoGhEnv, encoding: 'utf8', timeout: 10000 });
  assert.equal(prNoGhJson.status, 1, 'codeotter pr --json without gh exits 1');
  assert.equal(prNoGhJson.stdout, '', 'codeotter pr --json prints nothing on stdout when it fails');
  assert.match(prNoGhJson.stderr, /GitHub CLI/, 'codeotter pr --json without gh names the GitHub CLI on stderr');
  const typoStaged = spawn(['review', '--stagged']);
  assert.equal(typoStaged.status, 2, 'review --stagged exits 2');
  assert.match(typoStaged.stderr, /Unknown option: --stagged/);
  assert.match(typoStaged.stderr, /did you mean --staged\?/, 'a one-letter typo suggests the real flag');
  assert.match(typoStaged.stderr, /USAGE/, 'help goes to stderr for an unknown option');
  const typoGate = spawn(['review', '--fail-on-gates']);
  assert.equal(typoGate.status, 2, 'review --fail-on-gates exits 2');
  assert.match(typoGate.stderr, /Unknown option: --fail-on-gates/);
  assert.match(typoGate.stderr, /did you mean --fail-on-gate\?/);
  const typoScore = spawn(['ci', '--min-scor', '80']);
  assert.equal(typoScore.status, 2, 'ci --min-scor 80 exits 2');
  assert.match(typoScore.stderr, /Unknown option: --min-scor/);
  const extraWord = spawn(['review', '--files', 'a.ts', 'b.ts']);
  assert.equal(extraWord.status, 2, 'review --files a.ts b.ts exits 2');
  assert.match(extraWord.stderr, /Unexpected argument: b\.ts/);
  const prFlagFirst = spawnSync(process.execPath, [cli, 'pr', '--model', 'qwen2.5-coder', '42'], { cwd: temp, env: { ...env, PATH: emptyPath }, encoding: 'utf8', timeout: 10000 });
  assert.match(prFlagFirst.stdout, /Fetching PR #42\.\.\./, 'pr reads its argument after a flag');
  const prJsonNoNumber = spawn(['pr', '--json']);
  assert.equal(prJsonNoNumber.status, 1, 'pr --json without a number exits 1');
  assert.match(prJsonNoNumber.stderr, /Please specify a PR URL or PR number/, 'pr --json with no number asks for one instead of reading the flag');
  const connectFlagFirst = spawn(['connect', '--token', 'abc', 'http://127.0.0.1:9']);
  assert.equal(connectFlagFirst.status, 1, 'connect uses the URL after a flag');
  assert.match(connectFlagFirst.stdout + connectFlagFirst.stderr, /Could not connect/);
  const commaFiles = spawn(['review', '--files', 'a.ts,b.ts', '--json']);
  assert.equal(commaFiles.status, 1, 'review --files a.ts,b.ts --json gets past validation and then fails outside a git repo');
  const loneDash = spawn(['review', '--diff', '-', '--json'], '');
  assert.notEqual(loneDash.status, 2, '--diff - still means standard input, not an unknown option');
  const tokenDash = spawn(['connect', '--token', '-'], '');
  assert.notEqual(tokenDash.status, 2, '--token - still reads the token from standard input');
  const unknownProvider = spawn(['review', '--provider', 'groqq', '--diff', emptyDiff]);
  assert.equal(unknownProvider.status, 2, 'an unknown --provider exits 2');
  assert.match(unknownProvider.stderr, /Unknown provider: groqq/);
  assert.match(unknownProvider.stderr, /did you mean groq\?/, 'a one-letter typo suggests the real provider');
  assert.match(unknownProvider.stderr, /Accepted providers: anthropic/, 'the error lists the accepted names');
  const customProvider = spawn(['review', '--provider', 'custom', '--base-url', 'http://127.0.0.1:9/v1', '--diff', emptyDiff]);
  assert.equal(customProvider.status, 0, `--provider custom with --base-url still exits 0 on an empty diff: ${customProvider.stderr}`);
  const eqRange = spawn(['ci', '--min-score=150', '--diff', emptyDiff]);
  assert.equal(eqRange.status, 2, '--min-score=150 in equals form exits 2 on the range check');
  assert.match(eqRange.stderr, /0 to 100/);
  const eqOk = spawn(['ci', `--min-score=100`, `--diff=${emptyDiff}`]);
  assert.equal(eqOk.status, 0, `--min-score=100 and --diff=... in equals form exit 0 on an empty diff: ${eqOk.stderr}`);
  const eqBool = spawn(['ci', '--json=true', '--diff', emptyDiff]);
  assert.equal(eqBool.status, 2, 'a boolean option with a value stays an unknown option');
  assert.match(eqBool.stderr, /Unknown option: --json=true/);
  ctx.diagnostic('CLI argument validation: missing/invalid flag values and unknown commands exit 2.');

  // `--json` is for scripts, so an empty diff is still one parseable JSON document and not the human line.
  for (const command of ['review', 'ci']) {
    const emptyJson = spawn([command, '--json', '--diff', emptyDiff]);
    assert.equal(emptyJson.status, 0, `${command} --json on an empty diff exits 0: ${emptyJson.stderr}`);
    assert.deepEqual(JSON.parse(emptyJson.stdout), { empty: true, summary: 'No changes detected.' }, `${command} --json on an empty diff prints one JSON object`);
  }
  const emptyText = spawn(['review', '--diff', emptyDiff]);
  assert.equal(emptyText.status, 0, `review on an empty diff exits 0: ${emptyText.stderr}`);
  assert.match(emptyText.stdout, /No changes detected in diff/, 'without --json the human line is unchanged');
  ctx.diagnostic('review/ci --json answer an empty diff with a JSON object; the text line is unchanged.');

  // MCP server hardening: malformed requests get JSON-RPC errors and the process keeps answering.
  const hostile = [
    'null',
    JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'codeotter_review_diff' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'codeotter_review_diff', arguments: { title: 'no diff' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' }),
  ];
  const mcp = spawn(['mcp'], hostile.join('\n') + '\n');
  assert.equal(mcp.status, 0, `MCP server exits cleanly at end of input: ${mcp.stderr}`);
  const hostileResponses = mcp.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(hostileResponses.length, 4, 'every line gets exactly one answer');
  assert.equal(hostileResponses[0].error.code, -32600, 'a null request is an Invalid Request');
  assert.equal(hostileResponses[0].id, null);
  assert.equal(hostileResponses[1].id, 7);
  assert.equal(hostileResponses[1].error.code, -32602, 'tools/call without arguments is Invalid params');
  assert.match(hostileResponses[1].error.message, /arguments/);
  assert.equal(hostileResponses[2].id, 8);
  assert.equal(hostileResponses[2].error.code, -32602, 'tools/call without a diff string is Invalid params');
  assert.match(hostileResponses[2].error.message, /diff/);
  assert.equal(hostileResponses[3].id, 9);
  assert.deepEqual(hostileResponses[3].result.tools.map((tool: { name: string }) => tool.name), EXPECTED_LOCAL_TOOLS, 'the server still answers after bad requests');
  ctx.diagnostic('MCP server survives a null line and tools/call without arguments, answering with JSON-RPC errors.');

  // MCP clients pass env straight through from a manifest. Claude Code hands an unset `${NAME}` (no default) to the
  // server as that literal text. Empty and placeholder values mean "not configured": local mode, nothing sent upstream.
  const listTools = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n';
  const notConfigured: Record<string, NodeJS.ProcessEnv> = {
    'empty values': { CODEOTTER_URL: '', CODEOTTER_ORG: '', CODEOTTER_TOKEN: '' },
    'unexpanded placeholders': { CODEOTTER_URL: '${CODEOTTER_URL}', CODEOTTER_ORG: '${CODEOTTER_ORG}', CODEOTTER_TOKEN: '${CODEOTTER_TOKEN}' },
  };
  for (const [label, vars] of Object.entries(notConfigured)) {
    const local = spawnSync(process.execPath, [cli, 'mcp'], { cwd: temp, env: { ...env, ...vars }, encoding: 'utf8', input: listTools, timeout: 10000 });
    assert.equal(local.status, 0, `MCP server starts with ${label}: ${local.stderr}`);
    assert.deepEqual(JSON.parse(local.stdout.trim()).result.tools.map((tool: { name: string }) => tool.name), EXPECTED_LOCAL_TOOLS, `${label} select the local tools`);
  }

  // With a real server URL, a placeholder org and token are dropped and real ones are still sent. The child runs
  // asynchronously because spawnSync would block this process while it is the one answering.
  const requests: { url: string; authorization: string | undefined }[] = [];
  const remote = createServer((req, res) => {
    requests.push({ url: req.url ?? '', authorization: req.headers.authorization });
    req.resume();
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }));
  });
  await new Promise<void>((listening) => remote.listen(0, '127.0.0.1', listening));
  try {
    const url = `http://127.0.0.1:${(remote.address() as AddressInfo).port}`;
    const viaRemote = (vars: NodeJS.ProcessEnv) => new Promise<string>((done, fail) => {
      const child = spawnProcess(process.execPath, [cli, 'mcp'], { cwd: temp, env: { ...env, ...vars }, timeout: 10000 });
      let stdout = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
      child.once('error', fail);
      child.once('close', (status) => (status === 0 ? done(stdout) : fail(new Error(`MCP proxy exited with ${status}`))));
      child.stdin.end(listTools);
    });
    const dropped = await viaRemote({ CODEOTTER_URL: url, CODEOTTER_ORG: '${CODEOTTER_ORG}', CODEOTTER_TOKEN: '${CODEOTTER_TOKEN}' });
    assert.deepEqual(JSON.parse(dropped).result.tools, [], 'a real URL still proxies to the server');
    assert.deepEqual(requests.at(-1), { url: '/mcp', authorization: undefined }, 'placeholder org and token are not sent');
    await viaRemote({ CODEOTTER_URL: url, CODEOTTER_ORG: 'acme', CODEOTTER_TOKEN: 'secret' });
    assert.deepEqual(requests.at(-1), { url: '/mcp?org=acme', authorization: 'Bearer secret' }, 'real org and token are sent');
  } finally {
    remote.close();
  }
  ctx.diagnostic('MCP server treats empty and unexpanded ${NAME} CODEOTTER_URL/ORG/TOKEN as unset and still honours real values.');
} finally {
  assert.equal(dirname(temp), resolve(tmpdir()));
  rmSync(temp, { recursive: true, force: true });
}
assert.match(run(['connect']), /Not connected/, 'connect without a URL or saved connection says so');
assert.match(run(['disconnect']), /Not connected/);
writeFileSync(process.env.CODEOTTER_CONNECTION_FILE, JSON.stringify({ url: 'http://127.0.0.1:9', token: 'cot_x', org: '' }));
assert.match(run(['disconnect']), /Disconnected/, 'disconnect removes the saved connection');
rmSync(connTemp, { recursive: true, force: true });
ctx.diagnostic('connect / disconnect read and clear the connection file.');
ctx.diagnostic('CLI smoke tests passed: help, version, headless MCP and installation environment isolation.');
});

test('CLI review names the source of each diff in its progress line and title', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'codeotter-diff-label-'));
  const cliPath = fileURLToPath(new URL('../tui/codeotter.ts', import.meta.url));
  // A stub model server records each request (the review title is in the prompt) and refuses the call.
  const requests: string[] = [];
  const stub = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requests.push(body);
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"stub"}');
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const { port } = stub.address() as AddressInfo;
  const env: NodeJS.ProcessEnv = { ...process.env, CODEOTTER_HOME: join(temp, 'home'), CODEOTTER_UPDATE_CHECK: '0' };
  const runCli = (args: string[], cwd: string, input = '') => new Promise<{ stdout: string; status: number | null }>((resolve, reject) => {
    const child = spawnProcess(process.execPath, [cliPath, ...args], { cwd, env });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.resume();
    child.on('error', reject);
    child.on('close', (status) => resolve({ stdout, status }));
    child.stdin.end(input);
  });
  try {
    const repo = join(temp, 'repo');
    mkdirSync(repo);
    const git = (args: string[]) => execFileSync('git', ['-c', 'user.name=codeotter-test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'ignore' });
    git(['init', '-q']);
    // Commit 1, commit 2 (the --base range is HEAD~1...HEAD), then a staged change on top for --staged.
    writeFileSync(join(repo, 'a.ts'), 'const a = 1;\n');
    git(['add', 'a.ts']);
    git(['commit', '-q', '-m', 'init']);
    writeFileSync(join(repo, 'a.ts'), 'const a = 2;\n');
    git(['add', 'a.ts']);
    git(['commit', '-q', '-m', 'second']);
    writeFileSync(join(repo, 'a.ts'), 'const a = 3;\n');
    git(['add', 'a.ts']);
    const diffText = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n';
    const oneDiff = join(temp, 'one.diff');
    writeFileSync(oneDiff, diffText);
    // --staged and --base run while the change is staged; then unstage it for the plain working-tree run.
    const cases = [
      { name: '--diff', args: ['--diff', oneDiff], cwd: temp, progress: `changes from ${oneDiff}`, title: `Workspace Changes (from ${oneDiff})` },
      { name: '--diff -', args: ['--diff', '-'], cwd: temp, input: diffText, progress: 'changes from standard input', title: 'Workspace Changes (from standard input)' },
      { name: '--staged', args: ['--staged'], cwd: repo, progress: 'staged changes', title: 'Workspace Changes (staged)' },
      { name: '--base', args: ['--base', 'HEAD~1'], cwd: repo, progress: 'changes against HEAD~1', title: 'Workspace Changes (vs HEAD~1)' },
      { name: 'working tree', args: [], cwd: repo, progress: 'working tree changes', title: 'Workspace Changes (unstaged)' },
    ];
    for (const c of cases) {
      if (c.name === 'working tree') git(['reset', '-q']);
      requests.length = 0;
      const result = await runCli(['review', ...c.args, '--provider', 'ollama', '--base-url', `http://127.0.0.1:${port}/v1`], c.cwd, c.input);
      assert.ok(result.stdout.includes(`Analyzing ${c.progress}...`), `${c.name} names its source in the progress line`);
      assert.ok(requests.some((body) => body.includes(c.title)), `${c.name} names its source in the review title`);
    }
  } finally {
    stub.close();
    rmSync(temp, { recursive: true, force: true });
  }
});
