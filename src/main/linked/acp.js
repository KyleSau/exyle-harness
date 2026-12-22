'use strict';
/**
 * One task on a coding agent that speaks the Agent Client Protocol (ACP, agentclientprotocol.com, protocol version 1,
 * read 16 Dec 2026): the person's own installed agent (acp-agents.js), started in its ACP mode in the task's folder,
 * speaking JSON-RPC 2.0 with one JSON object per line on stdin and stdout.
 *
 *   initialize {protocolVersion: 1, clientCapabilities: {fs: {readTextFile, writeTextFile}, terminal: false}}
 *   session/new {cwd, mcpServers: []}  |  session/load {sessionId, cwd, mcpServers: []} when it offers loadSession
 *   session/prompt {sessionId, prompt: [{type: 'text', text}]} -> {stopReason}     a message
 *   session/cancel {sessionId} (a notification)                                   Stop
 *   from the agent: session/update (agent_message_chunk, agent_thought_chunk, tool_call, tool_call_update, plan),
 *   session/request_permission {toolCall, options} -> {outcome: selected optionId | cancelled},
 *   fs/read_text_file, fs/write_text_file (kept inside the task's folder; writes follow the approval mode)
 *
 * Terminals (terminal/*) are not offered: the agent runs commands itself, after asking. exyle registers no MCP
 * servers with it and never calls its `authenticate`: the person signs in with the agent's own login in a terminal.
 *
 * T3 Code (github.com/pingdotgg/t3code, MIT) has a generic ACP adapter too; the ideas taken from it are to drop the
 * history an agent replays on session/load (exyle has its own copy) and to keep one adapter for every ACP agent, with
 * no agent-specific branches. This file is exyle's own.
 */
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const readline = require('node:readline');
const cli = require('./cli');

const PROTOCOL = 1;
const READ_CAP = 5 * 1024 * 1024;

/** ACP's tool kinds as the window names tools (app.js toolLabel). */
const KINDS = { read: 'read', edit: 'edit', delete: 'edit', move: 'edit', search: 'grep', execute: 'bash', fetch: 'webfetch', think: 'task', switch_mode: 'switch_mode' };
const askKind = (tool) => (tool === 'bash' ? 'bash' : tool === 'edit' || tool === 'write' ? 'edit' : tool);
const STATUS = { pending: 'running', in_progress: 'running', completed: 'completed', failed: 'error' };

function textOf(block) {
  if (!block) return '';
  if (block.type === 'text') return String(block.text || '');
  if (block.type === 'resource_link') return `[${block.title || block.name || block.uri}](${block.uri})`;
  if (block.type === 'resource' && block.resource) return String(block.resource.text || block.resource.uri || '');
  if (block.type === 'image' || block.type === 'audio') return `[${block.type}]`;
  return '';
}

/** A tool call (merged from tool_call and its updates) as exyle's tool step. */
function toolOf(tc) {
  const raw = tc.rawInput && typeof tc.rawInput === 'object' ? tc.rawInput : {};
  const content = Array.isArray(tc.content) ? tc.content : [];
  const diff = content.find((c) => c && c.type === 'diff');
  const loc = Array.isArray(tc.locations) && tc.locations[0] ? tc.locations[0].path : '';
  const name = String(tc.name || '').toLowerCase().replace(/[^\w-]+/g, '_').slice(0, 40);
  const tool = KINDS[tc.kind] || name || 'tool';
  const output = content
    .map((c) => (c.type === 'content' ? textOf(c.content) : c.type === 'diff' ? `${c.path}\n--- before\n${String(c.oldText || '').slice(0, 4000)}\n+++ after\n${String(c.newText || '').slice(0, 4000)}` : c.type === 'terminal' ? '(terminal output)' : ''))
    .filter(Boolean)
    .join('\n');
  return {
    tool,
    input: {
      description: tc.title || undefined,
      command: Array.isArray(raw.command) ? raw.command.join(' ') : typeof raw.command === 'string' ? raw.command : undefined,
      filePath: loc || (diff && diff.path) || raw.path || raw.file_path || raw.filePath || undefined,
      pattern: typeof raw.pattern === 'string' ? raw.pattern : undefined,
      url: raw.url || raw.query || undefined,
    },
    output: output || (tc.rawOutput !== undefined && tc.rawOutput !== null ? JSON.stringify(tc.rawOutput).slice(0, 8000) : ''),
  };
}

