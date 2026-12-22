#!/usr/bin/env node
'use strict';
// A stand-in for a coding agent that speaks the Agent Client Protocol (agentclientprotocol.com, version 1) for the
// tests: no network, no account. Started with `--acp` or `acp` it is the agent side over stdio (initialize,
// session/new, session/load, session/prompt, session/cancel; it sends session/update, session/request_permission,
// fs/read_text_file, fs/write_text_file). What it does depends on the message:
//   EDIT <file> <text>   asks permission (a tool call of kind edit), then writes the file through the client
//   WRITE <file> <text>  writes through the client without asking
//   READ <path>          reads through the client and says what it got
//   RUN <command>        asks permission to run a command (kind execute); runs nothing
//   SLOW                 streams until cancelled
//   MEMORY               says how many messages this session has seen
//   anything else        "Hello from fake ACP <profile folder> (<folder>): <message>", with a thought and a plan
// FAKE_ACP_NOLOAD=1: no loadSession. A profile folder (GEMINI_CLI_HOME) without fake-login.json and
// FAKE_ACP_AUTH=1: session/new answers auth_required. Starts and requests are logged to FAKE_CLI_LOG.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const args = process.argv.slice(2);
const home = process.env.GEMINI_CLI_HOME || process.env.KIRO_HOME || process.env.GOOSE_PATH_ROOT || '';
const who = home ? path.basename(home) : 'default-home';
const log = (o) => process.env.FAKE_CLI_LOG && fs.appendFileSync(process.env.FAKE_CLI_LOG, `${JSON.stringify({ cli: 'acp', home, t: Date.now(), ...o })}\n`);
log({ args, cwd: process.cwd() });

if (args[0] === '--version' || args[0] === '-V') {
  console.log('fake-acp 1.2.3');
  process.exit(0);
}
if (!args.includes('--acp') && !args.includes('acp')) process.exit(2);

const stateDir = path.join(home || path.join(os.tmpdir(), 'fake-acp-default'), 'fake-acp-sessions');
fs.mkdirSync(stateDir, { recursive: true });
const load = (sid) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(stateDir, `${sid}.json`), 'utf8'));
  } catch {
    return null;
  }
};
const store = (s) => fs.writeFileSync(path.join(stateDir, `${s.id}.json`), JSON.stringify(s));

