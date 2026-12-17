import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'codeotter-typesafe-models-test-'));
const prevHome = process.env.CODEOTTER_HOME;
process.env.CODEOTTER_HOME = home;

const { listModels } = await import('../core/providers.ts');

test('TypeSafe model list: names, ids and strings become string model ids (#164)', async (ctx) => {
  const realFetch = globalThis.fetch;
  let reply: unknown = {};
  globalThis.fetch = (async () => new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
  const list = (apiKey: string) => listModels('s1-typesafe', { provider: 'jev', baseUrl: 'https://api.typesafe.test', apiKey });
  try {
    ctx.diagnostic('the current shape: objects keyed by name, no id');
    reply = { models: [{ name: 'jev-latest', description: 'Latest', release_date: '2026-10-22T02:00:00+00:00' }, { name: 'jev-preview' }] };
    const named = await list('key-named-0001');
    assert.deepEqual(named.map((m) => [m.value, m.label]), [['jev-latest', 'jev-latest'], ['jev-preview', 'jev-preview']]);
    for (const m of named) assert.equal(typeof m.label, 'string', 'the web UI calls label.split()');

    ctx.diagnostic('older shapes still work: plain strings and { id } objects');
    reply = { models: ['jev-1.13.0', { id: 'jev-latest' }] };
    assert.deepEqual((await list('key-older-0002')).map((m) => m.value), ['jev-1.13.0', 'jev-latest']);

    ctx.diagnostic('entries without an id or a name are skipped instead of passed through');
    reply = { models: [{ description: 'no id' }, null, 42, { id: 7 }, { name: '' }, { name: 'jev-latest' }] };
    assert.deepEqual((await list('key-mixed-0003')).map((m) => m.value), ['jev-latest']);

    ctx.diagnostic('a reply without a models array lists nothing');
    reply = { models: { name: 'jev-latest' } };
    assert.deepEqual(await list('key-object-0004'), []);
  } finally {
    globalThis.fetch = realFetch;
    if (prevHome === undefined) delete process.env.CODEOTTER_HOME;
    else process.env.CODEOTTER_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  }
});
