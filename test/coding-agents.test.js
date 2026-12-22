'use strict';
/**
 * Settings > Coding agents (src/renderer/linked-accounts.js): the rows, what a connected agent says, and that opening
 * the window starts no agent. Nothing is linked, run or asked until the person clicks.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { VENDORS } = require('../src/main/linked/profiles');
const { PRESETS } = require('../src/main/linked/acp-agents');

const FILE = path.join(__dirname, '..', 'src', 'renderer', 'linked-accounts.js');
const tick = () => new Promise((r) => setTimeout(r, 20));

/** Runs the script as the window does. api: a stand-in for window.exyle.linked; list: the Settings list element. */
function load({ api = null, list = null } = {}) {
  const listeners = {};
  const document = {
    getElementById: (id) => (id === 'linked-list' ? list : null),
    addEventListener: (type, fn) => (listeners[type] ||= []).push(fn),
    querySelector: () => null,
    activeElement: null,
  };
  const window = { escapeHtml: (s) => String(s), confirm: () => true, ...(api ? { exyle: { linked: api } } : {}) };
  vm.runInContext(fs.readFileSync(FILE, 'utf8'), vm.createContext({ window, document }), { filename: FILE });
  const click = (dataset) => listeners.click.forEach((fn) => fn({ target: { closest: () => ({ dataset }) } }));
  return { window, click };
}

/** A stand-in for window.exyle.linked that records every call; list answers `profiles`. */
function recorder(profiles = []) {
  const calls = [];
  const api = {};
  for (const name of ['list', 'check', 'add', 'rename', 'remove', 'signIn', 'install', 'onChanged']) {
    api[name] = (...args) => {
      calls.push([name, ...args]);
      if (name === 'onChanged') return undefined;
      return Promise.resolve(name === 'list' || name === 'add' || name === 'remove' || name === 'check' ? profiles : null);
    };
  }
  return { api, calls };
}

const A = load().window.exyleCodingAgents;
const claude = { id: 'lp_aaaaaaaaaaaa', vendor: 'claude-code', name: 'My usual sign-in', useDefault: true, label: 'Claude · My usual sign-in', cli: 'Claude Code', status: null };
const work = { id: 'lp_bbbbbbbbbbbb', vendor: 'claude-code', name: 'Work', useDefault: false, label: 'Claude · Work', cli: 'Claude Code', status: null };

test('one row per coding agent, in this order, then Other', () => {
  assert.deepEqual(
    [...A.rows([])].map((r) => r.agent.name), // copied out of the script's realm for deepEqual
    ['Claude Code', 'Codex', 'OpenCode', 'Grok Build', 'Gemini CLI', 'Qwen Code', 'Goose', 'Kiro CLI', 'Antigravity CLI', 'Other agent (ACP)'],
  );
});

test("the rows match main's agents: names, and which can have accounts of their own", () => {
  for (const a of A.AGENTS) {
    const m = a.vendor === 'acp' ? PRESETS[a.agent] : VENDORS[a.vendor];
    assert.ok(m, `${a.key} is known to main`);
    assert.equal(a.name, m.cli, `${a.key}: the name main uses`);
    assert.equal(Boolean(a.own), Boolean(m.homeVar), `${a.key}: own folder only with a documented homeVar`);
  }
  const listed = new Set(A.AGENTS.filter((a) => a.vendor === 'acp').map((a) => a.agent));
  for (const key of Object.keys(PRESETS).filter((k) => k !== 'other')) assert.ok(listed.has(key), `${key} has a row`);
});