/**
 * The real path of `p` if it is inside `root` (the task's folder), else an error. Links are followed for the part
 * of the path that exists, so a link inside the folder cannot lead out of it.
 */
function inside(root, p) {
  if (typeof p !== 'string' || !path.isAbsolute(p)) throw new Error('The path must be absolute.');
  const realRoot = fs.realpathSync.native(root);
  let cur = path.resolve(p);
  const rest = [];
  while (!fs.existsSync(cur)) {
    const up = path.dirname(cur);
    if (up === cur) break;
    rest.unshift(path.basename(cur));
    cur = up;
  }
  const real = path.join(fs.realpathSync.native(cur), ...rest);
  const rel = path.relative(realRoot, real);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return real;
  throw new Error(`Exyle only lets the agent use files in this task's folder (${root}).`);
}

class AcpRun extends EventEmitter {
  /**
   * @param {{ bin: string, args?: string[], env: object, cwd: string, resume?: string, mode?: 'read'|'ask'|'auto',
   *   version?: string, name?: string }} o  name: what the agent is called in messages ("Gemini CLI")
   */
  constructor({ bin, args = [], env, cwd, resume = '', mode = 'ask', version = '0', name = 'The agent' }) {
    super();
    this.cwd = cwd;
    this.mode = mode;
    this.name = name;
    this.native = '';
    this.seq = 0;
    this.turn = 0;
    this.calls = new Map(); // our request id -> { resolve, reject }
    this.asks = new Map(); // ask id -> { rpcId, options, kind } | { write: true, resolve, reject }
    this.tools = new Map(); // toolCallId -> the tool call so far
    this.queue = [];
    this.prompting = false;
    this.editOk = false; // a change was allowed in this turn (its write may follow)
    this.editAlways = false;
    this.loading = false;
    this.dead = false;
    this.child = cli.start(bin, args, { env, cwd });
    this.pid = this.child.pid;
    this.stderr = '';
    this.child.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-4000); });
    this.child.stdin.on('error', () => {});
    this.child.on('error', (e) => this.end(e.message));
    this.child.on('close', (code) => this.end(code ? `${this.name} stopped (exit ${code}). ${this.stderr.trim().split('\n').pop() || ''}`.trim() : ''));
    readline.createInterface({ input: this.child.stdout }).on('line', (line) => this.line(line));
    this.ready = (async () => {
      const init = (await this.call('initialize', { protocolVersion: PROTOCOL, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false }, clientInfo: { name: 'exyle', title: 'Exyle', version } })) || {};
      if (init.protocolVersion !== PROTOCOL) throw new Error(`${this.name} speaks ACP version ${init.protocolVersion}; Exyle speaks version ${PROTOCOL}.`);
      this.caps = init.agentCapabilities || {};
      this.agentInfo = init.agentInfo || null;
      if (resume && this.caps.loadSession) {
        // The agent replays the conversation as session/update notifications: exyle already has it, so they are dropped.
        this.loading = true;
        try {
          await this.call('session/load', { sessionId: resume, cwd, mcpServers: [] });
          this.native = resume;
        } catch {} finally {
          this.loading = false;
        }
      }
      if (!this.native) {
        const r = (await this.call('session/new', { cwd, mcpServers: [] })) || {};
        if (!r.sessionId) throw new Error(`${this.name} did not start a session.`);
        this.native = String(r.sessionId);
        this.forgot = Boolean(resume); // a new conversation where an earlier one could not be reopened
      }
      this.emit('native', this.native, { agent: this.agentInfo });
    })();
    this.ready.catch(() => {}); // send() waits on it and reports the failure
  }

  write(obj) {
    if (this.dead) return false;
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...obj })}\n`);
      return true;
    } catch {
      return false;
    }
  }

  call(method, params) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject, method });
      if (!this.write({ id, method, params })) {
        this.calls.delete(id);
        reject(new Error(`${this.name} is not running.`));
      }
    });
  }

  notify(method, params) {
    this.write({ method, params });
  }

  /** Read only / Ask first / Don't ask, at the moment a message is sent ('read', 'ask', 'auto'). */
  setMode(mode) {
    this.mode = mode;
  }

  /** A message from the person. One sent while a turn runs waits for it to end (ACP has no steering). */
  async send(text) {
    await this.ready.catch((e) => {
      throw new Error(e.code === -32000 || /auth/i.test(e.message) ? `${this.name} needs you to sign in: Settings > Coding agents > Sign in.` : `${this.name} could not start the task: ${e.message}`);
    });
    if (this.prompting) {
      this.queue.push(String(text));
      return true;
    }
    this.startTurn(String(text));
    return true;
  }

  startTurn(text) {
    this.prompting = true;
    this.turn += 1;
    this.editOk = false;
    if (this.forgot) {
      this.forgot = false;
      this.emit('text', { id: `note:${this.turn}`, delta: `(${this.name} cannot reopen earlier conversations, so it does not remember this task's earlier messages.)\n\n` });
    }
    this.call('session/prompt', { sessionId: this.native, prompt: [{ type: 'text', text }] }).then(
      (r) => this.turnEnd((r && r.stopReason) || 'end_turn'),
      (e) => this.turnEnd('', e),
    );
  }

  turnEnd(reason, err) {
    this.prompting = false;
    const interrupted = reason === 'cancelled' || Boolean(this.stopping && err);
    let error = '';
    if (err && !interrupted) error = err.message || `${this.name} reported an error.`;
    else if (reason === 'refusal') error = `${this.name} declined to go on with this.`;
    else if (reason === 'max_tokens') error = `${this.name} stopped: it reached its output limit.`;
    else if (reason === 'max_turn_requests') error = `${this.name} stopped: it reached its limit of steps for one message.`;
    this.stopping = false;
    this.editOk = false;
    if (interrupted) this.queue = [];
    // The plan is a list shown in the answer, not work in progress: it stops spinning when the turn ends.
    if (this.plan && this.plan.turn === this.turn) this.emit('tool', { ...this.plan.step, status: 'completed' });
    this.plan = null;
    this.emit('turn-end', { error, interrupted });
    if (this.queue.length && !this.dead) this.startTurn(this.queue.splice(0).join('\n\n'));
  }

  /** Stop: session/cancel, and every open question is answered "cancelled" as the spec asks. */
  interrupt() {
    this.queue = [];
    if (!this.prompting) return false;
    if (this.stopping) return true;
    this.stopping = true;
    this.notify('session/cancel', { sessionId: this.native });
    for (const id of [...this.asks.keys()]) this.answer(id, 'reject');
    return true;
  }

  /** The person's answer to a question: 'once', 'always' or 'reject'. */
  answer(id, reply) {
    const a = this.asks.get(id);
    if (!a) return;
    this.asks.delete(id);
    const allow = reply === 'once' || reply === 'always';
    if (a.write) {
      if (allow && reply === 'always') this.editAlways = true;
      return allow ? a.resolve() : a.reject(new Error('The person declined this change in Exyle.'));
    }
    const pick = (...kinds) => kinds.map((k) => a.options.find((o) => o && o.kind === k)).find(Boolean);
    const opt = this.stopping ? null : reply === 'always' ? pick('allow_always', 'allow_once') : allow ? pick('allow_once', 'allow_always') : pick('reject_once', 'reject_always');
    if (allow && opt && a.kind === 'edit') {
      this.editOk = true;
      if (reply === 'always') this.editAlways = true;
    }
    this.write({ id: a.rpcId, result: { outcome: opt ? { outcome: 'selected', optionId: opt.optionId } : { outcome: 'cancelled' } } });
  }

  line(line) {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (!m || typeof m !== 'object') return;
    if (m.id !== undefined && m.id !== null && m.method === undefined) {
      const c = this.calls.get(m.id);
      if (!c) return;
      this.calls.delete(m.id);
      if (m.error) c.reject(Object.assign(new Error(m.error.message || `${this.name} refused ${c.method}.`), { code: m.error.code }));
      else c.resolve(m.result);
      return;
    }
    if (m.id !== undefined && m.id !== null) {
      this.request(m).then(
        (result) => this.write({ id: m.id, result: result === undefined ? null : result }),
        (e) => this.write({ id: m.id, error: { code: e.rpcCode || -32603, message: e.message } }),
      );
      return;
    }
    if (m.method === 'session/update') this.update((m.params && m.params.update) || {}, m.params || {});
  }

  /** A request from the agent: a permission question or a file. */
  async request(m) {
    const p = m.params || {};
    if (m.method === 'session/request_permission') {
      const tc = { ...(this.tools.get(p.toolCall && p.toolCall.toolCallId) || {}), ...(p.toolCall || {}) };
      const t = toolOf(tc);
      const id = `ap${m.id}`;
      this.asks.set(id, { rpcId: m.id, options: Array.isArray(p.options) ? p.options : [], kind: askKind(t.tool) });
      this.emit('ask', { id, kind: askKind(t.tool), tool: t.tool, input: t.input, raw: tc.rawInput || {}, callID: tc.toolCallId || '' });
      return new Promise(() => {}); // answered by answer(), which writes the response itself
    }
    if (m.method === 'fs/read_text_file') {
      const file = inside(this.cwd, p.path);
      if (fs.statSync(file).size > READ_CAP) throw new Error('That file is too large to read here (over 5 MB).');
      let content = fs.readFileSync(file, 'utf8');
      if (p.line || p.limit) {
        const lines = content.split('\n');
        const from = Math.max(1, Number(p.line) || 1) - 1;
        content = lines.slice(from, p.limit ? from + Number(p.limit) : undefined).join('\n');
      }
      return { content };
    }
    if (m.method === 'fs/write_text_file') {
      if (typeof p.content !== 'string') throw new Error('content must be text.');
      const file = inside(this.cwd, p.path);
      if (this.mode === 'read') throw new Error('Exyle is in Read only (or Plan or Chat) for this task: no file may be changed.');
      if (this.mode !== 'auto' && !this.editOk && !this.editAlways) {
        // Written without asking first: exyle asks the person itself.
        await new Promise((resolve, reject) => {
          const id = `fw${m.id}`;
          this.asks.set(id, { write: true, resolve, reject });
          this.emit('ask', { id, kind: 'edit', tool: 'write', input: { filePath: file, description: `Write ${path.basename(file)}` }, raw: { path: file }, callID: '' });
        });
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, p.content);
      return {};
    }
    // Terminals, elicitation and anything newer: not offered in initialize, so not handled.
    throw Object.assign(new Error(`Exyle does not handle ${m.method}.`), { rpcCode: -32601 });
  }

  update(u, params) {
    if (this.loading || (this.native && params.sessionId && params.sessionId !== this.native)) return;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const delta = textOf(u.content);
        if (delta) this.emit(u.sessionUpdate === 'agent_message_chunk' ? 'text' : 'reasoning', { id: `${this.turn}:${u.messageId || ''}`, delta });
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        if (!u.toolCallId) break;
        const prev = this.tools.get(u.toolCallId) || {};
        const tc = { ...prev };
        for (const [k, v] of Object.entries(u)) if (v !== null && v !== undefined && k !== 'sessionUpdate') tc[k] = v;
        this.tools.set(u.toolCallId, tc);
        const t = toolOf(tc);
        const status = STATUS[tc.status] || 'running';
        this.emit('tool', { id: u.toolCallId, tool: t.tool, input: t.input, status, output: status === 'running' ? undefined : t.output, error: status === 'error' ? t.output || 'Failed' : undefined });
        break;
      }
      case 'plan': {
        const entries = Array.isArray(u.entries) ? u.entries : [];
        const mark = { completed: '[x]', in_progress: '[~]', pending: '[ ]' };
        const done = entries.length && entries.every((e) => e.status === 'completed');
        const step = { id: `plan:${this.turn}`, tool: 'todowrite', input: { description: 'Plan' }, output: entries.map((e) => `${mark[e.status] || '[ ]'} ${e.content}`).join('\n') };
        this.plan = { turn: this.turn, step };
        this.emit('tool', { ...step, status: done ? 'completed' : 'running' });
        break;
      }
      default:
        break; // commands, modes, usage, titles: not shown
    }
  }

  end(error) {
    if (this.dead) return;
    this.dead = true;
    for (const c of this.calls.values()) c.reject(new Error(error || `${this.name} stopped.`));
    this.calls.clear();
    this.emit('exit', { error });
  }

  /** Ends the agent (its whole tree). A session it can load picks up again with the next message. */
  async close() {
    this.dead = true;
    try {
      this.child.stdin.end();
    } catch {}
    const { killTree } = require('../engine');
    await killTree(this.child.pid, { graceMs: 1500 });
  }
}

module.exports = { AcpRun, toolOf, inside, PROTOCOL };
