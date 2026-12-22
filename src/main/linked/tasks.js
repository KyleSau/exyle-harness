'use strict';
/**
 * Tasks on linked accounts. To the window and to a phone (remote control) they look exactly like the engine's own
 * tasks: the same routes (/session, /session/:id/message, prompt_async, abort, /permission/:id/reply), the same
 * message and part shapes and the same events (session.status, message.part.delta, permission.asked, ...). Only their
 * ids differ (ses_lk..., per_lk...), so engineCall in index.js can send them here. The work itself is done by the
 * person's own Claude Code, Codex or an ACP agent such as Gemini CLI (claude-code.js, codex.js, acp.js); exyle keeps a copy of the conversation as the window
 * shows it under the app's data folder (linked/tasks), and the vendor's CLI keeps its own history for resuming.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const cli = require('./cli');
const { ClaudeCodeRun } = require('./claude-code');
const { CodexRun } = require('./codex');
const { AcpRun } = require('./acp');
const acpAgents = require('./acp-agents');
const { label, kind } = require('./profiles');

const SES = /^ses_lk[a-z0-9]{6,40}$/;
const PER = /^per_lk[a-z0-9]{6,40}$/;
const id = (prefix) => `${prefix}${Date.now().toString(36)}${crypto.randomBytes(5).toString('hex')}`;
const same = (a, b) => path.resolve(String(a || '')).toLowerCase() === path.resolve(String(b || '')).toLowerCase();
/** Tools that only look: allowed in Read only, and never asked about. */
const LOOKS = new Set(['read', 'glob', 'grep', 'webfetch', 'websearch', 'todowrite', 'task']);

class LinkedTasks extends EventEmitter {
  /**
   * @param {{ dir: string, profiles: import('./profiles').Profiles, chatsDir: () => string, control: () => string,
   *   checkpoints?: object, version?: string, env?: object, idleMs?: number, runners?: object }} o
   */
  constructor({ dir, profiles, chatsDir, control, checkpoints = null, version = '0', env = process.env, idleMs = 10 * 60 * 1000, runners = {} }) {
    super();
    this.dir = path.join(dir, 'linked', 'tasks');
    fs.mkdirSync(this.dir, { recursive: true });
    this.profiles = profiles;
    this.chatsDir = chatsDir;
    this.control = control;
    this.checkpoints = checkpoints;
    this.version = version;
    this.env = env;
    this.idleMs = idleMs;
    this.runners = { 'claude-code': ClaudeCodeRun, codex: CodexRun, acp: AcpRun, ...runners };
    this.tasks = new Map(); // sid -> { info, messages: [{info, parts: []}], run, busy, cur, parts: Map, asks: Map, always: Set }
    this.pending = new Map(); // per id -> { sid, ask, request }
    this.timers = new Map();
    for (const f of fs.readdirSync(this.dir)) {
      if (!/^ses_lk[a-z0-9]+\.json$/.test(f)) continue;
      try {
        const data = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8'));
        if (data && data.info && SES.test(data.info.id)) this.tasks.set(data.info.id, { ...data, run: null, busy: false, cur: null, parts: new Map(), always: new Set() });
      } catch {}
    }
    this.reaper = setInterval(() => this.reap(), 60000);
    if (this.reaper.unref) this.reaper.unref();
  }

  // ---------- routing (engineCall) ----------

  /** Whether a call from the window or a phone is about a linked task. model: the saved Model menu choice. */
  owns(method, p, body, model = '') {
    if (/\/(ses_lk|per_lk)[a-z0-9]+/.test(p)) return true;
    if (method !== 'POST' || p !== '/session') return false;
    if (body && typeof body.linked === 'string') return true;
    return String(model).startsWith('linked:') && !(body && body.linked === false);
  }

