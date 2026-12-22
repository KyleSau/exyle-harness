'use strict';
const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const { browserServer } = require('../src/main/engine-config');
const snapshot = require('../src/main/browser-discovery.json');
const { discover } = require('./browser-discovery');
const { McpClient } = require('./mcp-client');

function clientFor(t, options = {}, env = {}) {
  const client = new McpClient(browserServer({ dataDir: __dirname, workspace: __dirname, ...options }), env);
  t.after(() => client.stop());
  return client;
}

test('cached browser discovery matches the pinned CLI, including all schemas and annotations', async () => {
  for (const options of [{ browser: 'msedge' }, { browser: 'chrome', showBrowser: true }]) {
    assert.deepEqual(await discover(options), snapshot, 'refresh with node test/browser-discovery.js');
  }
});

test('initialize, ping and tools/list work without loading the CLI, and a failed first call returns an error', async (t) => {
  const client = clientFor(t, { cliPath: path.join(__dirname, 'no-browser-cli.js') });
  assert.deepEqual(await client.start(), { ...snapshot.initialize, protocolVersion: '2025-03-26' });
  assert.deepEqual(await client.request('ping'), {});
  assert.deepEqual(await client.request('tools/list'), snapshot.list);
  await assert.rejects(client.call('browser_tabs', { action: 'list' }), /no-browser-cli|stopped during initialization/);
  assert.deepEqual(await client.request('ping'), {});
});

test('the original Playwright CLI handles the first call and queued requests, then exits on EOF', async (t) => {
  const client = clientFor(t);
  await client.start();
  // Omit the required name. The real SDK rejects the request before browser creation.
  const [, list, ping] = await Promise.all([
    assert.rejects(client.request('tools/call'), /name/),
    client.request('tools/list'),
    client.request('ping'),
  ]);
  assert.deepEqual(list, snapshot.list);
  assert.deepEqual(ping, {});
  const exited = once(client.child, 'exit', { signal: AbortSignal.timeout(10000) });
  client.child.stdin.end();
  assert.deepEqual(await exited, [0, null], client.error);
});

test('concurrent calls retain their IDs and the live server owns subsequent tool lists', async (t) => {
  const client = clientFor(t, { cliPath: require.resolve('./fixtures/fake-mcp-picture') });
  await client.start();
  const [picture, env, list] = await Promise.all([client.call('shot'), client.call('env'), client.request('tools/list')]);
  assert.equal(picture.content[1].type, 'image');
  assert.equal(env.content[0].type, 'text');
  assert.deepEqual(list.tools.map((tool) => tool.name), ['shot', 'env']);
});

test('a custom Playwright configuration still discovers tools directly from the CLI', async (t) => {
  const client = clientFor(t, {}, { PLAYWRIGHT_MCP_CAPS: 'pdf' });
  await client.start();
  const list = await client.request('tools/list');
  assert.ok(list.tools.some((tool) => tool.name === 'browser_pdf_save'));
});
