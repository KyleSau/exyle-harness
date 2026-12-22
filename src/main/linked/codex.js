'use strict';
/**
 * One task on the person's own ChatGPT plan through OpenAI's Codex CLI: their installed `codex`, run as
 * `codex app-server` (JSON-RPC, one JSON object per line on stdin and stdout) with their own sign-in in CODEX_HOME.
 *
 *   initialize (clientInfo) -> initialized -> thread/start {cwd} | thread/resume {threadId}
 *   turn/start {threadId, input, approvalPolicy, sandboxPolicy}   a message;  turn/steer  one sent while it works
 *   turn/interrupt {threadId, turnId}                              Stop
 *   notifications: turn/started, item/started, item/completed, item/agentMessage/delta, turn/completed, error
 *   requests from Codex: item/commandExecution/requestApproval, item/fileChange/requestApproval (and the older
 *   execCommandApproval / applyPatchApproval), answered with accept, acceptForSession or decline
 *
 * The method names and the approval answers are as T3 Code uses them (github.com/pingdotgg/t3code, MIT:
 * packages/effect-codex-app-server, apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts), and so is the mapping of
 * approval modes to Codex's approval policy and sandbox. This file is exyle's own.
 */
const { EventEmitter } = require('node:events');
const readline = require('node:readline');
const cli = require('./cli');