const out = (o) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...o })}\n`);
const update = (sessionId, u) => out({ method: 'session/update', params: { sessionId, update: u } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
const waiting = new Map();
const request = (method, params) => {
  const id = `agent-${++seq}`;
  out({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
};
let session = null; // { id, cwd, history: [{user, agent}] }
let turn = null; // { cancelled }

async function prompt(id, p) {
  const text = (p.prompt || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  log({ method: 'session/prompt', text });
  const sid = session.id;
  turn = { cancelled: false };
  const say = async (t) => {
    for (const piece of t.match(/.{1,6}/gs) || []) {
      update(sid, { sessionUpdate: 'agent_message_chunk', messageId: `m${session.history.length}`, content: { type: 'text', text: piece } });
      await sleep(5);
    }
  };
  let reply = '';
  const m = /^(EDIT|WRITE|READ|RUN)\s+(\S+)\s*([\s\S]*)$/.exec(text.trim());
  if (m && (m[1] === 'EDIT' || m[1] === 'RUN')) {
    const edit = m[1] === 'EDIT';
    const file = path.resolve(session.cwd, m[2]);
    const tc = { toolCallId: `tc${Date.now()}`, title: edit ? `Edit ${m[2]}` : `Run ${m[2]}`, kind: edit ? 'edit' : 'execute', status: 'pending', ...(edit ? { locations: [{ path: file }] } : { rawInput: { command: `${m[2]} ${m[3]}`.trim() } }) };
    update(sid, { sessionUpdate: 'tool_call', ...tc });
    const r = await request('session/request_permission', {
      sessionId: sid,
      toolCall: { toolCallId: tc.toolCallId, title: tc.title, kind: tc.kind, status: 'pending' },
      options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'yes-always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    });
    log({ method: 'permission-answer', outcome: r.result && r.result.outcome });
    const o = (r.result && r.result.outcome) || {};
    if (o.outcome === 'cancelled') {
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: tc.toolCallId, status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'Cancelled.' } }] });
    } else if (o.optionId === 'no') {
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: tc.toolCallId, status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'Declined.' } }] });
      reply = `Not allowed to ${edit ? 'edit' : 'run'} ${m[2]}.`;
    } else if (edit) {
      const w = await request('fs/write_text_file', { sessionId: sid, path: file, content: m[3] });
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: tc.toolCallId, status: w.error ? 'failed' : 'completed', content: [{ type: 'diff', path: file, oldText: null, newText: m[3] }] });
      reply = w.error ? `Could not write ${m[2]}: ${w.error.message}` : `Wrote ${m[2]} (${o.optionId}).`;
    } else {
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: tc.toolCallId, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'pretend output' } }] });
      reply = `Ran ${m[2]} (${o.optionId}).`;
    }
  } else if (m && m[1] === 'WRITE') {
    const w = await request('fs/write_text_file', { sessionId: sid, path: path.resolve(session.cwd, m[2]), content: m[3] });
    reply = w.error ? `Could not write ${m[2]}: ${w.error.message}` : `Wrote ${m[2]} without asking.`;
  } else if (m && m[1] === 'READ') {
    const r = await request('fs/read_text_file', { sessionId: sid, path: path.isAbsolute(m[2]) ? m[2] : path.resolve(session.cwd, m[2]), line: 1, limit: 5 });
    reply = r.error ? `Could not read ${m[2]}: ${r.error.message}` : `Read ${m[2]}: ${r.result.content}`;
  } else if (text.trim() === 'SLOW') {
    for (let i = 0; i < 400 && !turn.cancelled; i++) {
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `tick ${i} ` } });
      await sleep(25);
    }
  } else if (text.trim() === 'MEMORY') {
    reply = `This session has seen ${session.history.length} earlier messages.`;
  } else {
    update(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking about it.' } });
    update(sid, { sessionUpdate: 'plan', entries: [{ content: 'Read the message', priority: 'high', status: 'completed' }, { content: 'Answer it', priority: 'medium', status: 'in_progress' }] });
    reply = `Hello from fake ACP ${who} (${path.basename(session.cwd)}): ${text}`;
  }
  if (reply && !turn.cancelled) await say(reply);
  session.history.push({ user: text, agent: reply });
  store(session);
  const stopReason = turn.cancelled ? 'cancelled' : 'end_turn';
  turn = null;
  out({ id, result: { stopReason } });
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.method === undefined && waiting.has(m.id)) {
    const done = waiting.get(m.id);
    waiting.delete(m.id);
    return done(m);
  }
  const p = m.params || {};
  if (m.method !== 'session/update') log({ method: m.method, params: m.method === 'session/prompt' ? undefined : p });
  switch (m.method) {
    case 'initialize':
      return out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: process.env.FAKE_ACP_NOLOAD !== '1', promptCapabilities: { image: false, audio: false, embeddedContext: false } }, agentInfo: { name: 'fake-acp', version: '1.2.3' }, authMethods: [] } });
    case 'session/new':
      if (process.env.FAKE_ACP_AUTH === '1' && !(home && fs.existsSync(path.join(home, 'fake-login.json')))) return out({ id: m.id, error: { code: -32000, message: 'Authentication required' } });
      session = { id: `fake-acp-${Date.now().toString(36)}`, cwd: p.cwd, history: [] };
      store(session);
      return out({ id: m.id, result: { sessionId: session.id } });
    case 'session/load': {
      const s = process.env.FAKE_ACP_NOLOAD === '1' ? null : load(p.sessionId);
      if (!s) return out({ id: m.id, error: { code: -32002, message: 'Session not found' } });
      session = s;
      for (const h of s.history) {
        update(s.id, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: h.user } });
        update(s.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `REPLAYED ${h.agent}` } });
      }
      return out({ id: m.id, result: {} });
    }
    case 'session/prompt':
      if (!session || p.sessionId !== session.id) return out({ id: m.id, error: { code: -32602, message: 'Unknown session' } });
      return prompt(m.id, p);
    case 'session/cancel':
      if (turn) turn.cancelled = true; // an open permission question is the client's to answer "cancelled"
      return;
    default:
      if (m.id !== undefined) out({ id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
  }
});
