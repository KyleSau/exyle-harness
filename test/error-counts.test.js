'use strict';
/** "Send error counts to exyle": off by default; when on, counts only, never what a tool was given or gave back. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ErrorCounts, errorKind } = require('../src/main/error-counts');
const { Settings } = require('../src/main/settings');

const part = (id, tool, status, extra = {}) => ({
  type: 'message.part.updated',
  properties: { part: { id, type: 'tool', tool, callID: 'c' + id, state: { status, input: { filePath: 'C:/Users/kyle/secret-plans.txt', command: 'cat password.txt' }, output: 'TOP SECRET OUTPUT', time: { start: 1000, end: 1600 }, ...extra } } },
});

test('the setting is off by default and saved as true or false only (own temp folder, never the real app data)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-errcounts-'));
  try {
    const s = new Settings({ dir, safeStorage: null });
    assert.equal(s.get('errorCounts'), false);
    s.set({ errorCounts: 'yes' });
    assert.equal(s.get('errorCounts'), false, 'only true turns it on');
    s.set({ errorCounts: true });
    assert.equal(new Settings({ dir, safeStorage: null }).get('errorCounts'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('while off, nothing is counted or sent', async () => {
  const sent = [];
  const c = new ErrorCounts({ enabled: () => false, post: async (b) => sent.push(b), version: '0.1.0', platform: 'win32', every: 0 });
  c.note(part('p1', 'read', 'error', { error: 'ENOENT: no such file' }));
  assert.equal(await c.flush(), false);
  assert.equal(sent.length, 0);
});

test('while on: finished tool calls are counted once, grouped, and the report holds counts only', async () => {
  const sent = [];
  const c = new ErrorCounts({ enabled: () => true, post: async (b) => sent.push(b), version: '0.1.0', platform: 'win32', every: 0 });
  c.note(part('p1', 'read', 'running'));
  c.note(part('p1', 'read', 'error', { error: "ENOENT: no such file or directory, open 'C:/Users/kyle/secret-plans.txt'" }));
  c.note(part('p1', 'read', 'error', { error: 'ENOENT again' })); // the same part again: not counted twice
  c.note(part('p2', 'read', 'error', { error: 'File not found: C:/x' }));
  c.note(part('p3', 'bash', 'completed'));
  c.note(part('p4', 'mcp tool with spaces', 'error', { error: 'Request timed out after 30s' }));
  c.note({ type: 'message.part.updated', properties: { part: { id: 't', type: 'text', text: 'hello' } } });
  assert.equal(await c.flush(), true);
  assert.equal(sent.length, 1);
  const body = sent[0];
  assert.deepEqual(Object.keys(body).sort(), ['app_version', 'events', 'os']);
  assert.equal(body.os, 'win32');
  assert.deepEqual(body.events, [
    { tool: 'read', ok: false, error: 'not_found', ms: 600, count: 2 },
    { tool: 'bash', ok: true, ms: 600, count: 1 },
    { tool: 'other', ok: false, error: 'timeout', ms: 600, count: 1 },
  ]);
  for (const e of body.events) for (const k of Object.keys(e)) assert.ok(['tool', 'ok', 'error', 'ms', 'count'].includes(k), k);
  const text = JSON.stringify(body);
  for (const secret of ['secret-plans', 'password', 'TOP SECRET', 'C:/', 'ENOENT', 'spaces']) assert.ok(!text.includes(secret), secret);
  assert.equal(await c.flush(), false, 'sent counts are forgotten');
});

test('a report that cannot be sent is dropped, not kept', async () => {
  const c = new ErrorCounts({ enabled: () => true, post: async () => { throw new Error('offline'); }, version: '0.1.0', platform: 'linux', every: 0 });
  c.note(part('p1', 'read', 'completed'));
  await assert.rejects(c.flush());
  assert.equal(c.counts.size, 0);
});

test('error kinds come from the message; the message itself stays here', () => {
  assert.equal(errorKind('ETIMEDOUT'), 'timeout');
  assert.equal(errorKind('The user rejected permission to use this tool'), 'refused');
  assert.equal(errorKind('EACCES: permission denied'), 'permission');
  assert.equal(errorKind('Command exited with code 1'), 'exit_code');
  assert.equal(errorKind('Aborted'), 'cancelled');
  assert.equal(errorKind('something odd'), 'error');
});