  async call(method, p, body, ws, model = '') {
    const b = body || {};
    if (method === 'POST' && p === '/session') return this.create({ profileId: typeof b.linked === 'string' ? b.linked.replace(/^linked:/, '') : String(model).slice(7), directory: ws, title: b.title });
    let m = /^\/permission\/(per_lk[a-z0-9]+)\/reply$/.exec(p);
    if (m && method === 'POST') return this.reply(m[1], b.reply);
    m = /^\/session\/(ses_lk[a-z0-9]+)(?:\/(message|prompt_async|abort|command|revert|unrevert))?$/.exec(p);
    if (!m) throw new Error(`Not allowed: ${method} ${p}`);
    const [, sid, action] = m;
    const t = this.task(sid);
    if (!action && method === 'GET') return t.info;
    if (!action && method === 'DELETE') return this.remove(sid);
    if (!action && method === 'PATCH') return this.rename(sid, b.title);
    if (action === 'message' && method === 'GET') return t.messages;
    if (action === 'prompt_async' && method === 'POST') return this.prompt(sid, b);
    if (action === 'command' && method === 'POST') return this.prompt(sid, { ...b, parts: [{ type: 'text', text: `/${b.command} ${b.arguments || ''}`.trim() }, ...(b.parts || [])] });
    if (action === 'abort' && method === 'POST') return this.abort(sid);
    if ((action === 'revert' || action === 'unrevert') && method === 'POST') {
      if (!same(t.info.directory, ws)) throw new Error('This task belongs to another folder.');
      return this.restore(sid, action === 'revert' ? b.messageID : null, b.previewToken);
    }
    throw new Error(`Not allowed: ${method} ${p}`);
  }

  /** Adds linked tasks to what the engine answered for the same place. */
  merge(method, p, result, ws) {
    if (method !== 'GET') return result;
    if (p === '/session') return [...(Array.isArray(result) ? result : []), ...this.list(ws)];
    if (p === '/session/status') {
      const out = { ...(result || {}) };
      for (const t of this.tasks.values()) if (t.busy) out[t.info.id] = { type: 'busy' };
      return out;
    }
    if (p === '/permission') return [...(Array.isArray(result) ? result : []), ...[...this.pending.values()].map((x) => x.request)];
    return result;
  }

  // ---------- tasks ----------

  task(sid) {
    const t = this.tasks.get(sid);
    if (!t) throw Object.assign(new Error('That task is not here any more.'), { status: 404 });
    return t;
  }

  list(ws) {
    return [...this.tasks.values()].filter((t) => same(t.info.directory, ws)).map((t) => t.info);
  }

  where(t) {
    return same(t.info.directory, this.chatsDir()) ? 'chat' : 'project';
  }

  emitEv(t, type, properties) {
    this.emit('event', { type, properties }, this.where(t));
  }

  save(t, now = false, required = false) {
    clearTimeout(this.timers.get(t.info.id));
    const write = () => {
      this.timers.delete(t.info.id);
      const file = path.join(this.dir, `${t.info.id}.json`);
      try {
        fs.writeFileSync(file + '.tmp', JSON.stringify({ info: t.info, messages: t.messages }));
        fs.renameSync(file + '.tmp', file);
      } catch (err) {
        if (required) throw err;
      }
    };
    if (now) write();
    else this.timers.set(t.info.id, setTimeout(write, 1000));
  }

  create({ profileId, directory, title }) {
    const prof = this.profiles.get(profileId);
    if (!prof) throw new Error('That linked account is not here any more. Pick another in the Model menu.');
    const now = Date.now();
    const info = {
      id: id('ses_lk'),
      title: String(title || 'New task').slice(0, 100),
      directory,
      time: { created: now, updated: now },
      linked: { vendor: prof.vendor, profileId: prof.id, label: label(prof) },
      native: '',
    };
    const t = { info, messages: [], run: null, busy: false, cur: null, parts: new Map(), always: new Set() };
    this.tasks.set(info.id, t);
    this.save(t, true);
    this.emitEv(t, 'session.created', { info });
    return info;
  }

  rename(sid, title) {
    const t = this.task(sid);
    if (typeof title === 'string' && title.trim()) t.info.title = title.trim().slice(0, 100);
    t.info.time.updated = Date.now();
    this.save(t);
    this.emitEv(t, 'session.updated', { info: t.info });
    return t.info;
  }

  async remove(sid) {
    const t = this.task(sid);
    this.checkpoints?.cancelTurn(sid);
    this.dropAsks(t);
    if (t.run) await t.run.close().catch(() => {});
    this.tasks.delete(sid);
    clearTimeout(this.timers.get(sid));
    fs.rmSync(path.join(this.dir, `${sid}.json`), { force: true });
    this.emitEv(t, 'session.deleted', { info: t.info });
    return true;
  }