test('every connected profile shows under its agent; one of an unknown agent goes under Other', () => {
  const profiles = [
    claude,
    work,
    { id: 'lp_cccccccccccc', vendor: 'codex', name: 'Plus' },
    { id: 'lp_dddddddddddd', vendor: 'acp', agentKey: 'grok', name: 'My usual sign-in' },
    { id: 'lp_eeeeeeeeeeee', vendor: 'acp', agentKey: 'other', name: 'Mine' },
    { id: 'lp_ffffffffffff', vendor: 'acp', agentKey: 'someday', name: 'New one' },
  ];
  const by = Object.fromEntries([...A.rows(profiles)].map((r) => [r.agent.key, [...r.profiles].map((p) => p.id)]));
  assert.deepEqual(by['claude-code'], ['lp_aaaaaaaaaaaa', 'lp_bbbbbbbbbbbb']);
  assert.deepEqual(by.codex, ['lp_cccccccccccc']);
  assert.deepEqual(by['acp:grok'], ['lp_dddddddddddd']);
  assert.deepEqual(by['acp:other'], ['lp_eeeeeeeeeeee', 'lp_ffffffffffff']);
  assert.equal(Object.values(by).flat().length, profiles.length, 'nothing left out');
});

test('a connected agent says "Connected" until it is checked; then what the check found', () => {
  assert.equal(A.statusText(claude), 'Connected');
  assert.equal(A.dotOf(claude), '');
  assert.equal(A.statusText(claude, true), 'Checking…');
  assert.equal(A.dotOf(claude, true), 'busy');
  const signed = { ...claude, status: { installed: true, signedIn: true, how: 'claude.ai', version: '2.1.0' } };
  assert.equal(A.statusText(signed), 'Signed in (claude.ai) · Claude Code 2.1.0');
  assert.equal(A.dotOf(signed), 'ok');
  const missing = { ...claude, cli: 'Codex', vendor: 'codex', status: { installed: false } };
  assert.equal(A.statusText(missing), 'Codex is not installed on this computer');
  assert.equal(A.dotOf(missing), 'warn');
  const out = { ...claude, status: { installed: true, signedIn: false } };
  assert.equal(A.statusText(out), 'Not signed in');
  const acp = { id: 'x', vendor: 'acp', cli: 'Gemini CLI', status: { installed: true, signedIn: null, version: '1.0' } };
  assert.equal(A.statusText(acp), 'Installed · Gemini CLI 1.0');
  assert.equal(A.dotOf(acp), 'ok');
});

test('Sign in is offered unless a check found it signed in or not installed', () => {
  assert.equal(A.canSignIn(claude), true);
  assert.equal(A.canSignIn({ ...claude, status: { installed: true, signedIn: true } }), false);
  assert.equal(A.canSignIn({ ...claude, status: { installed: false } }), false);
  assert.equal(A.canSignIn({ id: 'x', vendor: 'acp', canSignIn: false, status: null }), false, 'Other ACP agent: its own docs say how');
});

test('opening the window lists what is connected and starts no agent', async () => {
  const { api, calls } = recorder([claude]);
  const { window } = load({ api });
  await tick();
  assert.deepEqual(calls.map((c) => c[0]), ['onChanged', 'list'], 'no check, no add, no sign-in at start');
  assert.equal(window.exyleLinked.profiles.length, 1);
});

test("Connect links the agent on this computer's own sign-in; nothing else is added", async () => {
  const { api, calls } = recorder([]);
  const list = { innerHTML: '', contains: () => true };
  const { click } = load({ api, list });
  await tick();
  click({ lkConnect: 'codex' });
  click({ lkConnect: 'acp:grok' });
  await tick();
  assert.deepEqual(calls.filter((c) => c[0] === 'add').map((c) => ({ ...c[1] })), [
    { vendor: 'codex', agent: undefined, useDefault: true },
    { vendor: 'acp', agent: 'grok', useDefault: true },
  ]);
  assert.match(list.innerHTML, /data-lk-connect="claude-code"/, 'the list is drawn with a Connect button per agent');
});

test('Disconnect removes that account; Disconnect all removes every account of that agent', async () => {
  const { api, calls } = recorder([claude, work]);
  const list = { innerHTML: '', contains: () => true };
  const { click } = load({ api, list });
  await tick();
  assert.match(list.innerHTML, /2 accounts connected/);
  click({ lkDisconnect: work.id });
  await tick();
  click({ lkDisconnectAll: 'claude-code' });
  await tick();
  assert.deepEqual(calls.filter((c) => c[0] === 'remove').map((c) => c[1]), [work.id, claude.id, work.id]);
  assert.equal(calls.filter((c) => c[0] === 'check').length, 0, 'nothing was checked without a Check or Connect click');
});
