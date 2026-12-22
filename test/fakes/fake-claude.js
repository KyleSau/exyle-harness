#!/usr/bin/env node
'use strict';
// A stand-in for Claude Code's `claude` for the tests: no network, no account. It speaks the same stream-json on
// stdin/stdout as `claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio`.
// What it does depends on the message: BASH asks to run a command, SLOW streams until it is interrupted, anything
// else answers "Hello from fake Claude <profile folder name>". Every start is logged to FAKE_CLI_LOG.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const args = process.argv.slice(2);
const home = process.env.CLAUDE_CONFIG_DIR || '';
const who = home ? path.basename(home) : 'default-home';
if (process.env.FAKE_CLI_LOG) fs.appendFileSync(process.env.FAKE_CLI_LOG, `${JSON.stringify({ cli: 'claude', args, home, cwd: process.cwd(), t: Date.now() })}\n`);

if (args[0] === '--version') {
  console.log('2.9.9 (Claude Code)');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  const loggedIn = Boolean(home) && fs.existsSync(path.join(home, 'fake-login.json'));
  console.log(JSON.stringify({ loggedIn, authMethod: loggedIn ? 'claude.ai' : 'none' }));
  process.exit(loggedIn ? 0 : 1);
}
if (args[0] !== '-p') {
  console.error('fake-claude: only -p, --version and auth status');
  process.exit(2);
}

const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : '';
const mode = args.includes('--permission-mode') ? args[args.indexOf('--permission-mode') + 1] : 'default';
const sessionId = resume || `fake-claude-${process.pid}-${Date.now().toString(36)}`;
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const waiting = new Map(); // request id -> resolve
let seq = 0;
let started = false;
let stop = null; // set while SLOW streams
const queue = [];
let busy = false;

function ask(name, input) {
  const id = `req_${++seq}`;
  out({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: name, input, tool_use_id: `toolu_${seq}` } });
  return new Promise((resolve) => waiting.set(id, resolve));
}

function streamText(msgId, text) {
  out({ type: 'stream_event', event: { type: 'message_start', message: { id: msgId } } });
  out({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
  for (const piece of text.match(/.{1,6}/g) || []) out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } } });
  out({ type: 'assistant', message: { id: msgId, role: 'assistant', content: [{ type: 'text', text }] } });
}

async function turn(text) {
  if (!started) {
    started = true;
    out({ type: 'system', subtype: 'init', session_id: sessionId, model: 'fake-claude-model', permissionMode: mode, cwd: process.cwd() });
  }
  const n = ++seq;
  if (/SLOW/.test(text)) {
    out({ type: 'stream_event', event: { type: 'message_start', message: { id: `msg_${n}` } } });
    const interrupted = await new Promise((resolve) => {
      let i = 0;
      const timer = setInterval(() => {
        out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `tick${i++} ` } } });
        if (i > 200) {
          clearInterval(timer);
          resolve(false);
        }
      }, 50);
      stop = () => {
        clearInterval(timer);
        resolve(true);
      };
    });
    stop = null;
    return out({ type: 'result', subtype: interrupted ? 'error_during_execution' : 'success', is_error: interrupted, result: interrupted ? '' : 'done', session_id: sessionId });
  }
  if (/BASH/.test(text)) {
    const input = { command: 'echo hi', description: 'Say hi' };
    out({ type: 'assistant', message: { id: `msg_${n}a`, role: 'assistant', content: [{ type: 'tool_use', id: `toolu_b${n}`, name: 'Bash', input }] } });
    const answer = await ask('Bash', input);
    const ok = answer.behavior === 'allow';
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_b${n}`, content: ok ? 'hi' : `denied: ${answer.message}`, is_error: !ok }] } });
    streamText(`msg_${n}b`, ok ? 'Ran it.' : 'Not allowed.');
    return out({ type: 'result', subtype: 'success', is_error: false, result: ok ? 'Ran it.' : 'Not allowed.', session_id: sessionId, total_cost_usd: 0.001 });
  }
  if (/PLAN/.test(text)) {
    const answer = await ask('ExitPlanMode', { plan: '1. Read the code\n2. Fix the bug' });
    streamText(`msg_${n}`, answer.behavior === 'allow' ? 'Leaving plan mode.' : 'Waiting for you.');
    return out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: sessionId });
  }
  if (/FAIL/.test(text)) return out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Fake failure for the test', session_id: sessionId });
  streamText(`msg_${n}`, `Hello from fake Claude ${who} (mode ${mode}${resume ? `, resumed ${resume}` : ''}): ${text.slice(0, 40)}`);
  out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: sessionId, total_cost_usd: 0.001 });
}

async function pump() {
  if (busy) return;
  busy = true;
  while (queue.length) await turn(queue.shift());
  busy = false;
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.type === 'control_request') {
    const sub = m.request && m.request.subtype;
    if (sub === 'interrupt' && stop) stop();
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: sub === 'initialize' ? { commands: [] } : {} } });
  } else if (m.type === 'control_response') {
    const r = m.response || {};
    const done = waiting.get(r.request_id);
    if (done) {
      waiting.delete(r.request_id);
      done(r.response || {});
    }
  } else if (m.type === 'user') {
    const c = m.message && m.message.content;
    queue.push(Array.isArray(c) ? c.map((b) => b.text || '').join('') : String(c || ''));
    pump();
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 50));