  /**
   * What a task may do now: 'read' (Read only, Plan, Chat, or a plain chat with no folder), 'auto' (Don't ask) or
   * 'ask' (Ask first), from the app's settings at the moment the message is sent.
   */
  modeFor(t, agent) {
    if (this.where(t) === 'chat' || agent === 'plan' || agent === 'chat') return 'read';
    const c = this.control();
    return c === 'off' ? 'read' : c === 'always' ? 'auto' : 'ask';
  }

  async prompt(sid, body) {
    const t = this.task(sid);
    const parts = Array.isArray(body.parts) ? body.parts : [];
    const files = parts.filter((x) => x.type === 'file' && typeof x.url === 'string').map((x) => decodeURIComponent(x.url.replace(/^file:\/\/\/?/, '')));
    const words = parts.filter((x) => x.type === 'text').map((x) => String(x.text || '')).join('\n');
    const text = files.length ? `${words}\n\nAttached files (open them with your tools):\n${files.map((f) => `- ${f}`).join('\n')}` : words;
    if (!text.trim()) throw new Error('Nothing to send.');
    if (this.where(t) === 'project' && this.checkpoints) {
      if (!(await this.checkpoints.prepareTurn(t.info.directory, sid))) return { cancelled: true };
    }
    t.mode = this.modeFor(t, body.agent);
    if (t.info.revert) {
      // Undone turns stay undone; the conversation goes on from here (the CLI still remembers them).
      t.info.revert = undefined;
    }
    const now = Date.now();
    const user = { info: { id: id('msg_lk'), sessionID: sid, role: 'user', time: { created: now } }, parts: [{ id: id('prt_lk'), sessionID: sid, messageID: '', type: 'text', text: words }] };
    user.parts[0].messageID = user.info.id;
    for (const f of files) user.parts.push({ id: id('prt_lk'), sessionID: sid, messageID: user.info.id, type: 'file', filename: path.basename(f) });
    t.messages.push(user);
    this.emitEv(t, 'message.updated', { info: user.info });
    for (const part of user.parts) this.emitEv(t, 'message.part.updated', { part });
    const steering = t.busy;
    t.cur = null; // what comes next goes into a new answer, after this message
    this.setBusy(t, true);
    t.info.time.updated = now;
    this.save(t);
    try {
      const run = this.runFor(t);
      run.setMode(run instanceof ClaudeCodeRun ? (t.mode === 'read' ? 'plan' : 'default') : t.mode);
      await run.send(text);
    } catch (e) {
      if (!steering) this.finish(t, { error: e.message });
      throw e;
    }
    return { ok: true };
  }

  /** The task's running CLI, started (or resumed) when needed. */
  runFor(t) {
    if (t.run && !t.run.dead) return t.run;
    const prof = this.profiles.get(t.info.linked.profileId);
    if (!prof) throw new Error('The linked account this task ran on was removed. Start a new task.');
    const v = kind(prof);
    const { bin, args } = prof.vendor === 'acp' ? acpAgents.command(prof, this.env, cli.findBin) : { bin: cli.locate(prof.vendor, this.env), args: [] };
    if (!bin) throw new Error(`${v.cli} is not installed on this computer. In Settings > Coding agents, Check shows how to install it.`);
    const env = this.profiles.env(prof, cli.cleanEnv(this.env));
    const Run = this.runners[prof.vendor];
    const mode = t.mode || 'ask';
    const run = new Run({ bin, args, env, cwd: t.info.directory, resume: t.info.native || '', mode: Run === ClaudeCodeRun ? (mode === 'read' ? 'plan' : 'default') : mode, version: this.version, name: v.cli });
    t.run = run;
    t.lastActive = Date.now();
    run.on('native', (nid) => {
      if (nid && nid !== t.info.native) {
        t.info.native = nid;
        this.save(t);
      }
    });
    run.on('text', (x) => this.text(t, x, 'text'));
    run.on('reasoning', (x) => this.text(t, x, 'reasoning'));
    run.on('tool', (x) => this.tool(t, x));
    run.on('ask', (x) => this.ask(t, x));
    run.on('turn-end', (x) => this.finish(t, x));
    run.on('exit', ({ error }) => {
      if (t.run === run) t.run = null;
      this.dropAsks(t);
      if (t.busy) this.finish(t, { error: error || `${v.cli} stopped.` });
    });
    return run;
  }

