'use strict';

// Exercise MCP and the PowerShell pipe in memory. No real desktop input, windows or screen capture.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { setImmediate: tick } = require('node:timers/promises');
const { ComputerHost, TOOLS, serve } = require('../src/main/computer-mcp');

function fixture(t) {
  const children = [];
  const host = new ComputerHost('unused', () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      requests: [], killed: false,
      kill() { this.killed = true; },
      reply(result) { this.stdout.write(JSON.stringify({ ok: true, result }) + '\n'); },
    });
    child.stdin.on('data', (chunk) => child.requests.push(JSON.parse(chunk)));
    children.push(child);
    return child;
  });
  const input = new PassThrough();
  const replies = [];
  serve(host, input, { write: (line) => replies.push(JSON.parse(line)) });
  const send = (id, method, params) => input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  t.after(() => host.stop());
  return { host, children, input, replies, send };
}

test('computer MCP discovery and invalid requests never start PowerShell', async (t) => {
  const { send, replies, children } = fixture(t);
  send(1, 'initialize', { protocolVersion: '2025-03-26' });
  send(undefined, 'notifications/initialized');
  send(2, 'tools/list');
  send(3, 'ping');
  send(4, 'tools/call', { name: 'unknown' });
  send(5, 'tools/call', { name: 'click', arguments: { x: 'bad', y: 0 } });
  await tick();
  assert.equal(replies[0].result.serverInfo.name, 'exyle-computer');
  assert.deepEqual(replies[1].result.tools, TOOLS);
  assert.deepEqual(replies[2].result, {});
  assert.match(replies[3].error.message, /Unknown computer tool/);
  assert.match(replies[4].error.message, /coordinate/);
  assert.equal(children.length, 0);
});

test('concurrent calls share one ping and continue in order after cancellation', async (t) => {
  const { send, replies, children } = fixture(t);
  send(1, 'tools/call', { name: 'click', arguments: { x: 5, y: 6 } });
  send(2, 'tools/call', { name: 'list_windows' });
  send(3, 'tools/call', { name: 'list_windows' });
  send(undefined, 'notifications/cancelled', { requestId: 1 });
  assert.equal(children.length, 1);
  const [child] = children;
  assert.deepEqual(child.requests, [{ op: 'ping' }]);
  child.reply({});
  await tick();
  assert.deepEqual(child.requests, [{ op: 'ping' }, { op: 'windows' }]);
  child.reply({ windows: [] });
  await tick();
  assert.equal(child.requests[2].op, 'windows');
  child.reply({ windows: [] });
  await tick();
  assert.deepEqual(replies.map((r) => r.id), [2, 3]);
  assert.ok(replies.every((r) => r.result.content[0].type === 'text'));
});

test('startup failure rejects all waiting calls and the next request can start a clean host', async (t) => {
  const { children, host } = fixture(t);
  const first = [host.call('windows'), host.call('windows')];
  children[0].emit('error', new Error('spawn failed'));
  await Promise.all(first.map((call) => assert.rejects(call, /spawn failed/)));
  assert.equal(children[0].killed, true);
  const next = host.call('windows');
  children[0].emit('exit', 1);
  children[0].reply('stale');
  await tick();
  assert.deepEqual(children[1].requests, [{ op: 'ping' }]);
  children[1].reply({});
  await tick();
  children[1].reply('fresh');
  assert.equal(await next, 'fresh');
});

test('closing MCP during startup stops its child and drops pending actions', async (t) => {
  const { host, send, children, input, replies } = fixture(t);
  send(1, 'tools/call', { name: 'press_key', arguments: { keys: 'a' } });
  input.end();
  await tick();
  assert.equal(children[0].killed, true);
  assert.deepEqual(children[0].requests, [{ op: 'ping' }]);
  assert.deepEqual(replies, []);
  await assert.rejects(host.call('windows'), /stopped/);
  assert.equal(children.length, 1);
});
