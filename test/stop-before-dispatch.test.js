'use strict';
// Keep Git pending until after Stop returns, then let it finish. No engine or linked CLI is launched.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { setImmediate: tick } = require('node:timers/promises');
const { Checkpoints } = require('../src/main/checkpoints');
const { LinkedTasks } = require('../src/main/linked/tasks');

function fixture() {
  const cp = new Checkpoints({ dataDir: __dirname });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const saved = [];
  cp.snapshot = () => held;
  cp.ledger = () => ({ points: [], redo: 'before' });
  cp.saveLedger = (_, sid) => saved.push(sid);
  return { cp, release, saved };
}

// Load the real IPC routing functions without entering Electron's app.whenReady callback.
function mainRoute(cp, sent) {
  const entry = path.resolve(__dirname, '../src/main/index.js');
  const load = createRequire(entry);
  const electron = {
    app: { on() {}, whenReady: () => new Promise(() => {}), getPath: () => __dirname },
    protocol: { registerSchemesAsPrivileged() {} },
  };
  const context = vm.createContext({
    require: name => name === 'electron' ? electron : load(name),
    process: { env: { EXYLE_SELFTEST: '1' }, platform: process.platform, argv: [] },
    cp, sent, workspace: __dirname,
  });
  return vm.runInContext(fs.readFileSync(entry, 'utf8') + `
    checkpoints = cp;
    settings = { get: key => key === 'workspace' ? workspace : undefined };
    engine = { request: async (_, route) => { sent.push(route); return true; } };
    engineCall;
  `, context);
}

test('Stop cancels every pending project prompt and command, preserving other sessions and future sends', { timeout: 5000 }, async () => {
  const { cp, release, saved } = fixture();
  const sent = [];
  const call = mainRoute(cp, sent);
  const post = (sid, action) => call('POST', '/session/' + sid + '/' + action, {}, 'project');
  const first = post('ses_one', 'prompt_async');
  const command = post('ses_one', 'command');
  const other = post('ses_two', 'prompt_async');
  await post('ses_one', 'abort');
  assert.equal((await first).cancelled, true);
  assert.equal((await command).cancelled, true);
  assert.deepEqual(sent, ['/session/ses_one/abort']);
  release('snapshot');
  await other;
  await tick();
  assert.deepEqual(saved, ['ses_two']);
  await post('ses_one', 'prompt_async');
  assert.deepEqual(sent, ['/session/ses_one/abort', '/session/ses_two/prompt_async', '/session/ses_one/prompt_async']);
  assert.equal(cp.preparing.size, 0);
});

test('linked Stop during checkpoint creation never starts a CLI, appends a message or discards Redo', { timeout: 5000 }, async () => {
  const { cp, release, saved } = fixture();
  const sid = 'ses_lkcheckpoint';
  const task = { info: { id: sid, directory: __dirname, revert: { messageID: 'msg_first' } }, messages: [], busy: false };
  let started = false;
  const tasks = Object.assign(Object.create(LinkedTasks.prototype), {
    checkpoints: cp, tasks: new Map([[sid, task]]), pending: new Map(),
    chatsDir: () => path.join(__dirname, 'chats'), runFor: () => { started = true; },
  });
  const pending = tasks.prompt(sid, { agent: 'loop', parts: [{ type: 'text', text: 'next round' }] });
  assert.equal(await tasks.abort(sid), true);
  assert.equal((await pending).cancelled, true);
  release('snapshot');
  await tick();
  assert.deepEqual(saved, []);
  assert.equal(task.info.revert.messageID, 'msg_first');
  assert.equal(task.messages.length, 0);
  assert.equal(started, false);
});