  setBusy(t, busy) {
    t.busy = busy;
    t.lastActive = Date.now();
    this.emitEv(t, 'session.status', { sessionID: t.info.id, status: { type: busy ? 'busy' : 'idle' } });
    if (!busy) this.emitEv(t, 'session.idle', { sessionID: t.info.id });
  }

  /** The answer being written: made when the first output of a turn arrives. */
  answer(t, wake = true) {
    if (wake && !t.busy) this.setBusy(t, true); // Claude Code went on with a queued message after a turn ended
    if (t.cur) return t.cur;
    const info = { id: id('msg_lk'), sessionID: t.info.id, role: 'assistant', time: { created: Date.now() }, providerID: t.info.linked.vendor, modelID: t.info.linked.label };
    t.cur = { info, parts: [] };
    t.parts = new Map();
    t.messages.push(t.cur);
    this.emitEv(t, 'message.updated', { info });
    return t.cur;
  }

  text(t, { id: itemId, delta }, field) {
    const m = this.answer(t);
    const key = `${field}:${itemId}`;
    let part = t.parts.get(key);
    if (!part) {
      part = { id: id('prt_lk'), sessionID: t.info.id, messageID: m.info.id, type: field, text: '' };
      t.parts.set(key, part);
      m.parts.push(part);
      this.emitEv(t, 'message.part.updated', { part: { ...part } });
    }
    part.text += delta;
    this.emitEv(t, 'message.part.delta', { sessionID: t.info.id, messageID: m.info.id, partID: part.id, field: 'text', delta });
    t.lastActive = Date.now();
    this.save(t);
  }

  tool(t, x) {
    const m = this.answer(t);
    const key = `tool:${x.id}`;
    let part = t.parts.get(key);
    if (!part) {
      part = { id: id('prt_lk'), sessionID: t.info.id, messageID: m.info.id, type: 'tool', tool: x.tool || 'tool', callID: x.id, state: { status: 'running', input: {} } };
      t.parts.set(key, part);
      m.parts.push(part);
    }
    if (x.tool) part.tool = x.tool;
    const input = Object.fromEntries(Object.entries(x.input || {}).filter(([, v]) => v !== undefined && v !== ''));
    part.state = { ...part.state, status: x.status || part.state.status, input: Object.keys(input).length ? input : part.state.input };
    if (x.output !== undefined) part.state.output = String(x.output).slice(0, 20000);
    if (x.error !== undefined) part.state.error = String(x.error).slice(0, 4000);
    this.emitEv(t, 'message.part.updated', { part: { ...part, state: { ...part.state } } });
    t.lastActive = Date.now();
    this.save(t);
  }

  /** A tool use the CLI asks about: answered by the app's mode, or shown as an approval card. */
  ask(t, x) {
    const mode = t.mode || 'ask';
    // Claude Code in plan mode ends with its plan: shown in the answer, and the task stops there (nothing is changed).
    if (x.tool === 'exitplanmode' && x.raw && typeof x.raw.plan === 'string') {
      this.text(t, { id: `plan:${x.id}`, delta: x.raw.plan }, 'text');
      return t.run && t.run.answer(x.id, 'reject', undefined, 'The plan is shown to the person. Stop here and wait for their next message.');
    }
    const looks = LOOKS.has(x.tool);
    // Read only, Plan and Chat refuse every change, even one allowed "always" earlier in the task.
    if (mode === 'read' && !looks) return t.run && t.run.answer(x.id, 'reject');
    if (mode === 'auto' || looks || t.always.has(x.kind)) return t.run && t.run.answer(x.id, 'once', x.raw);
    const pid = id('per_lk');
    const request = {
      id: pid,
      sessionID: t.info.id,
      permission: x.kind,
      patterns: [x.input.command || x.input.filePath || x.input.url || x.input.description || x.tool].filter(Boolean),
      metadata: { command: x.input.command, filepath: x.input.filePath, who: t.info.linked.label },
      tool: { callID: x.callID || '' },
      always: [x.kind],
    };
    this.pending.set(pid, { sid: t.info.id, ask: x, request, run: t.run });
    this.emitEv(t, 'permission.asked', request);
  }

