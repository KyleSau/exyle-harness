#!/usr/bin/env node
'use strict';
// A stand-in for OpenAI's `codex` for the tests: no network, no account. `codex app-server` speaks JSON-RPC lines on
// stdin/stdout like the real one (initialize, thread/start|resume, turn/start, turn/steer, turn/interrupt, approval
// requests). BASH asks to run a command, SLOW streams until interrupted, anything else answers "Hello from fake Codex
// <profile folder name>". Every start and every turn's policy is logged to FAKE_CLI_LOG.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const args = process.argv.slice(2);
const home = process.env.CODEX_HOME || '';
const who = home ? path.basename(home) : 'default-home';
const log = (o) => process.env.FAKE_CLI_LOG && fs.appendFileSync(process.env.FAKE_CLI_LOG, `${JSON.stringify({ cli: 'codex', home, t: Date.now(), ...o })}\n`);
log({ args, cwd: process.cwd() });

if (args[0] === '--version') {
  console.log('codex-cli 0.200.0');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  const ok = Boolean(home) && fs.existsSync(path.join(home, 'fake-login.json'));
  console.log(ok ? 'Logged in using ChatGPT' : 'Not logged in');
  process.exit(ok ? 0 : 1);
}
if (args[0] !== 'app-server') process.exit(2);

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const note = (method, params) => out({ method, params });
let seq = 1000;
let turnN = 0;
const waiting = new Map();
let threadId = '';
let turn = null; // { id, stop }

function request(method, params) {
  const id = ++seq;
  out({ method, id, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}

function say(turnId, itemId, text) {
  note('item/started', { threadId, turnId, item: { type: 'agentMessage', id: itemId, text: '' } });
  for (const piece of text.match(/.{1,6}/g) || []) note('item/agentMessage/delta', { threadId, turnId, itemId, delta: piece });
  note('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: itemId, text } });
}

async function runTurn(id, text, params) {
  log({ turn: id, approvalPolicy: params.approvalPolicy, sandboxPolicy: params.sandboxPolicy, cwd: params.cwd });
  note('turn/started', { threadId, turn: { id, status: 'inProgress', items: [] } });
  let status = 'completed';
  if (/SLOW/.test(text)) {
    const interrupted = await new Promise((resolve) => {
      let i = 0;
      note('item/started', { threadId, turnId: id, item: { type: 'agentMessage', id: `${id}_m`, text: '' } });
      const timer = setInterval(() => {
        note('item/agentMessage/delta', { threadId, turnId: id, itemId: `${id}_m`, delta: `tick${i++} ` });
        if (i > 200) {
          clearInterval(timer);
          resolve(false);
        }
      }, 50);
      turn.stop = () => {
        clearInterval(timer);
        resolve(true);
      };
    });
    if (interrupted) status = 'interrupted';
  } else if (/BASH/.test(text)) {
    const item = { type: 'commandExecution', id: `${id}_c`, command: 'echo hi', cwd: params.cwd || '', status: 'inProgress', commandActions: [] };
    note('item/started', { threadId, turnId: id, item });
    const r = await request('item/commandExecution/requestApproval', { threadId, turnId: id, itemId: item.id, command: 'echo hi', cwd: item.cwd, reason: 'Say hi', startedAtMs: Date.now() });
    const ok = r.decision === 'accept' || r.decision === 'acceptForSession';
    note('item/completed', { threadId, turnId: id, item: { ...item, status: ok ? 'completed' : 'declined', aggregatedOutput: ok ? 'hi\n' : '', exitCode: ok ? 0 : null } });
    say(id, `${id}_m`, ok ? 'Ran it.' : 'Not allowed.');
  } else {
    say(id, `${id}_m`, `Hello from fake Codex ${who}: ${text.slice(0, 40)}`);
  }
  turn = null;
  note('turn/completed', { threadId, turn: { id, status, items: [], error: null } });
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.id !== undefined && m.method === undefined) {
    const done = waiting.get(m.id);
    if (done) {
      waiting.delete(m.id);
      done(m.result || {});
    }
    return;
  }
  const p = m.params || {};
  const reply = (result) => out({ id: m.id, result });
  switch (m.method) {
    case 'initialize':
      return reply({ userAgent: `fake-codex/${p.clientInfo && p.clientInfo.name}` });
    case 'initialized':
      return undefined;
    case 'thread/start':
      threadId = `thr_${process.pid}`;
      log({ threadStart: p });
      return reply({ thread: { id: threadId }, model: 'gpt-fake', cwd: p.cwd });
    case 'thread/resume':
      threadId = p.threadId;
      log({ threadResume: p.threadId });
      return reply({ thread: { id: threadId }, model: 'gpt-fake', cwd: p.cwd });
    case 'turn/start': {
      const id = `turn_${++turnN}`;
      turn = { id, stop: null };
      const text = (p.input || []).map((x) => x.text || '').join('');
      reply({ turn: { id, status: 'inProgress', items: [] } });
      return void runTurn(id, text, p);
    }
    case 'turn/steer': {
      if (!turn || turn.id !== p.expectedTurnId) return out({ id: m.id, error: { code: -32600, message: 'no such turn' } });
      const text = (p.input || []).map((x) => x.text || '').join('');
      reply({ turnId: turn.id });
      return note('item/agentMessage/delta', { threadId, turnId: turn.id, itemId: `${turn.id}_m`, delta: `(steered: ${text}) ` });
    }
    case 'turn/interrupt':
      if (turn && turn.stop) turn.stop();
      return reply({});
    default:
      return out({ id: m.id, error: { code: -32601, message: `fake-codex: ${m.method}` } });
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 50));