/** exyle's approval modes as Codex's approval policy and sandbox (T3: approval-required, auto-accept, full access). */
function policy(mode) {
  if (mode === 'read') return { approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' }, sandbox: 'read-only' };
  if (mode === 'auto') return { approvalPolicy: 'never', sandboxPolicy: { type: 'workspaceWrite', networkAccess: true }, sandbox: 'workspace-write' };
  return { approvalPolicy: 'untrusted', sandboxPolicy: { type: 'readOnly' }, sandbox: 'read-only' };
}

function toolOf(item) {
  switch (item.type) {
    case 'commandExecution':
      return { tool: 'bash', input: { command: Array.isArray(item.command) ? item.command.join(' ') : item.command }, output: item.aggregatedOutput };
    case 'fileChange': {
      const files = (item.changes || []).map((c) => c.path).filter(Boolean);
      return { tool: 'edit', input: { filePath: files.join(', ') }, output: (item.changes || []).map((c) => c.diff || '').join('\n'), files };
    }
    case 'mcpToolCall':
      return { tool: `${item.server || 'mcp'}_${item.tool || 'tool'}`, input: { description: JSON.stringify(item.arguments || {}).slice(0, 200) }, output: item.result ? JSON.stringify(item.result).slice(0, 8000) : '' };
    case 'webSearch':
      return { tool: 'websearch', input: { url: item.query }, output: '' };
    default:
      return null;
  }
}
const statusOf = (s) => (s === 'completed' ? 'completed' : s === 'failed' || s === 'declined' ? 'error' : 'running');

class CodexRun extends EventEmitter {
  /**
   * @param {{ bin: string, env: object, cwd: string, resume?: string, mode?: 'read'|'ask'|'auto', model?: string, version?: string }} o
   */
  constructor({ bin, env, cwd, resume = '', mode = 'ask', model = '', version = '0' }) {
    super();
    this.cwd = cwd;
    this.mode = mode;
    this.model = /^[\w.:-]{1,80}$/.test(model) ? model : '';
    this.native = '';
    this.turnId = '';
    this.seq = 0;
    this.calls = new Map(); // our request id -> { resolve, reject }
    this.asks = new Map(); // ask id -> { rpcId, legacy, params }
    this.files = new Map(); // fileChange item id -> paths
    this.streamed = new Set();
    this.dead = false;
    this.child = cli.start(bin, ['app-server'], { env, cwd });
    this.pid = this.child.pid;
    this.stderr = '';
    this.child.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-4000); });
    this.child.stdin.on('error', () => {});
    this.child.on('error', (e) => this.end(e.message));
    this.child.on('close', (code) => this.end(code ? `Codex stopped (exit ${code}). ${this.stderr.trim().split('\n').pop() || ''}`.trim() : ''));
    readline.createInterface({ input: this.child.stdout }).on('line', (line) => this.line(line));
    this.ready = (async () => {
      await this.call('initialize', { clientInfo: { name: 'exyle', title: 'Exyle', version }, capabilities: { experimentalApi: true } });
      this.notify('initialized');
      const p = policy(this.mode);
      const r = resume
        ? await this.call('thread/resume', { threadId: resume, cwd, approvalPolicy: p.approvalPolicy, sandbox: p.sandbox })
        : await this.call('thread/start', { cwd, approvalPolicy: p.approvalPolicy, sandbox: p.sandbox, ...(this.model ? { model: this.model } : {}) });
      this.native = (r && r.thread && r.thread.id) || resume;
      this.emit('native', this.native, { model: r && r.model });
    })();
    this.ready.catch(() => {}); // send() waits on it and reports the failure
  }

  write(obj) {
    if (this.dead) return false;
    try {
      this.child.stdin.write(`${JSON.stringify(obj)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  call(method, params) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      if (!this.write({ method, id, params })) {
        this.calls.delete(id);
        reject(new Error('Codex is not running.'));
      }
    });
  }

  notify(method, params) {
    this.write(params === undefined ? { method } : { method, params });
  }

  setMode(mode) {
    this.mode = mode;
  }

  input(text) {
    return [{ type: 'text', text: String(text), text_elements: [] }];
  }

  /** A message from the person: a new turn, or steering of the turn that is running. */
  async send(text) {
    await this.ready.catch((e) => {
      throw new Error(`Codex could not start the task: ${e.message}`);
    });
    if (this.turnId) {
      try {
        await this.call('turn/steer', { threadId: this.native, expectedTurnId: this.turnId, input: this.input(text) });
        return true;
      } catch {} // the turn just ended: start a new one
    }
    const p = policy(this.mode);
    const r = await this.call('turn/start', { threadId: this.native, input: this.input(text), cwd: this.cwd, approvalPolicy: p.approvalPolicy, sandboxPolicy: p.sandboxPolicy, ...(this.model ? { model: this.model } : {}) });
    if (r && r.turn && r.turn.id) this.turnId = r.turn.id;
    return true;
  }

  async interrupt() {
    if (!this.turnId) return false;
    this.stopping = true;
    await this.call('turn/interrupt', { threadId: this.native, turnId: this.turnId }).catch(() => {});
    return true;
  }

  /** The person's answer to an approval request: 'once', 'always' or 'reject'. */
  answer(id, reply) {
    const a = this.asks.get(id);
    if (!a) return;
    this.asks.delete(id);
    let result;
    if (a.method === 'item/permissions/requestApproval') result = reply === 'reject' ? { permissions: {}, scope: 'turn' } : { permissions: a.params.permissions || {}, scope: reply === 'always' ? 'session' : 'turn' };
    else if (a.legacy) result = { decision: reply === 'reject' ? 'denied' : reply === 'always' ? 'approved_for_session' : 'approved' };
    else result = { decision: reply === 'reject' ? 'decline' : reply === 'always' ? 'acceptForSession' : 'accept' };
    this.write({ id: a.rpcId, result });
  }

  line(line) {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.id !== undefined && m.method === undefined) {
      const c = this.calls.get(m.id);
      if (!c) return;
      this.calls.delete(m.id);
      if (m.error) c.reject(new Error(m.error.message || 'Codex refused the request.'));
      else c.resolve(m.result);
      return;
    }
    if (m.id !== undefined) return this.request(m);
    this.notification(m.method, m.params || {});
  }

  request(m) {
    const p = m.params || {};
    const id = `cx${m.id}`;
    const legacy = m.method === 'execCommandApproval' || m.method === 'applyPatchApproval';
    if (m.method === 'item/commandExecution/requestApproval' || m.method === 'execCommandApproval') {
      this.asks.set(id, { rpcId: m.id, legacy, method: m.method, params: p });
      const command = Array.isArray(p.command) ? p.command.join(' ') : p.command || '';
      return this.emit('ask', { id, kind: 'bash', tool: 'bash', input: { command, description: p.reason || '' }, callID: p.itemId || p.callId || '' });
    }
    if (m.method === 'item/fileChange/requestApproval' || m.method === 'applyPatchApproval') {
      this.asks.set(id, { rpcId: m.id, legacy, method: m.method, params: p });
      const files = legacy ? Object.keys(p.fileChanges || {}) : this.files.get(p.itemId) || [];
      return this.emit('ask', { id, kind: 'edit', tool: 'edit', input: { filePath: files.join(', ') || p.grantRoot || '', description: p.reason || '' }, callID: p.itemId || p.callId || '' });
    }
    if (m.method === 'item/permissions/requestApproval') {
      this.asks.set(id, { rpcId: m.id, legacy: false, method: m.method, params: p });
      return this.emit('ask', { id, kind: 'external_directory', tool: 'permissions', input: { description: p.reason || 'More access' }, callID: p.itemId || '' });
    }
    // Questions to the person, dynamic tools, sign-in refreshes: exyle offers none of them.
    this.write({ id: m.id, error: { code: -32601, message: `Exyle does not handle ${m.method}.` } });
  }

  notification(method, p) {
    switch (method) {
      case 'turn/started':
        if (p.turn && p.turn.id) this.turnId = p.turn.id;
        break;
      case 'item/agentMessage/delta':
        this.streamed.add(p.itemId);
        this.emit('text', { id: p.itemId, delta: p.delta || '' });
        break;
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        this.emit('reasoning', { id: `r:${p.itemId}`, delta: p.delta || '' });
        break;
      case 'item/started':
      case 'item/completed': {
        const item = p.item || {};
        if (item.type === 'agentMessage' && method === 'item/completed' && !this.streamed.has(item.id) && item.text) this.emit('text', { id: item.id, delta: item.text });
        const t = toolOf(item);
        if (!t) break;
        if (t.files) this.files.set(item.id, t.files);
        const status = method === 'item/started' ? 'running' : statusOf(item.status || 'completed');
        this.emit('tool', { id: item.id, tool: t.tool, input: t.input, status, output: status === 'running' ? undefined : t.output, error: status === 'error' ? t.output || 'Failed' : undefined });
        break;
      }
      case 'error':
        if (!p.willRetry) this.lastError = (p.error && p.error.message) || 'Codex reported an error.';
        break;
      case 'turn/completed': {
        const turn = p.turn || {};
        const interrupted = turn.status === 'interrupted';
        const error = turn.status === 'failed' ? (turn.error && turn.error.message) || this.lastError || 'Codex reported an error.' : '';
        this.turnId = '';
        this.lastError = '';
        this.stopping = false;
        this.emit('turn-end', { error, interrupted });
        break;
      }
      default:
        break;
    }
  }

  end(error) {
    if (this.dead) return;
    this.dead = true;
    for (const c of this.calls.values()) c.reject(new Error(error || 'Codex stopped.'));
    this.calls.clear();
    this.emit('exit', { error });
  }

  async close() {
    this.dead = true;
    try {
      this.child.stdin.end();
    } catch {}
    const { killTree } = require('../engine');
    await killTree(this.child.pid, { graceMs: 1500 });
  }
}

module.exports = { CodexRun, policy };