  reply(pid, reply) {
    const p = this.pending.get(pid);
    if (!p) throw Object.assign(new Error('That question was already answered.'), { status: 404 });
    const r = ['once', 'always', 'reject'].includes(reply) ? reply : 'reject';
    this.pending.delete(pid);
    const t = this.tasks.get(p.sid);
    if (t && r === 'always') t.always.add(p.ask.kind);
    if (p.run && !p.run.dead) p.run.answer(p.ask.id, r, p.ask.raw);
    if (t) this.emitEv(t, 'permission.replied', { sessionID: p.sid, requestID: pid, reply: r });
    return true;
  }

  dropAsks(t) {
    for (const [pid, p] of this.pending) {
      if (p.sid !== t.info.id) continue;
      this.pending.delete(pid);
      if (p.run && !p.run.dead) p.run.answer(p.ask.id, 'reject');
      this.emitEv(t, 'permission.replied', { sessionID: p.sid, requestID: pid, reply: 'reject' });
    }
  }

  /** A turn is over: the answer is closed (with the error, if any) and the task is idle. */
  finish(t, { error = '', interrupted = false } = {}) {
    clearTimeout(t.stopTimer);
    if (error) {
      const m = this.answer(t, false);
      m.info.error = { name: 'LinkedAccountError', data: { message: String(error).slice(0, 1000) } };
    }
    if (t.cur) {
      t.cur.info.time.completed = Date.now();
      if (interrupted) t.cur.info.interrupted = true;
      this.emitEv(t, 'message.updated', { info: t.cur.info });
    }
    t.cur = null;
    t.info.time.updated = Date.now();
    this.save(t, true);
    this.emitEv(t, 'session.updated', { info: t.info });
    if (t.busy) this.setBusy(t, false);
  }

  /** Stop: the CLI is asked to stop the turn; one that does not within 5 s is ended. */
  async abort(sid) {
    const t = this.task(sid);
    this.checkpoints?.cancelTurn(sid);
    // ACP: the turn is cancelled first, so open questions are answered "cancelled" as the spec asks.
    if (t.busy && t.run instanceof AcpRun && !t.run.dead) t.run.interrupt();
    this.dropAsks(t);
    if (!t.busy) return true;
    if (!t.run || t.run.dead) {
      this.finish(t, { interrupted: true });
      return true;
    }
    const run = t.run;
    clearTimeout(t.stopTimer);
    t.stopTimer = setTimeout(async () => {
      if (!t.busy || t.run !== run) return;
      t.run = null;
      await run.close().catch(() => {});
      this.finish(t, { interrupted: true });
    }, 5000);
    await Promise.resolve(run.interrupt()).catch(() => {});
    return true;
  }

  /** Only mark the turns after the previewed folder restore succeeds. */
  async restore(sid, messageID, token, current = () => true) {
    const t = this.task(sid);
    const target = t.messages.find((m) => m.info.id === messageID && m.info.role === 'user');
    if (messageID !== null && !target) throw new Error('That message is not in this task.');
    const update = () => {
      const previous = t.info.revert;
      t.info.revert = target ? { messageID } : undefined;
      try {
        this.save(t, true, true);
      } catch (err) {
        t.info.revert = previous;
        throw err;
      }
      this.emitEv(t, 'session.updated', { info: t.info });
      return t.info;
    };
    if (this.where(t) === 'chat') return update();
    if (!this.checkpoints) throw new Error('Checkpoints are unavailable.');
    return this.checkpoints.restore(t.info.directory, sid, messageID, target ? target.info.time.created : null, token, update,
      () => current() && !t.busy && this.tasks.get(sid) === t);
  }

  /** CLIs idle for a while are ended; the next message resumes the same conversation. */
  async reap(now = Date.now()) {
    for (const t of this.tasks.values()) {
      if (t.run && !t.busy && now - (t.lastActive || 0) > this.idleMs) {
        const run = t.run;
        t.run = null;
        await run.close().catch(() => {});
      }
    }
  }

  async closeAll() {
    clearInterval(this.reaper);
    for (const t of this.tasks.values()) {
      for (const [k, timer] of this.timers) {
        clearTimeout(timer);
        this.timers.delete(k);
      }
      this.save(t, true);
      if (t.run) {
        const run = t.run;
        t.run = null;
        await run.close().catch(() => {});
      }
    }
  }
}

module.exports = { LinkedTasks, SES, PER };
