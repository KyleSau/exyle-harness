'use strict';

// Swarm mode's controller (src/main/swarm.js) against a fake engine that speaks the engine's routes and events:
// planning, the parallel workers and their limits, the approval broker, check, summary, stop, the token cap,
// persistence. No engine, no network, no window.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const {
  SwarmController, leftOf, lastWords, linesOf, clampLimits, parsePlan, validatePlan, fallbackPlan, cleanScope, inScope, relIn, editFiles, transient, approvalOf,
} = require('../src/main/swarm');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DIR = process.platform === 'win32' ? 'C:\\work\\proj' : '/work/proj';
const abs = (rel) => path.join(DIR, ...rel.split('/'));
const CHAT = 'ses_chat0001';

async function waitFor(fn, ms = 4000, what = 'the condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(5);
  }
}

/**
 * A fake engine: sessions, prompts, messages, statuses, aborts and permission replies, with the engine's events.
 * `script({ sess, body, api })` plays one turn of a session; api.say / api.fail / api.ask / api.tool / api.wait.
 */
class FakeEngine extends EventEmitter {
  constructor(script) {
    super();
    this.script = script;
    this.sessions = new Map();
    this.perms = new Map();
    this.calls = [];
    this.replies = [];
    this.n = 0;
    this.busyWorkers = new Set();
    this.maxWorkers = 0;
    this.everBusy = new Set();
    this.sessions.set(CHAT, { info: { id: CHAT, title: 'chat' }, messages: [], busy: false, turns: 0 });
  }

  id(prefix) {
    this.n += 1;
    return `${prefix}_${String(this.n).padStart(4, '0')}`;
  }

  ev(type, properties) {
    this.emit('event', { type, properties });
  }

  async request(method, p, body, query) {
    this.calls.push({ method, path: p, body, query });
    let m;
    if (method === 'POST' && p === '/session') {
      const info = { id: this.id('ses'), ...body, time: { created: Date.now(), updated: Date.now() } };
      this.sessions.set(info.id, { info, messages: [], busy: false, turns: 0 });
      this.ev('session.created', { info });
      return info;
    }
    if ((m = /^\/session\/(ses_\w+)\/prompt_async$/.exec(p)) && method === 'POST') {
      const sess = this.sessions.get(m[1]);
      if (!sess) throw new Error('Engine POST: no such session');
      const user = { info: { id: this.id('msg'), sessionID: sess.info.id, role: 'user', time: { created: Date.now() }, agent: body.agent, system: body.system }, parts: body.parts.map((x) => ({ ...x, id: this.id('prt') })) };
      sess.messages.push(user);
      this.ev('message.updated', { info: user.info });
      if (body.noReply) return null;
      this.turn(sess, body);
      return null;
    }
    if ((m = /^\/session\/(ses_\w+)\/message$/.exec(p)) && method === 'GET') return this.sessions.get(m[1]).messages;
    if ((m = /^\/session\/(ses_\w+)\/message\/(msg_\w+)$/.exec(p)) && method === 'GET') {
      const msg = (this.sessions.get(m[1]) || { messages: [] }).messages.find((x) => x.info.id === m[2]);
      if (!msg || this.forgets) throw new Error('Engine GET: no such message');
      return msg;
    }
    if ((m = /^\/session\/(ses_\w+)$/.exec(p)) && method === 'GET') {
      const sess = this.sessions.get(m[1]);
      if (!sess) throw new Error('Engine GET: no such session');
      return sess.info;
    }
    if (method === 'GET' && p === '/session/status') {
      const out = {};
      for (const s of this.sessions.values()) if (s.busy) out[s.info.id] = { type: 'busy' };
      return out;
    }
    if ((m = /^\/session\/(ses_\w+)\/abort$/.exec(p)) && method === 'POST') {
      const sess = this.sessions.get(m[1]);
      if (sess && sess.ctl) sess.ctl.abort();
      return true;
    }
    if ((m = /^\/permission\/(per_\w+)\/reply$/.exec(p)) && method === 'POST') {
      this.replies.push({ id: m[1], ...body });
      const open = this.perms.get(m[1]);
      if (!open) throw new Error('Engine POST: request not found');
      this.perms.delete(m[1]);
      this.ev('permission.replied', { sessionID: open.req.sessionID, requestID: m[1], reply: body.reply });
      open.resolve({ reply: body.reply, message: body.message });
      // As the engine does: a refusal refuses every other open request of the same session, without a note.
      if (body.reply === 'reject') {
        for (const [pid, o] of [...this.perms]) {
          if (o.req.sessionID !== open.req.sessionID) continue;
          this.perms.delete(pid);
          this.ev('permission.replied', { sessionID: o.req.sessionID, requestID: pid, reply: 'reject' });
          o.resolve({ reply: 'reject', swept: true });
        }
      }
      return true;
    }
    throw new Error(`Fake engine: no route ${method} ${p}`);
  }

  role(sess) {
    if (sess.info.id === CHAT) return 'summary';
    return { 'swarm-plan': 'lead', 'swarm-worker': 'worker', 'swarm-check': 'check' }[sess.info.agent] || 'other';
  }

  async turn(sess, body) {
    sess.busy = true;
    sess.turns += 1;
    this.everBusy.add(sess.info.id);
    const role = this.role(sess);
    if (role === 'worker') {
      this.busyWorkers.add(sess.info.id);
      this.maxWorkers = Math.max(this.maxWorkers, this.busyWorkers.size);
    }
    let wake = null;
    const ctl = { aborted: false, abort: () => { ctl.aborted = true; if (wake) wake(); for (const [pid, o] of [...this.perms]) if (o.req.sessionID === sess.info.id) { this.perms.delete(pid); o.resolve({ reply: 'aborted' }); } } };
    sess.ctl = ctl;
    this.ev('session.status', { sessionID: sess.info.id, status: { type: 'busy' } });
    const assistant = (parts, extra = {}) => {
      const info = { id: this.id('msg'), sessionID: sess.info.id, role: 'assistant', time: { created: Date.now(), completed: Date.now() }, tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } }, ...extra };
      const msg = { info, parts: parts.map((x) => ({ ...x, id: this.id('prt'), sessionID: sess.info.id, messageID: info.id })) };
      sess.messages.push(msg);
      this.ev('message.updated', { info });
      for (const part of msg.parts) this.ev('message.part.updated', { part });
      return msg;
    };
    const api = {
      say: (text, extra) => assistant([{ type: 'text', text }], extra),
      fail: (error) => {
        assistant([], { error });
        this.ev('session.error', { sessionID: sess.info.id, error });
      },
      tool: (tool, input, status = 'completed', more = {}) => assistant([{ type: 'tool', tool, callID: this.id('call'), state: { status, input, ...more } }]),
      ask: (req) => new Promise((resolve) => {
        const full = { id: this.id('per'), sessionID: sess.info.id, patterns: [], metadata: {}, always: ['*'], ...req };
        this.perms.set(full.id, { req: full, resolve });
        this.ev('permission.asked', full);
      }),
      wait: (ms) => new Promise((r) => {
        if (ctl.aborted) return r();
        const t = setTimeout(r, ms);
        wake = () => { clearTimeout(t); r(); };
      }),
      aborted: () => ctl.aborted,
      // The engine waiting out an error before its own next try (session.status retry).
      retrying: (message) => this.ev('session.status', { sessionID: sess.info.id, status: { type: 'retry', attempt: 1, message, next: Date.now() + 1000 } }),
    };
    try {
      await this.script({ sess, body, api, role, engine: this, text: body.parts.map((x) => x.text).join('\n') });
    } catch (e) {
      api.fail({ name: 'UnknownError', data: { message: String(e.message || e) } });
    }
    if (ctl.aborted) assistant([], { error: { name: 'MessageAbortedError', data: { message: 'Aborted' } } });
    sess.busy = false;
    sess.ctl = null;
    this.busyWorkers.delete(sess.info.id);
    // A dropped event stream loses these (the test of the controller's watch).
    if (this.dropIdle && this.dropIdle(sess)) return;
    this.ev('session.status', { sessionID: sess.info.id, status: { type: 'idle' } });
    this.ev('session.idle', { sessionID: sess.info.id });
  }
}

const plan = (tasks, extra = {}) => `Here is the plan.\n\`\`\`json\n${JSON.stringify({ goal: 'Do the big thing', tasks, check: true, ...extra })}\n\`\`\``;

/** The usual cast: the planner answers `planText`, workers run `worker`, the checker and the summary answer at once. */
function script({ planText, worker, check, summary } = {}) {
  return async (ctx) => {
    const { role, api } = ctx;
    if (role === 'lead') return api.say(typeof planText === 'function' ? planText(ctx) : planText);
    if (role === 'worker') return worker ? worker(ctx) : api.say(`Changed: nothing. Checked: fine. Left: none. (${ctx.sess.info.metadata.node})`);
    if (role === 'check') return check ? check(ctx) : api.say('Checked: all parts fit. Fixed: nothing. Left: none.');
    if (role === 'summary') return summary ? summary(ctx) : api.say('SUMMARY: the swarm did the big thing.');
  };
}

function setup(o = {}) {
  const engine = new FakeEngine(o.script);
  engines.push(engine);
  const gate = { swarm: new Set(), stopped: new Set(), markSwarm(x) { this.swarm.add(x); }, stop(x) { this.stopped.add(x); }, resume(x) { this.stopped.delete(x); } };
  const marks = [];
  const dataDir = o.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-swarm-test-'));
  const ctl = new SwarmController({
    engine, events: engine, gate, dataDir, platform: process.platform,
    checkpoint: o.checkpoint || (async (dir, sid) => { marks.push({ dir, sid }); return true; }),
    tier: () => o.tier || 'paid', can: o.can, retryMs: o.retryMs ?? 20, reconcileMs: 5, updateMs: o.updateMs ?? 0, clock: o.clock, watchMs: o.watchMs ?? 25,
    refuseHoldMs: o.refuseHoldMs ?? 15, stallMs: o.stallMs, stallGraceMs: o.stallGraceMs,
  });
  const updates = [];
  ctl.on('update', (s) => updates.push(s));
  const start = (extra = {}) => ctl.start({ sessionId: CHAT, text: 'Do the big thing across the code', dir: DIR, where: 'project', agent: 'build', model: 'deepseek-v4.1-flash-abliterated', approval: o.approval || 'auto', limits: o.limits || {}, ...extra });
  return { engine, gate, ctl, updates, marks, dataDir, start };
}

const engines = [];
test.after(() => { for (const e of engines) drain(e); });

const finished = (ctl, id, ms) => waitFor(() => ['done', 'stopped', 'failed'].includes(ctl.get(id).phase) && ctl.get(id), ms, 'the swarm to end');
const agent = (snap, id) => snap.agents.find((a) => a.id === id);
/** Ends whatever the fake engine still runs (long waits), so the test file can exit. */
const drain = (engine) => { for (const s of engine.sessions.values()) if (s.ctl) s.ctl.abort(); };

// ---------- pure parts ----------

test('plan parsing: fenced JSON, raw JSON, trailing commas, an array of tasks; nonsense gives null', () => {
  assert.equal(parsePlan('```json\n{"tasks":[{"id":"a"}]}\n```').tasks[0].id, 'a');
  assert.equal(parsePlan('sure {"goal":"g","tasks":[{"id":"b",}],} done').tasks[0].id, 'b');
  assert.equal(parsePlan('first ```json\n{"tasks":[{"id":"old"}]}\n``` then ```json\n{"tasks":[{"id":"new"}]}\n```').tasks[0].id, 'new', 'the last block wins');
  assert.equal(parsePlan('```\n[{"id":"x","title":"t"}]\n```').tasks[0].id, 'x');
  assert.equal(parsePlan('I could not make a plan.'), null);
  assert.equal(parsePlan('```json\n{"goal":"no tasks"}\n```'), null);
});

test('plan validation: 1..maxAgents parts, unique ids, known deps, cycles cut, relative scopes only', () => {
  const v = validatePlan({
    goal: 'G',
    tasks: [
      { id: 'a', title: 'A'.repeat(90), brief: 'do a', scope: ['src/a.js', '../escape.js', 'C:\\abs.js', '/abs.js', './src//b.js', 'src\\c.js', '.'], deps: ['c', 'zzz', 'a'] },
      { id: 'a', title: 'dup', scope: [], deps: ['a'] },
      { id: 'c', title: 'C', scope: ['lib/'], deps: ['a'] },
      { id: 'check', title: 'reserved id', deps: [] },
      { id: 'e', title: 'E' },
    ],
  }, { maxAgents: 4, platform: 'win32' });
  assert.equal(v.tasks.length, 4, 'cut to maxAgents');
  const ids = v.tasks.map((t) => t.id);
  assert.equal(new Set(ids).size, 4, 'unique ids');
  assert.ok(!ids.includes('check'), 'reserved ids are renamed');
  assert.equal(v.tasks[0].title.length, 60);
  assert.deepEqual(v.tasks[0].scope, ['src/a.js', 'src/b.js', 'src/c.js', '**']);
  // a -> c accepted first; c -> a would close the cycle and is dropped; unknown and self deps are dropped.
  assert.deepEqual(v.tasks[0].deps, ['c']);
  assert.deepEqual(v.tasks[2].deps, []);
  assert.deepEqual(v.tasks[1].deps, ['a'], 'the duplicate id got a new id; its dep on the first "a" stays');
  assert.equal(v.tasks[0].kind, 'edit');
  assert.equal(v.tasks[1].kind, 'research');
  assert.equal(validatePlan({ tasks: [] }), null);
  assert.equal(validatePlan(null), null);
  const ro = validatePlan({ tasks: [{ id: 'a', scope: ['x.js'] }] }, { readOnly: true });
  assert.deepEqual(ro.tasks[0].scope, [], 'a read-only swarm changes no files');
  const fb = fallbackPlan('Fix the build\nand the tests', false);
  assert.equal(fb.tasks.length, 1);
  assert.deepEqual(fb.tasks[0].scope, ['**']);
  assert.equal(fb.tasks[0].title, 'Fix the build');
});

test('limits are clamped to what the app allows', () => {
  assert.deepEqual(clampLimits({}), { maxAgents: 8, atOnce: 4, tokenCap: 2000000, check: true, followUps: true });
  assert.deepEqual(clampLimits({ maxAgents: 99, atOnce: 0, tokenCap: 123, check: false, followUps: false }), { maxAgents: 16, atOnce: 1, tokenCap: 2000000, check: false, followUps: false });
  assert.equal(clampLimits({ tokenCap: 500000 }).tokenCap, 500000);
  assert.equal(clampLimits({ tokenCap: 10000000 }).tokenCap, 10000000);
  assert.equal(clampLimits({ atOnce: 5 }).atOnce, 5);
  assert.equal(approvalOf('always'), 'auto');
  assert.equal(approvalOf('off'), 'read');
  assert.equal(approvalOf('ask'), 'ask');
});

test('paths: relative or absolute, .., case and slashes on Windows; outside the folder is null', () => {
  const w = 'C:\\Work\\Proj';
  assert.deepEqual(relIn(w, 'c:/work/proj/SRC/A.js', 'win32'), { rel: 'SRC/A.js', key: 'src/a.js' });
  assert.deepEqual(relIn(w, 'src\\..\\lib\\b.js', 'win32'), { rel: 'lib/b.js', key: 'lib/b.js' });
  assert.equal(relIn(w, 'C:\\Work\\Other\\x.js', 'win32'), null);
  assert.equal(relIn(w, '..\\x.js', 'win32'), null);
  assert.equal(relIn(w, 'D:\\Work\\Proj\\x.js', 'win32'), null);
  assert.equal(relIn('/w/p', '/w/p/../q/x', 'linux'), null);
  assert.deepEqual(relIn('/w/p', 'a/B.js', 'linux'), { rel: 'a/B.js', key: 'a/B.js' }, 'case counts away from Windows');
  const keys = cleanScope(['src/', 'docs/*.md', 'lib/**/x.js'], 'win32');
  assert.ok(inScope('src/a/b.js', keys));
  assert.ok(inScope('docs/readme.md', keys));
  assert.ok(!inScope('docs/sub/readme.md', keys));
  assert.ok(inScope('lib/x.js', keys) && inScope('lib/a/b/x.js', keys));
  assert.ok(!inScope('srcx/a.js', keys), 'a folder is not a prefix of another name');
  const files = editFiles({ permission: 'edit', patterns: ['proj/src/a.js'], metadata: { filepath: abs('src/a.js') } }, DIR);
  assert.equal(files[0].at.rel, 'src/a.js', 'the absolute filepath wins over the worktree-relative pattern');
  const patch = editFiles({ permission: 'edit', patterns: ['a', 'b'], metadata: { filepath: 'a, b', files: [{ filePath: abs('a.js') }, { filePath: abs('b.js'), movePath: abs('c.js') }] } }, DIR);
  assert.deepEqual(patch.map((f) => f.at.rel), ['a.js', 'b.js', 'c.js']);
  assert.ok(transient({ name: 'APIError', data: { statusCode: 429, message: 'Too many' } }));
  assert.ok(transient({ name: 'APIError', data: { statusCode: 503 } }));
  assert.ok(transient({ name: 'UnknownError', data: { message: 'fetch failed' } }));
  assert.ok(!transient({ name: 'APIError', data: { statusCode: 403, message: 'swarm_stopped' } }));
  assert.ok(!transient({ name: 'MessageAbortedError', data: { message: 'Aborted' } }));
  assert.ok(!transient({ name: 'APIError', data: { statusCode: 402, message: 'out of allowance' } }));
});

// ---------- the flow ----------

test('a whole swarm: the message lands with noReply, the plan runs at most atOnce at a time in dependency order, then check and summary', async () => {
  const order = [];
  const t = setup({
    limits: { atOnce: 2 },
    script: script({
      planText: plan([
        { id: 'a', title: 'Part A', brief: 'WORK-A', scope: ['src/a.js'] },
        { id: 'b', title: 'Part B', brief: 'WORK-B', scope: ['src/b.js'] },
        { id: 'c', title: 'Part C', brief: 'WORK-C', scope: ['src/c.js'], deps: ['a'] },
        { id: 'd', title: 'Part D', brief: 'WORK-D', scope: ['src/d.js'] },
        { id: 'e', title: 'Part E', brief: 'WORK-E', scope: ['src/e.js'], deps: ['c', 'd'] },
      ]),
      worker: async ({ sess, api, text }) => {
        const node = sess.info.metadata.node;
        order.push(`start ${node}`);
        await api.wait(30);
        const r = await api.ask({ permission: 'edit', patterns: [`src/${node}.js`], metadata: { filepath: abs(`src/${node}.js`), diff: '+x' } });
        assert.equal(r.reply, 'once');
        api.tool('edit', { filePath: abs(`src/${node}.js`) });
        order.push(`end ${node}`);
        api.say(`Changed: src/${node}.js. Checked: read it back. Left: none. ${text.includes(`WORK-${node.toUpperCase()}`) ? 'BRIEF-OK' : ''}`);
      },
    }),
  });
  const first = await t.start();
  assert.equal(first.phase, 'planning');
  const noReply = t.engine.calls.find((c) => c.path === `/session/${CHAT}/prompt_async`);
  assert.equal(noReply.body.noReply, true, 'the person\'s message goes in without an answer of its own');
  assert.equal(noReply.body.parts[0].text, 'Do the big thing across the code');
  assert.equal(noReply.body.parts[0].metadata.swarm, first.id);
  assert.equal(noReply.query.directory, DIR);
  assert.equal(t.marks.length, 1, 'one checkpoint before the swarm');
  const snap = await finished(t.ctl, first.id);
  assert.equal(snap.phase, 'done', snap.error);
  assert.ok(t.engine.maxWorkers <= 2, `never more than atOnce workers: ${t.engine.maxWorkers}`);
  assert.equal(t.engine.maxWorkers, 2, 'two at once did run');
  const idx = (x) => order.indexOf(x);
  assert.ok(idx('start c') > idx('end a'), 'c waited for a');
  assert.ok(idx('start e') > idx('end c') && idx('start e') > idx('end d'), 'e waited for c and d');
  for (const id of ['a', 'b', 'c', 'd', 'e']) {
    const a = agent(snap, id);
    assert.equal(a.status, 'done', id);
    assert.match(a.report, /BRIEF-OK/, `${id} got its own brief`);
    assert.deepEqual(a.files, [`src/${id}.js`]);
  }
  // Child sessions of the task, with the swarm agents and the session rule that sends every edit to the broker.
  const made = t.engine.calls.filter((c) => c.method === 'POST' && c.path === '/session').map((c) => c.body);
  assert.equal(made.length, 7, 'planner, 5 workers, checker');
  assert.ok(made.every((b) => b.parentID === CHAT));
  assert.deepEqual(made.map((b) => b.agent), ['swarm-plan', 'swarm-worker', 'swarm-worker', 'swarm-worker', 'swarm-worker', 'swarm-worker', 'swarm-check']);
  assert.deepEqual(made[1].permission, [{ permission: 'edit', pattern: '*', action: 'ask' }]);
  assert.deepEqual(made[0].permission, [{ permission: 'edit', pattern: '*', action: 'deny' }, { permission: 'bash', pattern: '*', action: 'deny' }]);
  assert.deepEqual(made[1].model, { id: 'deepseek-v4.1-flash-abliterated', providerID: 'exyle' });
  assert.equal(made[1].metadata.swarm, first.id);
  assert.equal(t.gate.swarm.size, 7, 'every swarm session is marked for the model gate');
  assert.ok(!t.gate.swarm.has(CHAT), 'the task itself is not');
  // Check got every report and the files; the summary went into the task itself as a hidden part.
  const checkPrompt = t.engine.calls.find((c) => c.path.endsWith('/prompt_async') && c.body.agent === 'swarm-check');
  assert.match(checkPrompt.body.parts[0].text, /Part "Part A" \(done\), changed src\/a\.js/);
  assert.match(checkPrompt.body.parts[0].text, /Files changed: .*src\/e\.js/);
  const summary = t.engine.calls.filter((c) => c.path === `/session/${CHAT}/prompt_async` && !c.body.noReply);
  assert.equal(summary.length, 1);
  assert.equal(summary[0].body.parts[0].synthetic, true);
  assert.match(summary[0].body.parts[0].text, /<swarm-reports>[\s\S]*5 of 5 parts done[\s\S]*Checked: all parts fit/);
  assert.equal(summary[0].body.agent, 'swarm-plan', 'the summary runs read-only');
  assert.equal(agent(snap, 'summary').report, 'SUMMARY: the swarm did the big thing.');
  assert.equal(agent(snap, 'check').status, 'done');
  assert.equal(t.marks.length, 2, 'and one more checkpoint before the hidden summary message');
  assert.equal(snap.counts.done, 5);
  assert.ok(snap.tokens.total > 0 && snap.tokens.total === snap.agents.reduce((n, a) => n + a.tokens, 0));
  assert.ok(t.engine.replies.every((r) => r.reply !== 'always'), 'never "always"');
  // Snapshot saved.
  const file = JSON.parse(fs.readFileSync(path.join(t.dataDir, `${first.id}.json`), 'utf8'));
  assert.equal(file.snapshot.phase, 'done');
  assert.deepEqual(t.ctl.list(CHAT).map((s) => s.id), [first.id]);
});

test('a plan that is not JSON gets one "reply with only the JSON" retry, then one worker takes the whole task', async () => {
  let asks = 0;
  const t = setup({ script: script({ planText: ({ text }) => { asks++; return asks === 1 ? 'I think we should split it.' : 'Still not JSON, sorry.'; } }) });
  const s = await t.start();
  const snap = await finished(t.ctl, s.id);
  assert.equal(asks, 2);
  const planPrompts = t.engine.calls.filter((c) => c.path.endsWith('/prompt_async') && c.body.agent === 'swarm-plan' && !c.path.includes(CHAT));
  assert.match(planPrompts[1].body.parts[0].text, /Reply with only the JSON plan/);
  const workers = snap.agents.filter((a) => a.role === 'worker');
  assert.equal(workers.length, 1);
  assert.deepEqual(workers[0].scope, ['**']);
  assert.equal(workers[0].status, 'done');
  assert.equal(snap.phase, 'done');
  // The retry answered properly: parsed.
  let n = 0;
  const t2 = setup({ script: script({ planText: () => (++n === 1 ? 'thinking...' : plan([{ id: 'x', title: 'X' }, { id: 'y', title: 'Y' }])) }) });
  const s2 = await t2.start();
  const snap2 = await finished(t2.ctl, s2.id);
  assert.deepEqual(snap2.agents.filter((a) => a.role === 'worker').map((a) => a.id), ['x', 'y']);
});

test('"Ask first": the swarm waits in review until approved; cancel stops it before any worker', async () => {
  const t = setup({ approval: 'ask', script: script({ planText: plan([{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }]) }) });
  const s = await t.start();
  await waitFor(() => t.ctl.get(s.id).phase === 'review', 4000, 'review');
  await sleep(40);
  assert.ok(!t.engine.calls.some((c) => c.body && c.body.agent === 'swarm-worker'), 'no worker before the yes');
  const r = t.ctl.get(s.id);
  assert.deepEqual(r.agents.filter((a) => a.role === 'worker').map((a) => a.status), ['queued', 'queued']);
  assert.equal(r.goal, 'Do the big thing');
  assert.throws(() => t.ctl.approve('swm_nope'), /No such swarm/);
  t.ctl.approve(s.id);
  const snap = await finished(t.ctl, s.id);
  assert.equal(snap.phase, 'done');

  const t2 = setup({ approval: 'ask', script: script({ planText: plan([{ id: 'a', title: 'A' }]) }) });
  const s2 = await t2.start();
  await waitFor(() => t2.ctl.get(s2.id).phase === 'review', 4000, 'review');
  const c = await t2.ctl.cancel(s2.id);
  assert.equal(c.phase, 'stopped');
  assert.equal(c.reason, 'cancelled');
  assert.equal(agent(c, 'a').status, 'skipped');
  assert.ok(!t2.engine.calls.some((x) => x.body && x.body.agent === 'swarm-worker'));
  assert.throws(() => t2.ctl.approve(s2.id), /not waiting/);
});

test('stop all: every running session is aborted, the queue emptied, the gate told, and nothing is left busy', async () => {
  const t = setup({
    limits: { atOnce: 3 },
    script: script({
      planText: plan([1, 2, 3, 4, 5].map((i) => ({ id: `w${i}`, title: `W${i}`, scope: [`f${i}.js`] }))),
      worker: async ({ api }) => {
        // Waits on the person: a command in "Ask first"... here a long job that only an abort ends.
        await api.wait(60000);
      },
    }),
  });
  const s = await t.start();
  await waitFor(() => t.engine.busyWorkers.size === 3, 4000, 'three busy workers');
  const busySessions = [...t.engine.busyWorkers];
  const snap = await t.ctl.stop(s.id);
  assert.equal(snap.phase, 'stopped');
  assert.equal(snap.reason, 'stopped');
  assert.deepEqual(snap.stuck, []);
  const st = await t.engine.request('GET', '/session/status');
  assert.deepEqual(Object.keys(st), [], 'GET /session/status: nothing busy');
  for (const x of busySessions) {
    assert.ok(t.engine.calls.some((c) => c.path === `/session/${x}/abort`), `aborted ${x}`);
    assert.ok(t.gate.stopped.has(x), `gate stops ${x}`);
  }
  assert.ok(!t.gate.stopped.has(CHAT), 'the person\'s own task is never stopped at the gate');
  assert.deepEqual(snap.agents.filter((a) => a.role === 'worker').map((a) => a.status).sort(), ['skipped', 'skipped', 'stopped', 'stopped', 'stopped']);
  assert.equal(agent(snap, 'summary').status, 'skipped');
  await sleep(60);
  assert.ok(!t.engine.calls.some((c) => c.path === `/session/${CHAT}/prompt_async` && !c.body.noReply), 'no summary after Stop all');
  assert.equal(t.ctl.get(s.id).phase, 'stopped', 'and it stays stopped');
  assert.deepEqual(agent(t.ctl.get(s.id), 'w4').status, 'skipped', 'the queue is empty');
});

test('stop one agent: its dependents are skipped, the rest finish and are summarised', async () => {
  const t = setup({
    limits: { atOnce: 3 },
    script: script({
      planText: plan([
        { id: 'slow', title: 'Slow', scope: ['s.js'] },
        { id: 'after', title: 'After slow', scope: ['t.js'], deps: ['slow'] },
        { id: 'later', title: 'After after', scope: ['u.js'], deps: ['after'] },
        { id: 'free', title: 'Free', scope: ['v.js'] },
      ]),
      worker: async ({ sess, api }) => {
        if (sess.info.metadata.node === 'slow') await api.wait(60000);
        else await api.wait(10);
        if (!api.aborted()) api.say('Changed: x. Checked: y. Left: none.');
      },
    }),
  });
  const s = await t.start();
  await waitFor(() => { const x = agent(t.ctl.get(s.id), 'slow'); return x && x.status === 'running' && x.sessionId; }, 4000, 'slow running');
  const slowSid = agent(t.ctl.get(s.id), 'slow').sessionId;
  await waitFor(() => t.engine.sessions.get(slowSid).busy, 4000, 'slow busy');
  await t.ctl.stopAgent(s.id, 'slow');
  assert.ok(t.gate.stopped.has(slowSid));
  const snap = await finished(t.ctl, s.id);
  assert.equal(agent(snap, 'slow').status, 'stopped');
  assert.equal(agent(snap, 'after').status, 'skipped');
  assert.equal(agent(snap, 'later').status, 'skipped');
  assert.match(agent(snap, 'later').error, /did not finish/);
  assert.equal(agent(snap, 'free').status, 'done');
  assert.equal(snap.phase, 'done');
  const summary = t.engine.calls.find((c) => c.path === `/session/${CHAT}/prompt_async` && !c.body.noReply);
  assert.match(summary.body.parts[0].text, /1 of 4 parts done/);
});

test('the token cap stops the agents and the summary says what got done', async () => {
  const t = setup({
    limits: { atOnce: 2, tokenCap: 500000 },
    script: script({
      planText: plan([{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }, { id: 'c', title: 'C' }]),
      worker: async ({ api, sess }) => {
        await api.wait(10);
        if (sess.info.metadata.node === 'a') return api.say('Changed: a. Checked: ok. Left: none.', { tokens: { input: 1000, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } });
        // b burns through the cap in steps, then would go on for a long time.
        for (let i = 0; i < 10 && !api.aborted(); i++) {
          api.tool('read', { filePath: abs('x.js') });
          sess.messages[sess.messages.length - 1].info.tokens = { input: 150000, output: 1000, reasoning: 0, cache: { read: 0, write: 0 } };
          t.engine.ev('message.updated', { info: sess.messages[sess.messages.length - 1].info });
          await api.wait(20);
        }
        await api.wait(60000);
      },
    }),
  });
  const s = await t.start();
  const snap = await finished(t.ctl, s.id, 6000);
  assert.equal(snap.phase, 'stopped');
  assert.equal(snap.reason, 'token cap');
  assert.ok(snap.tokens.total >= 500000);
  assert.ok(snap.tokenWarn);
  assert.equal(agent(snap, 'b').status, 'stopped');
  assert.ok(['skipped', 'stopped', 'done'].includes(agent(snap, 'c').status));
  const summary = t.engine.calls.find((c) => c.path === `/session/${CHAT}/prompt_async` && !c.body.noReply);
  assert.ok(summary, 'the summary still ran');
  assert.match(summary.body.parts[0].text, /token cap/);
  assert.equal(agent(snap, 'summary').status, 'done');
  assert.deepEqual(Object.keys(await t.engine.request('GET', '/session/status')), []);
});

test('429 and 5xx get one more try, never more than atOnce at a time; a second failure fails the part and skips its dependents', async () => {
  const tries = {};
  const t = setup({
    limits: { atOnce: 2, followUps: false },
    script: script({
      planText: plan([
        { id: 'r429', title: 'Rate limited once' },
        { id: 'r503', title: 'Server error once' },
        { id: 'bad', title: 'Fails twice' },
        { id: 'needsbad', title: 'Needs bad', deps: ['bad'] },
        { id: 'ok', title: 'Fine' },
      ]),
      worker: async ({ sess, api }) => {
        const node = sess.info.metadata.node;
        tries[node] = (tries[node] || 0) + 1;
        await api.wait(15);
        if (node === 'r429' && tries[node] === 1) return api.fail({ name: 'APIError', data: { statusCode: 429, message: 'This account can run 6 requests at the same time.', isRetryable: true } });
        if (node === 'r503' && tries[node] === 1) return api.fail({ name: 'APIError', data: { statusCode: 503, message: 'Service unavailable' } });
        if (node === 'bad') return api.fail({ name: 'APIError', data: { statusCode: 502, message: 'Bad gateway' } });
        api.say(`Changed: ${node}. Checked: ok. Left: none.`);
      },
    }),
  });
  const s = await t.start();
  const snap = await finished(t.ctl, s.id);
  assert.ok(t.engine.maxWorkers <= 2, `atOnce held under retries (${t.engine.maxWorkers})`);
  assert.deepEqual(tries, { r429: 2, r503: 2, bad: 2, ok: 1 });
  assert.equal(agent(snap, 'r429').status, 'done');
  assert.equal(agent(snap, 'r429').retries, 1);
  assert.equal(agent(snap, 'r503').status, 'done');
  assert.equal(agent(snap, 'bad').status, 'failed');
  assert.match(agent(snap, 'bad').error, /Bad gateway/);
  assert.equal(agent(snap, 'needsbad').status, 'skipped');
  assert.equal(agent(snap, 'ok').status, 'done');
  assert.equal(snap.atOnceNow, 1, 'a 429 lowers "at once" by one for the rest of the swarm');
  // The retry went to the same session, which goes on from where it was.
  const r429 = agent(snap, 'r429').sessionId;
  const prompts = t.engine.calls.filter((c) => c.path === `/session/${r429}/prompt_async`);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].body.parts[0].text, /Go on with your part/);
  assert.equal(snap.phase, 'done');
});

test('the approval broker: own files once, others refused with a note, locks between running agents, commands to the person, never always', async () => {
  const seen = {};
  const t = setup({
    approval: 'ask',
    limits: { atOnce: 3 },
    script: script({
      planText: plan([
        { id: 'a', title: 'Front end', scope: ['web/'] },
        { id: 'b', title: 'Back end', scope: ['api/', 'shared/types.ts'] },
        { id: 'c', title: 'Types', scope: ['shared/'] },
      ]),
      worker: async ({ sess, api }) => {
        const node = sess.info.metadata.node;
        const edit = (rel) => api.ask({ permission: 'edit', patterns: [rel], metadata: { filepath: abs(rel), diff: '+1' } });
        if (node === 'a') {
          seen.aOwn = await edit('web/App.tsx');
          seen.aCase = await edit(process.platform === 'win32' ? 'WEB/index.TS' : 'web/index.ts');
          seen.aOther = await edit('api/server.js');
          seen.aOutside = await api.ask({ permission: 'edit', patterns: ['../x.js'], metadata: { filepath: path.join(DIR, '..', 'x.js') } });
          seen.aCmd = await api.ask({ permission: 'bash', patterns: ['npm test'], metadata: { command: 'npm test' } });
          return api.say('Changed: web/App.tsx. Checked: ok. Left: none.');
        }
        if (node === 'b') {
          seen.bTypes = await edit('shared/types.ts');
          await api.wait(150); // holds shared/types.ts while c tries it
          return api.say('Changed: shared/types.ts. Checked: ok. Left: none.');
        }
        await api.wait(40);
        seen.cTypes = await edit('shared/types.ts');
        return api.say('Changed: nothing. Checked: ok. Left: types change needed from Back end.');
      },
    }),
  });
  const s = await t.start();
  await waitFor(() => t.ctl.get(s.id).phase === 'review', 4000, 'review');
  t.ctl.approve(s.id);
  // a's command reaches the person: agent waiting, request in the snapshot.
  const waiting = await waitFor(() => { const x = t.ctl.get(s.id); return agent(x, 'a').status === 'waiting' && x; }, 4000, 'a waiting');
  const req = agent(waiting, 'a').permission;
  assert.equal(req.permission, 'bash');
  assert.equal(req.command, 'npm test');
  assert.equal(req.title, 'Run: npm test');
  assert.equal(waiting.waiting, 1);
  await t.ctl.answer(s.id, req.id, 'once');
  await assert.rejects(t.ctl.answer(s.id, req.id, 'once'), /already answered/);
  const snap = await finished(t.ctl, s.id);
  assert.equal(seen.aOwn.reply, 'once', 'its own file');
  assert.equal(seen.aCase.reply, 'once', 'its own file, whatever the case on Windows');
  assert.equal(seen.aOther.reply, 'reject');
  assert.match(seen.aOther.message, /That file belongs to Back end; note what you need in your report\./);
  assert.equal(seen.aOutside.reply, 'reject');
  assert.match(seen.aOutside.message, /inside the project folder/);
  assert.equal(seen.aCmd.reply, 'once', 'the person allowed the command');
  assert.equal(seen.bTypes.reply, 'once');
  assert.equal(seen.cTypes.reply, 'reject', 'b holds the file while it runs');
  assert.match(seen.cTypes.message, /belongs to Back end/);
  assert.ok(t.engine.replies.every((r) => r.reply !== 'always'), 'never "always"');
  assert.deepEqual(agent(snap, 'a').outside.sort(), ['api/server.js', path.join(DIR, '..', 'x.js')].sort(), 'what it was refused, for the check and the viewer');
  assert.deepEqual(snap.conflicts, [{ file: 'shared/types.ts', agents: ['b', 'c'] }]);
  const check = t.engine.calls.find((c) => c.body && c.body.agent === 'swarm-check' && c.path.endsWith('/prompt_async'));
  assert.match(check.body.parts[0].text, /Files more than one part wanted: shared\/types\.ts: Back end, Types/);
  assert.ok(t.ctl.hides({ type: 'permission.asked', properties: { sessionID: agent(snap, 'a').sessionId } }), 'workers\' requests are kept from the window');
  assert.ok(t.ctl.hides({ type: 'message.part.delta', properties: { sessionID: agent(snap, 'b').sessionId } }));
  assert.ok(!t.ctl.hides({ type: 'permission.asked', properties: { sessionID: CHAT } }), 'the task\'s own are not');
  assert.ok(!t.ctl.hides({ type: 'message.updated', properties: { info: { sessionID: agent(snap, 'a').sessionId } } }));
});

test('approval modes: "Don\'t ask" allows commands itself; "allow commands" answers what waits; Read only refuses edits; a refusal waits for the person\'s open answer', async () => {
  // Don't ask: commands allowed once without the person; edits still by scope.
  const auto = {};
  const t = setup({
    approval: 'auto',
    script: script({
      planText: plan([{ id: 'a', title: 'A', scope: ['a.js'] }]),
      worker: async ({ api }) => {
        auto.cmd = await api.ask({ permission: 'bash', patterns: ['rm -rf build'], metadata: { command: 'rm -rf build' } });
        auto.edit = await api.ask({ permission: 'edit', patterns: ['b.js'], metadata: { filepath: abs('b.js') } });
        api.say('Changed: nothing. Checked: ok. Left: b.js.');
      },
    }),
  });
  const s = await t.start();
  await finished(t.ctl, s.id);
  assert.equal(auto.cmd.reply, 'once');
  assert.equal(auto.edit.reply, 'reject');

  // Ask first + "allow commands for this swarm".
  const ask = {};
  const t2 = setup({
    approval: 'ask',
    script: script({
      planText: plan([{ id: 'a', title: 'A', scope: ['a.js'] }]),
      worker: async ({ api }) => {
        ask.first = await api.ask({ permission: 'bash', patterns: ['npm run build'], metadata: { command: 'npm run build' } });
        ask.second = await api.ask({ permission: 'bash', patterns: ['npm test'], metadata: { command: 'npm test' } });
        api.say('Changed: nothing. Checked: ok. Left: none.');
      },
    }),
  });
  const s2 = await t2.start();
  await waitFor(() => t2.ctl.get(s2.id).phase === 'review', 4000, 'review');
  t2.ctl.approve(s2.id);
  await waitFor(() => agent(t2.ctl.get(s2.id), 'a').status === 'waiting', 4000, 'waiting');
  const after = await t2.ctl.allowCommands(s2.id, true);
  assert.equal(after.allowCommands, true);
  await finished(t2.ctl, s2.id);
  assert.equal(ask.first.reply, 'once');
  assert.equal(ask.second.reply, 'once', 'the next command did not wait for the person');

  // Read only: edits refused; the plan has no scopes.
  const ro = {};
  const t3 = setup({
    approval: 'read',
    script: script({
      planText: plan([{ id: 'a', title: 'A', scope: ['a.js'] }]),
      worker: async ({ api }) => {
        ro.edit = await api.ask({ permission: 'edit', patterns: ['a.js'], metadata: { filepath: abs('a.js') } });
        api.say('Changed: nothing. Checked: ok. Left: none.');
      },
    }),
  });
  const s3 = await t3.start();
  const snap3 = await finished(t3.ctl, s3.id);
  assert.equal(ro.edit.reply, 'reject');
  assert.deepEqual(agent(snap3, 'a').scope, []);
  assert.equal(agent(snap3, 'check').status, 'skipped');
  const made = t3.engine.calls.find((c) => c.method === 'POST' && c.path === '/session' && c.body.agent === 'swarm-worker');
  assert.deepEqual(made.body.permission, [{ permission: 'edit', pattern: '*', action: 'deny' }, { permission: 'bash', pattern: '*', action: 'deny' }]);

  // A refusal while the person still has a request of the same session open waits for that answer, so the
  // engine's sweep does not cut the person's request (and the agent's turn) short.
  const held = {};
  const t4 = setup({
    approval: 'ask',
    script: script({
      planText: plan([{ id: 'a', title: 'A', scope: ['a.js'] }]),
      worker: async ({ api }) => {
        const cmd = api.ask({ permission: 'bash', patterns: ['make'], metadata: { command: 'make' } });
        await api.wait(10);
        const edit = api.ask({ permission: 'edit', patterns: ['zzz.js'], metadata: { filepath: abs('zzz.js') } });
        [held.cmd, held.edit] = await Promise.all([cmd, edit]);
        api.say('Changed: nothing. Checked: ok. Left: zzz.js.');
      },
    }),
  });
  const s4 = await t4.start();
  await waitFor(() => t4.ctl.get(s4.id).phase === 'review', 4000, 'review');
  t4.ctl.approve(s4.id);
  const w = await waitFor(() => { const x = t4.ctl.get(s4.id); return agent(x, 'a').status === 'waiting' && t4.engine.perms.size === 2 && x; }, 4000, 'both open');
  await sleep(30);
  assert.equal(t4.engine.perms.size, 2, 'the refusal is held while the person decides');
  await t4.ctl.answer(s4.id, agent(w, 'a').permission.id, 'once');
  await finished(t4.ctl, s4.id);
  assert.equal(held.cmd.reply, 'once');
  assert.equal(held.edit.reply, 'reject');
  assert.ok(!held.edit.swept && !held.cmd.swept, 'nothing was swept');
  assert.match(held.edit.message, /not one of your files/);
});

test('a worker cut short without a report is asked once for it', async () => {
  let turns = 0;
  const t = setup({
    script: script({
      planText: plan([{ id: 'a', title: 'A', scope: ['a.js'] }]),
      worker: async ({ api, text }) => {
        turns++;
        if (turns === 1) return api.tool('read', { filePath: abs('a.js') });
        assert.match(text, /End your part now with your report/);
        api.say('Changed: a.js. Checked: ok. Left: none.');
      },
    }),
  });
  const s = await t.start();
  const snap = await finished(t.ctl, s.id);
  assert.equal(turns, 2);
  assert.match(agent(snap, 'a').report, /Changed: a\.js/);
});

test('persistence: a swarm left running is "stopped (app closed)" at the next start; quit stops every swarm', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-swarm-persist-'));
  const t = setup({
    dataDir,
    script: script({ planText: plan([{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }]), worker: async ({ api }) => api.wait(60000) }),
  });
  const s = await t.start();
  await waitFor(() => t.engine.busyWorkers.size === 2, 4000, 'busy');
  // The app goes away without a word (a crash): the file still says running.
  const raw = JSON.parse(fs.readFileSync(path.join(dataDir, `${s.id}.json`), 'utf8'));
  assert.equal(raw.snapshot.phase, 'running');
  const again = new SwarmController({ engine: new FakeEngine(script({})), dataDir });
  const back = again.get(s.id);
  assert.equal(back.phase, 'stopped');
  assert.equal(back.reason, 'app closed');
  assert.deepEqual(back.agents.filter((a) => a.role === 'worker').map((a) => a.status), ['stopped', 'stopped']);
  assert.deepEqual(back.counts, { queued: 0, running: 0, waiting: 0, done: 0, failed: 0, stopped: 2, skipped: 0 });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, `${s.id}.json`), 'utf8')).snapshot.reason, 'app closed', 'and written back');
  assert.equal(again.list(CHAT)[0].id, s.id);
  await assert.rejects(again.stop(s.id), /has ended/);

  // Quit: every working swarm stops, without asking the engine anything (it is going away).
  const before = t.engine.calls.length;
  await t.ctl.closeAll('app closed', { engine: false });
  const snap = t.ctl.get(s.id);
  assert.equal(snap.phase, 'stopped');
  assert.equal(snap.reason, 'app closed');
  assert.ok(!t.engine.calls.slice(before).some((c) => /\/abort$/.test(c.path)), 'no engine calls on quit');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, `${s.id}.json`), 'utf8')).snapshot.reason, 'app closed');
  for (const w of snap.agents.filter((a) => a.role === 'worker')) assert.ok(t.gate.stopped.has(w.sessionId), 'their model calls are refused');
  drain(t.engine);
  // With the engine still up (sign-out, restart through closeAll), the sessions are aborted.
  const t2 = setup({ script: script({ planText: plan([{ id: 'a', title: 'A' }]), worker: async ({ api }) => api.wait(60000) }) });
  const s2 = await t2.start();
  await waitFor(() => t2.engine.busyWorkers.size === 1, 4000, 'busy');
  await t2.ctl.closeAll('engine restarted');
  assert.equal(t2.ctl.get(s2.id).reason, 'engine restarted');
  assert.deepEqual(Object.keys(await t2.engine.request('GET', '/session/status')), []);
});

test('guards: free plans, linked models, a second swarm in the same task, no folder', async () => {
  const t = setup({ tier: 'free', script: script({ planText: plan([{ id: 'a', title: 'A' }]) }) });
  await assert.rejects(t.start(), /Swarm needs a paid plan\./);
  const t2 = setup({ script: script({ planText: plan([{ id: 'a', title: 'A' }]), worker: async ({ api }) => api.wait(60000) }) });
  await assert.rejects(t2.start({ model: 'linked:abc' }), /Exyle models only/);
  await assert.rejects(t2.start({ sessionId: 'ses_lkabcdef12' }), /Exyle task/);
  await assert.rejects(t2.start({ text: '   ' }), /Describe the task/);
  await assert.rejects(t2.start({ dir: '' }), /Open a folder/);
  const s = await t2.start();
  await assert.rejects(t2.start(), /already working in this task/);
  await t2.ctl.stop(s.id);
  const unlimited = setup({ tier: 'unlimited', script: script({ planText: plan([{ id: 'a', title: 'A' }]) }) });
  const u = await unlimited.start();
  assert.equal((await finished(unlimited.ctl, u.id)).phase, 'done');
});

test('updates: at most one per 100 ms per swarm, phase changes included, and the last one shows the end', async () => {
  const t = setup({
    updateMs: 100,
    limits: { atOnce: 4 },
    script: script({
      planText: plan([1, 2, 3, 4, 5, 6].map((i) => ({ id: `w${i}`, title: `W${i}`, scope: [`f${i}.js`] }))),
      worker: async ({ sess, api }) => {
        // A busy agent: tool steps, an edit, many events close together. 30 ms steps keep the run past 300 ms on every
        // system (Windows rounds a 3 ms timer up to about 15 ms, macOS and Linux do not, and the run ended in one window).
        const node = sess.info.metadata.node;
        for (let i = 0; i < 5; i++) {
          api.tool('read', { filePath: abs(`f${node.slice(1)}.js`) });
          await api.wait(30);
        }
        await api.ask({ permission: 'edit', patterns: [`f${node.slice(1)}.js`], metadata: { filepath: abs(`f${node.slice(1)}.js`) } });
        api.say('Changed: one file. Checked: ok. Left: none.');
      },
    }),
  });
  const times = [];
  t.ctl.on('update', () => times.push(performance.now()));
  const s = await t.start();
  await finished(t.ctl, s.id);
  await sleep(150);
  assert.ok(times.length >= 3, `updates went out (${times.length})`);
  const gaps = times.slice(1).map((x, i) => x - times[i]);
  assert.ok(gaps.every((g) => g >= 95), `never two within 100 ms: ${gaps.map((g) => Math.round(g)).join(', ')}`);
  const last = t.updates[t.updates.length - 1];
  assert.equal(last.phase, 'done');
  assert.equal(last.counts.done, 6);
  const updates = [];
  const t2 = setup({ updateMs: 100, script: script({ planText: plan([{ id: 'a', title: 'A' }]), worker: async ({ api }) => api.wait(60000) }) });
  t2.ctl.on('update', (x) => updates.push(x));
  const s2 = await t2.start();
  await waitFor(() => t2.engine.busyWorkers.size === 1, 4000, 'busy');
  const sw = t2.ctl.swarms.get(s2.id);
  await sleep(250); // quiet: the last coalesced update is out
  const before = updates.length;
  for (let i = 0; i < 50; i++) t2.ctl.emitSoon(sw);
  assert.equal(updates.length - before, 1, 'the first goes out at once');
  for (let i = 0; i < 50; i++) t2.ctl.emitSoon(sw);
  assert.equal(updates.length - before, 1, 'the rest wait');
  await sleep(130);
  assert.equal(updates.length - before, 2, 'and go out together, 100 ms later');
  await t2.ctl.stop(s2.id);
  await sleep(120);
  assert.equal(updates[updates.length - 1].phase, 'stopped');
});

test('swarm-ipc: the window\'s calls, the account kind, and what ends every swarm (quit, restart, sign-out, crash)', async () => {
  const { registerSwarm, tierOf, gateTierOf } = require('../src/main/swarm-ipc');
  assert.equal(gateTierOf({ plan: 'free', extra_credits: 120 }), 'paid', 'bought allowance: the gateway\'s paid limits');
  assert.equal(tierOf({ plan: 'free', extra_credits: 120 }), 'free', 'but Swarm needs a plan');
  assert.equal(gateTierOf({ plan: 'free', extra_credits: 0 }), 'free');
  assert.equal(gateTierOf({ plan: 'pro', plan_status: 'trialing' }), 'paid');
  assert.equal(gateTierOf(null), 'unknown');
  assert.equal(tierOf({ plan: 'pro', plan_status: 'active' }), 'paid');
  assert.equal(tierOf({ plan: 'starter', plan_status: 'past_due' }), 'paid');
  assert.equal(tierOf({ plan: 'free' }), 'free');
  assert.equal(tierOf({ plan: 'pro', plan_status: 'canceled' }), 'free');
  assert.equal(tierOf({ plan: 'free', unlimited: true }), 'unlimited');
  assert.equal(tierOf(null), 'unknown');

  const CHATS = path.join(DIR, '..', 'chats');
  const wire = ({ me, control = 'ask', worker = async ({ api }) => api.wait(60000) }) => {
    const engine = new FakeEngine(script({ planText: plan([{ id: 'a', title: 'A', scope: ['a.js'] }]), worker }));
    engines.push(engine);
    engine.status = 'ready';
    const tiers = [];
    engine.gate = { setTier: (x) => tiers.push(x), markSwarm() {}, stop() {} };
    const app = new EventEmitter();
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-swarm-ipc-'));
    app.getPath = () => userData;
    const seenByMain = [];
    // main's own before-quit (stops the engine) was there first: Swarm's must still run before it.
    app.on('before-quit', () => seenByMain.push(ctl ? ctl.list().map((x) => `${x.phase}/${x.reason}`) : null));
    const handlers = new Map();
    const sent = [];
    const st = { other: false, apiKey: 'sk-x', control };
    let ctl = null;
    ({ controller: ctl } = registerSwarm({
      app, ipcMain: { handle: (n, fn) => handlers.set(n, fn) }, engine,
      settings: { get: (k) => ({ control: st.control, agent: 'build', model: 'exyle' })[k], apiKey: () => st.apiKey },
      send: (ch, p) => sent.push({ ch, p }), checkpoints: null, gateway: async () => me,
      dirFor: (w) => (w === 'chat' ? CHATS : DIR), project: () => DIR, chatsDir: () => CHATS, onOther: () => st.other,
    }));
    const call = (n, ...a) => Promise.resolve(handlers.get(n)({}, ...a));
    return { engine, app, handlers, sent, st, ctl, call, tiers, seenByMain, userData };
  };

  const w = wire({ me: { plan: 'pro', plan_status: 'active' } });
  assert.deepEqual([...w.handlers.keys()].sort(), ['swarm:allowCommands', 'swarm:answer', 'swarm:approve', 'swarm:cancel', 'swarm:detail', 'swarm:get', 'swarm:list', 'swarm:resume', 'swarm:retry', 'swarm:start', 'swarm:stop', 'swarm:stopAgent', 'swarm:tell']);
  w.st.other = true;
  await assert.rejects(w.call('swarm:start', { sessionId: CHAT, text: 'x' }), /This computer/);
  w.st.other = false;
  w.st.control = 'off';
  const ro = await w.call('swarm:start', { sessionId: CHAT, text: 'Look around', where: 'project', approval: 'auto' });
  assert.equal(ro.approval, 'read', 'Read only in the app keeps a swarm read only');
  assert.deepEqual(w.tiers, ['paid'], 'the gate learns the account kind');
  await waitFor(() => w.sent.some((x) => x.ch === 'swarm:update' && x.p.swarmId === ro.id && x.p.snapshot.phase === 'running'), 4000, 'an update');
  assert.ok(w.sent.every((x) => x.ch === 'swarm:update' && x.p.snapshot && x.p.snapshot.id === x.p.swarmId));
  w.app.emit('before-quit');
  assert.deepEqual(w.seenByMain, [[`stopped/app closed`]], 'stopped before main stops the engine');
  assert.ok(fs.readdirSync(path.join(w.userData, 'swarms')).some((n) => n === `${ro.id}.json`), 'saved under userData/swarms');

  // The engine stopping ends every swarm: a restart, a sign-out, a crash.
  w.st.control = 'ask';
  for (const [status, apiKey, reason] of [['stopped', 'sk-x', 'engine restarted'], ['stopped', '', 'signed out'], ['crashed', 'sk-x', 'engine stopped']]) {
    w.engine.emit('status', { status: 'ready' });
    const s = await w.call('swarm:start', { sessionId: CHAT, text: `Run ${reason}`, where: 'project' });
    assert.equal(s.approval, 'ask', 'the app\'s mode when the window names none');
    w.st.apiKey = apiKey;
    w.engine.status = status;
    w.engine.emit('status', { status });
    assert.equal(w.ctl.get(s.id).reason, reason);
    await assert.rejects(w.call('swarm:start', { sessionId: CHAT, text: 'again', where: 'project' }), /not running/);
    w.engine.status = 'ready';
    w.st.apiKey = 'sk-x';
  }
  assert.equal((await w.call('swarm:list', CHAT)).length, 4);
  assert.equal(await w.call('swarm:get', 'swm_nope'), null);

  const free = wire({ me: { plan: 'free' } });
  await assert.rejects(free.call('swarm:start', { sessionId: CHAT, text: 'Do it', where: 'project' }), /Swarm needs a paid plan\./);
  assert.deepEqual(free.tiers, ['free']);

  // The window's answers: "Always allow" goes to the engine as once, never as always.
  const said = {};
  const ask = wire({ me: { plan: 'pro', plan_status: 'active' }, worker: async ({ api }) => {
    said.first = await api.ask({ permission: 'bash', patterns: ['npm test'], metadata: { command: 'npm test' } });
    said.second = await api.ask({ permission: 'bash', patterns: ['npm run lint'], metadata: { command: 'npm run lint' } });
    api.say('Changed: nothing. Checked: ok. Left: none.');
  } });
  const s = await ask.call('swarm:start', { sessionId: CHAT, text: 'Test it', where: 'project' });
  await waitFor(() => ask.ctl.get(s.id).phase === 'review', 4000, 'review');
  await ask.call('swarm:approve', s.id);
  let pend = await waitFor(() => agent(ask.ctl.get(s.id), 'a').permission, 4000, 'a question');
  await ask.call('swarm:answer', s.id, pend.id, 'always');
  pend = await waitFor(() => { const p = agent(ask.ctl.get(s.id), 'a').permission; return p && p.id !== pend.id && p; }, 4000, 'the second question');
  await ask.call('swarm:answer', s.id, pend.id, 'whatever');
  await finished(ask.ctl, s.id);
  assert.equal(said.first.reply, 'once');
  assert.equal(said.second.reply, 'reject');
  assert.ok(ask.engine.replies.every((r) => r.reply !== 'always'));
  for (const x of [w, free, ask]) drain(x.engine);
});

test('an edit the engine let through without asking (an earlier "Always allow") is still noted: outside its part, and a conflict', async () => {
  const t = setup({
    limits: { atOnce: 2 },
    script: script({
      planText: plan([{ id: 'a', title: 'Front', scope: ['web/'] }, { id: 'b', title: 'Back', scope: ['api/'] }]),
      worker: async ({ sess, api }) => {
        const node = sess.info.metadata.node;
        await api.wait(10);
        // No question: the tool part simply shows the finished write.
        if (node === 'a') api.tool('write', { filePath: abs('api/routes.js'), content: 'x' });
        else api.tool('write', { filePath: abs('api/routes.js'), content: 'y' });
        api.say('Changed: api/routes.js. Checked: ok. Left: none.');
      },
    }),
  });
  const s = await t.start();
  const snap = await finished(t.ctl, s.id);
  assert.deepEqual(agent(snap, 'a').outside, ['api/routes.js']);
  assert.ok(agent(snap, 'a').activity.some((x) => /Changed api\/routes\.js, which is not one of its files/.test(x.text)));
  assert.deepEqual(agent(snap, 'b').outside, [], 'its own file');
  assert.equal(snap.conflicts.length, 1);
  assert.equal(snap.conflicts[0].file, 'api/routes.js');
  assert.deepEqual([...snap.conflicts[0].agents].sort(), ['a', 'b'], 'both changed it, neither waited for the other');
  const check = t.engine.calls.find((c) => c.body && c.body.agent === 'swarm-check' && c.path.endsWith('/prompt_async'));
  assert.match(check.body.parts[0].text, /Part "Front" \(done\), changed api\/routes\.js, tried files outside its part: api\/routes\.js/);
});

test('the engine waiting out the account\'s limits lowers "at once" by one per agent; other waits do not', async () => {
  const t = setup({
    limits: { atOnce: 3 },
    script: script({
      planText: plan([{ id: 'x', title: 'X' }, { id: 'y', title: 'Y' }, { id: 'z', title: 'Z' }]),
      worker: async ({ sess, api }) => {
        const node = sess.info.metadata.node;
        if (node === 'x') {
          api.retrying('This account can run 6 requests at the same time. Wait for one to finish.');
          api.retrying('This account can run 6 requests at the same time. Wait for one to finish.');
        }
        if (node === 'y') api.retrying('Provider is overloaded');
        await api.wait(20);
        api.say('Changed: nothing. Checked: ok. Left: none.');
      },
    }),
  });
  const s = await t.start();
  const snap = await finished(t.ctl, s.id);
  assert.equal(snap.atOnceNow, 2, 'one 429 agent: one fewer at a time, however often it waits');
  assert.ok(agent(snap, 'x').activity.some((a) => /^Waiting to try again: This account can run 6 requests/.test(a.text)));
  assert.ok(agent(snap, 'y').activity.some((a) => /Waiting to try again: Provider is overloaded/.test(a.text)));
});

test('saved swarms: the newest 200 are kept, older and half-written files removed', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-swarm-keep-'));
  const now = Date.now();
  for (let i = 0; i < 205; i++) {
    const id = `swm_k${String(i).padStart(4, '0')}`;
    const file = path.join(dataDir, `${id}.json`);
    fs.writeFileSync(file, JSON.stringify({ version: 1, snapshot: { id, sessionId: CHAT, phase: 'done', startedAt: now - (205 - i) * 1000, agents: [] } }));
    const at = new Date(now - (205 - i) * 60000);
    fs.utimesSync(file, at, at);
  }
  fs.writeFileSync(path.join(dataDir, 'swm_half.json.tmp'), '{"version":1,"snap');
  fs.writeFileSync(path.join(dataDir, 'notes.txt'), 'not ours');
  const ctl = new SwarmController({ engine: new FakeEngine(script({})), dataDir });
  const left = fs.readdirSync(dataDir);
  assert.equal(left.filter((n) => n.endsWith('.json')).length, 200);
  assert.ok(!left.includes('swm_k0000.json') && !left.includes('swm_k0004.json') && left.includes('swm_k0005.json'), 'the oldest five went');
  assert.ok(!left.includes('swm_half.json.tmp'));
  assert.ok(left.includes('notes.txt'), 'other files are left alone');
  assert.equal(ctl.list(CHAT).length, 50, 'the list shows the newest 50');
  assert.equal(ctl.list(CHAT)[0].id, 'swm_k0204');
});

test('a missed end of turn (the event stream dropped) is found through GET /session/status', async () => {
  const t = setup({
    limits: { atOnce: 2 },
    script: script({
      planText: plan([{ id: 'quiet', title: 'Quiet' }, { id: 'loud', title: 'Loud' }]),
      worker: async ({ sess, api }) => {
        await api.wait(10);
        api.say(`Changed: nothing. Checked: ok. Left: none. (${sess.info.metadata.node})`);
      },
    }),
  });
  t.engine.dropIdle = (sess) => sess.info.metadata && sess.info.metadata.node === 'quiet';
  const s = await t.start();
  const snap = await finished(t.ctl, s.id);
  assert.equal(snap.phase, 'done');
  assert.equal(agent(snap, 'quiet').status, 'done');
  assert.match(agent(snap, 'quiet').report, /\(quiet\)/);
  assert.ok(t.engine.calls.filter((c) => c.path === '/session/status').length >= 2, 'it asked the engine');
});

// ---------- found in review (each failed before its fix) ----------

test('review: two starts at the same moment in one task make one swarm, not two', async () => {
  const t = setup({ script: script({ planText: plan([{ id: 'a', title: 'A', scope: ['a.js'] }]), worker: async ({ api }) => api.wait(60000) }) });
  const r = await Promise.allSettled([t.start(), t.start()]);
  assert.equal(r.filter((x) => x.status === 'fulfilled').length, 1, 'one swarm');
  assert.match(String((r.find((x) => x.status === 'rejected') || { reason: new Error('none refused') }).reason.message), /already working in this task/);
  assert.equal(t.ctl.list(CHAT).length, 1);
  const noReply = t.engine.calls.filter((c) => c.path === `/session/${CHAT}/prompt_async` && c.body.noReply);
  assert.equal(noReply.length, 1, 'the person\'s message went in once');
  await t.ctl.stop(r.find((x) => x.status === 'fulfilled').value.id);
});

test('review: a swarm stopped while it was starting (quit, engine restart, Stop) never starts its planner', async () => {
  let open = null;
  const waiting = new Promise((resolve) => { open = resolve; });
  const t = setup({ checkpoint: () => waiting, script: script({ planText: plan([{ id: 'a', title: 'A', scope: ['a.js'] }]) }) });
  const starting = t.start();
  await waitFor(() => t.ctl.list(CHAT).length === 1, 2000, 'the swarm to exist');
  await t.ctl.closeAll('engine restarted', { engine: false });
  open(true);
  const snap = await starting;
  assert.equal(snap.phase, 'stopped');
  assert.equal(snap.reason, 'engine restarted', 'the reason it stopped is kept');
  await sleep(60);
  const now = t.ctl.get(snap.id);
  assert.equal(now.phase, 'stopped');
  assert.notEqual(agent(now, 'lead').status, 'running', 'no planner shown at work in a stopped swarm');
  assert.ok(!t.engine.calls.some((c) => c.method === 'POST' && c.path === '/session'), 'no planner session was made');
  assert.ok(!t.engine.calls.some((c) => /prompt_async$/.test(c.path)), 'nothing was sent to the engine after the stop');
});

test('review: a refused edit never sweeps the same step\'s allowed edits (parallel tool calls ask together)', async () => {
  const seen = {};
  const t = setup({
    refuseHoldMs: 40,
    script: script({
      planText: plan([{ id: 'a', title: 'A', scope: ['mine.js', 'also.js'] }, { id: 'b', title: 'B', scope: ['theirs.js'], deps: ['a'] }]),
      worker: async ({ sess, api }) => {
        if (sess.info.metadata.node === 'b') return api.say('Changed: nothing. Checked: ok. Left: none.');
        // One model step with three edits: the engine asks for all three at once, the refused one first.
        const ask = (rel) => api.ask({ permission: 'edit', patterns: [rel], metadata: { filepath: abs(rel), diff: '+1' } });
        const [out, mine, also] = await Promise.all([ask('theirs.js'), ask('mine.js'), (async () => { await sleep(5); return ask('also.js'); })()]);
        Object.assign(seen, { out, mine, also });
        api.say('Changed: mine.js, also.js. Checked: ok. Left: theirs.js is B\'s.');
      },
    }),
  });
  const s = await t.start();
  const snap = await finished(t.ctl, s.id);
  assert.equal(seen.mine.reply, 'once', `its own file, asked in the same step: ${JSON.stringify(seen.mine)}`);
  assert.ok(!seen.mine.swept, 'not swept by the refusal');
  assert.equal(seen.also.reply, 'once', `asked a moment later: ${JSON.stringify(seen.also)}`);
  assert.equal(seen.out.reply, 'reject');
  assert.match(seen.out.message, /belongs to B/);
  assert.deepEqual(agent(snap, 'a').files.sort(), ['also.js', 'mine.js']);
  assert.deepEqual(agent(snap, 'a').outside, ['theirs.js']);
});

test('review: a read-only swarm runs no commands (Plan mode, Read only, Chat mode in a folder): its sessions deny bash as well as edits', async () => {
  for (const extra of [{ agent: 'plan' }, { agent: 'chat' }, { approval: 'read' }, { approval: 'read', where: 'chat', agent: 'chat' }]) {
    const t = setup({ approval: 'auto', script: script({ planText: plan([{ id: 'a', title: 'A', scope: ['a.js'] }]) }) });
    const s = await t.start(extra);
    assert.equal(s.approval, 'read', JSON.stringify(extra));
    await finished(t.ctl, s.id);
    const made = t.engine.calls.filter((c) => c.method === 'POST' && c.path === '/session');
    for (const m of made) {
      const rules = m.body.permission;
      assert.ok(rules.some((r) => r.permission === 'bash' && r.pattern === '*' && r.action === 'deny'), `${m.body.agent} ${JSON.stringify(extra)}: no commands: ${JSON.stringify(rules)}`);
      assert.ok(rules.some((r) => r.permission === 'edit' && r.pattern === '*' && r.action === 'deny'), `${m.body.agent}: no edits`);
    }
  }
  // A swarm that may change files keeps its commands (they follow the app's mode).
  const t = setup({ approval: 'auto', script: script({ planText: plan([{ id: 'a', title: 'A', scope: ['a.js'] }]) }) });
  const s = await t.start();
  await finished(t.ctl, s.id);
  const worker = t.engine.calls.find((c) => c.method === 'POST' && c.path === '/session' && c.body.agent === 'swarm-worker');
  assert.deepEqual(worker.body.permission, [{ permission: 'edit', pattern: '*', action: 'ask' }]);
});

test('review: a question left open when an agent was stopped from elsewhere is cleared, not shown for ever', async () => {
  const t = setup({
    approval: 'ask',
    script: script({
      planText: plan([{ id: 'a', title: 'A', scope: ['a.js'] }]),
      worker: async ({ api }) => {
        await api.ask({ permission: 'bash', patterns: ['make'], metadata: { command: 'make' } });
      },
    }),
  });
  const s = await t.start();
  await waitFor(() => t.ctl.get(s.id).phase === 'review', 4000, 'review');
  t.ctl.approve(s.id);
  const w = await waitFor(() => { const x = t.ctl.get(s.id); return agent(x, 'a').status === 'waiting' && x; }, 4000, 'a waiting');
  const pid = agent(w, 'a').permission.id;
  // Another window aborts the agent's session: the engine drops its open request without a "replied" event.
  await t.engine.request('POST', `/session/${agent(w, 'a').sessionId}/abort`, {});
  const snap = await finished(t.ctl, s.id);
  assert.equal(agent(snap, 'a').status, 'stopped');
  assert.equal(snap.waiting, 0, 'no question is left waiting');
  assert.equal(agent(snap, 'a').permission, null, 'the agent shows no question');
  await assert.rejects(t.ctl.answer(s.id, pid, 'once'), /already answered/);
});

test('review: swarm-ipc reads the account kind again for another account (sign-out, then a free account signs in)', async () => {
  const { registerSwarm } = require('../src/main/swarm-ipc');
  const engine = new FakeEngine(script({ planText: plan([{ id: 'a', title: 'A', scope: ['a.js'] }]), worker: async ({ api }) => api.wait(60000) }));
  engines.push(engine);
  engine.status = 'ready';
  const tiers = [];
  engine.gate = { setTier: (x) => tiers.push(x), markSwarm() {}, stop() {} };
  const app = new EventEmitter();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-swarm-ipc-'));
  app.getPath = () => userData;
  const handlers = new Map();
  const st = { apiKey: 'sk-paid', me: { plan: 'pro', plan_status: 'active' } };
  registerSwarm({
    app, ipcMain: { handle: (n, fn) => handlers.set(n, fn) }, engine,
    settings: { get: (k) => ({ control: 'always', agent: 'build', model: 'exyle' })[k], apiKey: () => st.apiKey },
    send: () => {}, checkpoints: null, gateway: async () => ({ ...st.me }),
    dirFor: () => DIR, project: () => DIR, chatsDir: () => path.join(DIR, '..', 'chats'), onOther: () => false,
  });
  const call = (n, ...a) => Promise.resolve(handlers.get(n)({}, ...a));
  const first = await call('swarm:start', { sessionId: CHAT, text: 'A paid account', where: 'project' });
  await call('swarm:stop', first.id);
  // Signed out (the engine stops), then a free account signs in (the engine starts with its key).
  st.apiKey = '';
  engine.status = 'stopped';
  engine.emit('status', { status: 'stopped' });
  st.apiKey = 'sk-free';
  st.me = { plan: 'free', extra_credits: 0 };
  engine.status = 'ready';
  engine.emit('status', { status: 'ready' });
  await waitFor(() => tiers[tiers.length - 1] === 'free', 2000, 'the gate to learn the new account').catch(() => null);
  assert.equal(tiers[tiers.length - 1], 'free', `the gate keeps the new account's limits: ${tiers.join(',')}`);
  await assert.rejects(call('swarm:start', { sessionId: CHAT, text: 'A free account', where: 'project' }), /Swarm needs a paid plan\./);
  drain(engine);
});

test('review: Stop while the controller checks a silent planner\'s status never brings the swarm back to life', async () => {
  let id = null;
  let leadSid = null;
  let armed = false;
  let fired = false;
  const t = setup({
    watchMs: 60000,
    script: async ({ role, api }) => {
      if (role === 'lead') return; // the planner's turn ends with no answer at all, twice
      return api.say('Changed: nothing. Checked: ok. Left: none.');
    },
  });
  const request = t.engine.request.bind(t.engine);
  t.engine.request = async (method, p, body, query) => {
    if (leadSid && method === 'GET' && p === `/session/${leadSid}/message` && t.engine.sessions.get(leadSid).turns >= 2) armed = true;
    if (armed && !fired && method === 'GET' && p === '/session/status') {
      fired = true;
      // The person presses Stop while the controller asks whether the silent planner is still busy.
      await t.ctl.stop(id);
    }
    const r = await request(method, p, body, query);
    if (method === 'POST' && p === '/session' && body && body.agent === 'swarm-plan') leadSid = r.id;
    return r;
  };
  const s = await t.start();
  id = s.id;
  await waitFor(() => fired, 4000, 'the stop during the status check');
  await sleep(80);
  const snap = t.ctl.get(id);
  assert.equal(snap.phase, 'stopped', 'it stays stopped');
  assert.equal(snap.reason, 'stopped');
  assert.ok(!t.engine.calls.some((c) => c.method === 'POST' && c.path === '/session' && c.body.agent === 'swarm-worker'), 'no worker after Stop');
  assert.equal(t.engine.calls.filter((c) => c.path === `/session/${leadSid}/prompt_async`).length, 2, 'no prompt to the planner after Stop');
});

test('review: the window and phones never list a swarm agent\'s open approvals (GET /permission), so they cannot answer them', async () => {
  const { registerSwarm } = require('../src/main/swarm-ipc');
  const engine = new FakeEngine(script({
    planText: plan([{ id: 'a', title: 'A', scope: ['a.js'] }]),
    worker: async ({ api }) => {
      await api.ask({ permission: 'bash', patterns: ['npm test'], metadata: { command: 'npm test' } });
      api.say('Changed: nothing. Checked: ok. Left: none.');
    },
  }));
  engines.push(engine);
  engine.status = 'ready';
  engine.gate = { setTier() {}, markSwarm() {}, stop() {} };
  const app = new EventEmitter();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-swarm-ipc-'));
  app.getPath = () => userData;
  const handlers = new Map();
  const ipc = registerSwarm({
    app, ipcMain: { handle: (n, fn) => handlers.set(n, fn) }, engine,
    settings: { get: (k) => ({ control: 'ask', agent: 'build', model: 'exyle' })[k], apiKey: () => 'sk-x' },
    send: () => {}, checkpoints: null, gateway: async () => ({ plan: 'pro', plan_status: 'active' }),
    dirFor: () => DIR, project: () => DIR, chatsDir: () => path.join(DIR, '..', 'chats'), onOther: () => false,
  });
  const call = (n, ...a) => Promise.resolve(handlers.get(n)({}, ...a));
  const s = await call('swarm:start', { sessionId: CHAT, text: 'Test it', where: 'project', approval: 'ask' });
  await waitFor(() => ipc.controller.get(s.id).phase === 'review', 4000, 'review');
  await call('swarm:approve', s.id);
  // "Ask first": the worker's command waits for the person, in the swarm view.
  const pend = await waitFor(() => agent(ipc.controller.get(s.id), 'a').permission, 4000, 'a question');
  // What GET /permission gives main: the swarm's open request, and one of the task's own.
  const open = [...engine.perms.values()].map((o) => o.req);
  assert.ok(open.some((r) => r.id === pend.id), 'the engine lists the swarm\'s request');
  open.push({ id: 'per_mine', sessionID: CHAT, permission: 'bash', patterns: ['ls'] });
  // Listed, the window would say yes to it when "Don't ask" is picked while a task works (app.js), past "Ask first".
  assert.deepEqual(ipc.shown(open).map((r) => r.id), ['per_mine'], 'only the task\'s own request is listed');
  assert.equal(ipc.shown(null), null, 'anything else passes as it is');
  // main's engineCall (the window's and phones' one way to the engine) filters through it.
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'index.js'), 'utf8');
  assert.match(main, /method === 'GET' && p === '\/permission' && swarm\) r = swarm\.shown\(r\)/, 'main lists through shown()');
  await call('swarm:answer', s.id, pend.id, 'once');
  await finished(ipc.controller, s.id);
  drain(engine);
});

// ---------- stalls and Continue ----------

test('a stalled worker (no sign of life) is cut and goes on in the same session; the swarm does not hang', async () => {
  const turns = new Map();
  const t = setup({
    stallMs: 150, stallGraceMs: 100,
    script: script({
      planText: plan([{ id: 'a', title: 'A' }]),
      worker: async ({ api, sess, text }) => {
        const n = (turns.get(sess.info.id) || 0) + 1;
        turns.set(sess.info.id, n);
        if (n === 1) return api.wait(60000); // hangs: no part, no text
        assert.match(text, /made no progress/);
        assert.match(text, /from where you left off/);
        api.say('Changed: a.js. Checked: ok. Left: none.');
      },
    }),
  });
  const s = await t.start();
  const snap = await finished(t.ctl, s.id, 6000);
  assert.equal(snap.phase, 'done');
  const a = agent(snap, 'a');
  assert.equal(a.status, 'done');
  assert.match(a.report, /Changed: a\.js/);
  assert.deepEqual([...turns.values()], [2], 'one session, two turns');
  assert.ok(a.activity.some((x) => /^Stalled: no progress for/.test(x.text)));
  assert.ok(a.activity.some((x) => /^Restarted: after/.test(x.text)));
  assert.ok(!t.gate.stopped.has(a.sessionId), 'a stall does not stop the agent for good');
});

test('an engine retrying the same error forever counts as a stall, not as life', async () => {
  let n = 0;
  const t = setup({
    stallMs: 150, stallGraceMs: 100,
    script: script({
      planText: plan([{ id: 'a', title: 'A' }]),
      worker: async ({ api }) => {
        n += 1;
        if (n > 1) return api.say('Changed: nothing. Checked: ok. Left: none.');
        for (let i = 0; i < 100 && !api.aborted(); i++) {
          api.retrying('The safety check is not answering right now');
          await api.wait(20);
        }
      },
    }),
  });
  const s = await t.start();
  const snap = await finished(t.ctl, s.id, 6000);
  assert.equal(snap.phase, 'done');
  assert.equal(n, 2);
});

test('an agent that keeps working (tool calls) is never cut, however long it takes', async () => {
  const t = setup({
    stallMs: 120, stallGraceMs: 100,
    script: script({
      planText: plan([{ id: 'a', title: 'A' }]),
      worker: async ({ api }) => {
        for (let i = 0; i < 12; i++) {
          api.tool('read', { filePath: abs('a.js') });
          await api.wait(40);
        }
        api.say('Changed: nothing. Checked: ok. Left: none.');
      },
    }),
  });
  const s = await t.start();
  const snap = await finished(t.ctl, s.id, 6000);
  assert.equal(snap.phase, 'done');
  assert.ok(!agent(snap, 'a').activity.some((x) => /Stalled|Restarted/.test(x.text)));
});

test('Continue after the app closed: finished parts keep their reports, the others go on in their own sessions', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-swarm-resume-'));
  const turns = new Map();
  let release = false;
  const t = setup({
    dataDir,
    script: script({
      planText: plan([{ id: 'a', title: 'A', scope: ['a.js'] }, { id: 'b', title: 'B', scope: ['b.js'] }, { id: 'c', title: 'C', deps: ['b'] }]),
      worker: async ({ api, sess, text }) => {
        const node = sess.info.metadata.node;
        const n = (turns.get(node) || 0) + 1;
        turns.set(node, n);
        if (node === 'a') return api.say('Changed: a.js. Checked: ok. Left: none.');
        if (node === 'b' && n === 1) return api.wait(60000);
        if (node === 'b') {
          assert.match(text, /the app closed/);
          assert.match(text, /from where you left off/);
          release = true;
        }
        api.say(`Changed: ${node}.js. Checked: ok. Left: none.`);
      },
    }),
  });
  const s = await t.start();
  const st = (id) => (agent(t.ctl.get(s.id), id) || {}).status;
  await waitFor(() => st('a') === 'done' && st('b') === 'running' && t.engine.busyWorkers.size === 1, 4000, 'a done, b busy');
  // The app quits (the engine goes away with it: b's turn ends there).
  await t.ctl.closeAll('app closed', { engine: false });
  drain(t.engine);
  await sleep(20);

  // The next start of the app: a new controller on the same folder of swarms, the engine with the same sessions.
  const again = new SwarmController({ engine: t.engine, events: t.engine, gate: t.gate, dataDir, platform: process.platform, retryMs: 20, reconcileMs: 5, updateMs: 0, watchMs: 25 });
  const before = again.get(s.id);
  assert.equal(before.phase, 'stopped');
  assert.equal(before.reason, 'app closed');
  assert.equal(before.resumable, true);
  assert.equal(before.dir, DIR);
  const bSession = agent(before, 'b').sessionId;
  const aTokens = agent(before, 'a').tokens;

  const back = await again.resume(s.id);
  assert.equal(back.phase, 'running');
  const snap = await finished(again, s.id, 6000);
  assert.equal(snap.phase, 'done');
  assert.ok(release, 'b went on with the note');
  assert.equal(turns.get('a'), 1, 'a finished part is not run again');
  assert.equal(turns.get('b'), 2);
  assert.equal(agent(snap, 'b').sessionId, bSession, 'b went on in its own session');
  assert.equal(agent(snap, 'c').status, 'done', 'what waited on b ran after it');
  assert.match(agent(snap, 'a').report, /Changed: a\.js/);
  assert.ok(agent(snap, 'a').tokens >= aTokens, 'tokens so far still count');
  assert.equal(agent(snap, 'summary').status, 'done');
  assert.equal(snap.resumes, 1);
  assert.equal(snap.resumable, false);
  await assert.rejects(again.resume(s.id), /nothing left to continue/);
});

test('Continue after Stop in the same run: the gate lets the stopped agents through again', async () => {
  let n = 0;
  const t = setup({
    script: script({
      planText: plan([{ id: 'a', title: 'A' }]),
      worker: async ({ api }) => {
        n += 1;
        if (n === 1) return api.wait(60000);
        api.say('Changed: nothing. Checked: ok. Left: none.');
      },
    }),
  });
  const s = await t.start();
  await waitFor(() => t.engine.busyWorkers.size === 1, 4000, 'busy');
  const stopped = await t.ctl.stop(s.id);
  assert.equal(stopped.resumable, true);
  const sid = agent(stopped, 'a').sessionId;
  assert.ok(t.gate.stopped.has(sid));
  await t.ctl.resume(s.id);
  assert.ok(!t.gate.stopped.has(sid), 'let through again');
  const snap = await finished(t.ctl, s.id, 6000);
  assert.equal(snap.phase, 'done');
  assert.equal(n, 2);
});

test('Continue: refused for a cancelled plan, a finished swarm, one still working, and twice at once', async () => {
  const t = setup({ approval: 'ask', script: script({ planText: plan([{ id: 'a', title: 'A' }]) }) });
  const s = await t.start();
  await waitFor(() => t.ctl.get(s.id).phase === 'review', 4000, 'review');
  await t.ctl.cancel(s.id);
  assert.equal(t.ctl.get(s.id).resumable, false);
  await assert.rejects(t.ctl.resume(s.id), /nothing left/);

  const t2 = setup({ script: script({ planText: plan([{ id: 'a', title: 'A' }]) }) });
  const s2 = await t2.start();
  assert.equal((await finished(t2.ctl, s2.id)).phase, 'done');
  await assert.rejects(t2.ctl.resume(s2.id), /nothing left/);

  let n = 0;
  const t3 = setup({ script: script({ planText: plan([{ id: 'a', title: 'A' }]), worker: async ({ api }) => { n += 1; if (n === 1) return api.wait(60000); api.say('ok'); } }) });
  const s3 = await t3.start();
  await waitFor(() => t3.engine.busyWorkers.size === 1, 4000, 'busy');
  await assert.rejects(t3.ctl.resume(s3.id), /still working/);
  await t3.ctl.stop(s3.id);
  const [x, y] = await Promise.allSettled([t3.ctl.resume(s3.id), t3.ctl.resume(s3.id)]);
  assert.equal(x.status, 'fulfilled');
  assert.equal(y.status, 'rejected');
  assert.equal((await finished(t3.ctl, s3.id)).phase, 'done');
  assert.equal(n, 2);
});

test('Continue a swarm saved before the folder and model were kept: the folder comes from the app, the model from its steps', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-swarm-old-'));
  let n = 0;
  const t = setup({
    dataDir,
    script: script({ planText: plan([{ id: 'a', title: 'A' }]), worker: async ({ api }) => { n += 1; if (n === 1) return api.wait(60000); api.say('ok'); } }),
  });
  const s = await t.start();
  await waitFor(() => t.engine.busyWorkers.size === 1, 4000, 'busy');
  await t.ctl.closeAll('app closed', { engine: false });
  drain(t.engine);
  const file = path.join(dataDir, `${s.id}.json`);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete raw.snapshot.dir;
  delete raw.snapshot.model;
  delete raw.snapshot.chatAgent;
  fs.writeFileSync(file, JSON.stringify(raw));
  const again = new SwarmController({ engine: t.engine, events: t.engine, gate: t.gate, dataDir, platform: process.platform, retryMs: 20, reconcileMs: 5, updateMs: 0, watchMs: 25 });
  await assert.rejects(again.resume(s.id), /Open the folder/);
  await again.resume(s.id, { dir: DIR });
  const snap = await finished(again, s.id, 6000);
  assert.equal(snap.phase, 'done');
  assert.equal(snap.dir, DIR);
});

test('Continue a swarm that got to its end with a failed part: that part and what waited on it run, then check and summary again', async () => {
  const turns = new Map();
  let checks = 0;
  let summaries = 0;
  const t = setup({
    limits: { followUps: false },
    script: script({
      planText: plan([{ id: 'a', title: 'A', scope: ['a.js'] }, { id: 'b', title: 'B', scope: ['b.js'] }, { id: 'c', title: 'C', scope: ['c.js'], deps: ['b'] }]),
      worker: async ({ api, sess, text }) => {
        const node = sess.info.metadata.node;
        const n = (turns.get(node) || 0) + 1;
        turns.set(node, n);
        if (node === 'b' && n === 1) return api.fail({ name: 'APIError', data: { statusCode: 403, message: 'Not allowed right now.' } });
        if (node === 'b') assert.match(text, /Your last try ended on an error: Not allowed right now/);
        const r = await api.ask({ permission: 'edit', patterns: [`${node}.js`], metadata: { filepath: abs(`${node}.js`) } });
        if (r.reply === 'once') api.tool('edit', { filePath: abs(`${node}.js`) });
        api.say(`Changed: ${node}.js. Checked: ok. Left: none.`);
      },
      check: async ({ api }) => { checks += 1; api.say('Checked: fits.'); },
      summary: async ({ api }) => { summaries += 1; api.say(`SUMMARY ${summaries}`); },
    }),
  });
  const s = await t.start();
  const first = await finished(t.ctl, s.id, 6000);
  assert.equal(first.phase, 'done', 'one part finished: the swarm got to its end');
  assert.equal(agent(first, 'b').status, 'failed');
  assert.equal(agent(first, 'c').status, 'skipped');
  assert.equal(first.resumable, true);
  assert.equal(checks, 1);

  await t.ctl.resume(s.id);
  const snap = await finished(t.ctl, s.id, 6000);
  assert.equal(snap.phase, 'done');
  assert.deepEqual(['a', 'b', 'c'].map((id) => agent(snap, id).status), ['done', 'done', 'done']);
  assert.equal(turns.get('a'), 1, 'the finished part did not run again');
  assert.equal(checks, 2, 'the new work is checked');
  assert.equal(summaries, 2);
  assert.match(agent(snap, 'summary').report, /SUMMARY 2/);
  assert.equal(snap.resumable, false);
});

test('Continue at the token cap raises the cap a step, so the swarm does not stop again at once', async () => {
  let n = 0;
  const t = setup({
    limits: { tokenCap: 500000 },
    script: script({
      planText: plan([{ id: 'a', title: 'A' }, { id: 'b', title: 'B', deps: ['a'] }]),
      worker: async ({ api, sess }) => {
        n += 1;
        // The first step of the first part alone goes past the cap.
        if (n === 1) return api.say('Changed: nothing. Checked: ok. Left: none.', { tokens: { input: 600000, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } });
        api.say(`Changed: nothing. Checked: ok. Left: none. (${sess.info.metadata.node})`);
      },
    }),
  });
  const s = await t.start();
  const first = await finished(t.ctl, s.id, 6000);
  assert.equal(first.reason, 'token cap');
  assert.equal(first.resumable, true);
  const back = await t.ctl.resume(s.id);
  assert.equal(back.limits.tokenCap, 1000000);
  const snap = await finished(t.ctl, s.id, 6000);
  assert.equal(snap.phase, 'done');
  assert.equal(agent(snap, 'b').status, 'done');
});

test('live: the snapshot says what a working agent is at right now (model, retry, tool), since when, and its last sign of life', async () => {
  let go = null;
  const step = () => new Promise((r) => { go = r; });
  const next = async () => { const f = go; go = null; f(); await waitFor(() => go, 4000, 'the next step'); };
  const t = setup({
    script: script({
      planText: plan([{ id: 'a', title: 'A' }]),
      worker: async ({ api, engine, sess }) => {
        await step(); // 1: waiting for the model
        api.retrying('The safety check is not answering right now');
        await step(); // 2: the engine waits to try again
        api.retrying('The safety check is not answering right now');
        await step(); // 3: a second failure in a row
        engine.ev('session.status', { sessionID: sess.info.id, status: { type: 'busy' } });
        await step(); // 4: the call went out again
        api.tool('bash', { command: 'npm test' }, 'running');
        await step(); // 5: a tool runs
        api.tool('bash', { command: 'npm test' }, 'completed');
        await step(); // 6: its result is with the model
        api.say('Changed: nothing. Checked: ok. Left: none.');
      },
    }),
  });
  const s = await t.start();
  await waitFor(() => go, 4000, 'the worker');
  const live = () => agent(t.ctl.get(s.id), 'a').live;
  assert.equal(t.ctl.get(s.id).stallMs, 15 * 60000);
  assert.equal(live().state, 'model');
  assert.equal(live().tries, 0);
  assert.ok(live().since > 0 && live().seen > 0);
  await next();
  assert.equal(live().state, 'retry');
  assert.match(live().text, /safety check/);
  assert.equal(live().tries, 1);
  const since = live().since;
  const seen = live().seen;
  await sleep(15);
  await next();
  assert.equal(live().tries, 2);
  assert.equal(live().since, since, 'the same wait: its clock does not start again');
  assert.equal(live().seen, seen, 'a failed call is no sign of life');
  await next();
  assert.equal(live().state, 'model');
  assert.equal(live().tries, 2, 'trying again: still no answer');
  await next();
  assert.equal(live().state, 'tool');
  assert.equal(live().tries, 0, 'a sign of life ends the streak');
  assert.ok(live().seen > seen);
  assert.equal(agent(t.ctl.get(s.id), 'a').tool.name, 'bash');
  await next();
  assert.equal(live().state, 'model');
  const f = go; go = null; f();
  const snap = await finished(t.ctl, s.id, 6000);
  assert.equal(agent(snap, 'a').live, null, 'nothing live once it ended');
});

// ---------- a row the person opens ----------

test('a row can be opened: the whole command, what came back and how it ended', async () => {
  const big = `${'a'.repeat(20000)}MIDDLE${'z'.repeat(20000)}`;
  const t = setup({
    script: script({
      planText: plan([{ id: 'a', title: 'A' }], { check: false }),
      worker: async ({ api }) => {
        api.tool('bash', { command: 'npm   test -- --grep "a b"\nnode check.js', description: 'Run the tests' }, 'completed',
          { output: 'ok 12\nfail 0', title: 'Run the tests', metadata: { exit: 0 }, time: { start: Date.now() - 2400, end: Date.now() } });
        api.tool('bash', { command: 'cp -r "C:/Program Files/x" lib' }, 'error', { error: 'cp: cannot stat: Permission denied', time: { start: Date.now() - 100, end: Date.now() } });
        api.tool('read', { filePath: abs('big.txt') }, 'completed', { output: big });
        api.say('Changed: nothing. Checked: ok. Left: none.');
      },
    }),
  });
  const s = await t.start();
  const snap = await finished(t.ctl, s.id);
  assert.equal(snap.phase, 'done', snap.error);
  const lines = agent(snap, 'a').activity;
  assert.deepEqual(lines.map((l) => l.text), ['Ran npm test -- --grep "a b" node check.js', 'Ran cp -r "C:/Program Files/x" lib (did not work)', 'Read big.txt']);
  for (const l of lines) assert.ok(/^msg_/.test(l.msg) && /^prt_/.test(l.part), 'a line names its step');

  // The command as it was typed (the row shows it on one line, cut short), its output, exit code and times.
  const ran = await t.ctl.detail(s.id, 'a', lines[0]);
  assert.equal(ran.tool, 'bash');
  assert.equal(ran.status, 'completed');
  assert.deepEqual(ran.input, [{ name: 'command', text: 'npm   test -- --grep "a b"\nnode check.js' }, { name: 'description', text: 'Run the tests' }]);
  assert.equal(ran.output, 'ok 12\nfail 0');
  assert.equal(ran.exit, 0);
  assert.ok(ran.end - ran.start >= 2400);
  const call = t.engine.calls.at(-1);
  assert.equal(call.path, `/session/${agent(snap, 'a').sessionId}/message/${lines[0].msg}`);
  assert.equal(call.query.directory, DIR);

  // One that failed says why.
  const failed = await t.ctl.detail(s.id, 'a', lines[1]);
  assert.equal(failed.status, 'error');
  assert.equal(failed.error, 'cp: cannot stat: Permission denied');
  assert.equal(failed.output, '');

  // A large output comes as its start and its end, and says how much is left out.
  const read = await t.ctl.detail(s.id, 'a', lines[2]);
  assert.equal(read.outputChars, big.length);
  assert.ok(read.output.length < 25000, String(read.output.length));
  assert.ok(read.output.startsWith('aaaa') && read.output.endsWith('zzzz'));
  assert.match(read.output, /\[\.\.\. 16,006 characters left out \.\.\.\]/);
  assert.ok(!read.output.includes('MIDDLE'));

  // A line saved before lines named their step (an older swarm): found by its words, the nearest in time.
  const old = await t.ctl.detail(s.id, 'a', { at: lines[1].at, text: lines[1].text });
  assert.equal(old.error, 'cp: cannot stat: Permission denied');
  // The engine no longer answers for that message id: the list of messages still has the step.
  t.engine.forgets = true;
  assert.equal((await t.ctl.detail(s.id, 'a', lines[0])).output, 'ok 12\nfail 0');
  t.engine.forgets = false;

  // Nothing to show: a line that is no step, an agent or swarm that does not exist, ids that are not ids.
  assert.equal(await t.ctl.detail(s.id, 'a', { at: 1, text: 'Waiting to try again: The safety check is not answering' }), null);
  assert.equal(await t.ctl.detail(s.id, 'nobody', lines[0]), null);
  assert.equal(await t.ctl.detail('swm_none', 'a', lines[0]), null);
  assert.equal(await t.ctl.detail(s.id, 'a', null), null);
  const before = t.engine.calls.length;
  assert.equal(await t.ctl.detail(s.id, 'a', { msg: '../../session', part: 'prt_x/../y' }), null);
  assert.equal(t.engine.calls.length, before, 'an id that is no id never reaches the engine');

  // After a restart the saved swarm's rows open the same way.
  const again = setup({ dataDir: t.dataDir, script: t.engine.script });
  again.engine.sessions = t.engine.sessions;
  const kept = agent(again.ctl.get(s.id), 'a').activity;
  assert.equal(kept[0].part, lines[0].part);
  assert.equal((await again.ctl.detail(s.id, 'a', kept[0])).output, 'ok 12\nfail 0');
});

// ---------- follow-ups, messages, tries again, and what the viewer is told ----------

const isFollow = (body) => /You planned a swarm/.test(body.system || '');
const report = (left = 'none') => `Changed: something.\nChecked: ok.\nLeft: ${left}`;
const review = (ctl, id) => waitFor(() => ctl.get(id).phase === 'review' && ctl.get(id), 4000, 'review');
const prompts = (engine, sessionId) => engine.calls.filter((c) => c.path === `/session/${sessionId}/prompt_async`).map((c) => c.body);

test('what a report says is left: read from its "Left" part, and "none" in its many words is nothing', () => {
  for (const r of ['Left: none.', '**Left:** Nothing', 'Changed: x. Checked: y. Left: none.', 'Left: -', 'Left: No open issues.', 'It is on the left side.', '', null]) assert.equal(leftOf(r), '', String(r));
  assert.equal(leftOf('Changed: a\nLeft: rename it in c.ts\nChecked: npm test'), 'rename it in c.ts');
  assert.equal(leftOf('## Left\n- update the docs\n- run the tests'), 'update the docs - run the tests');
  assert.equal(leftOf('Changed: x. Checked: y. Left: b.js needs an export.'), 'b.js needs an export.');
});

test('follow-ups: the lead reads the reports, adds a part for one that failed, and the check waits for it', async () => {
  let looks = 0;
  const t = setup({
    limits: { atOnce: 3 },
    script: script({
      planText: ({ body }) => {
        if (!isFollow(body)) return plan([{ id: 'a', title: 'A', scope: ['a.js'] }, { id: 'b', title: 'B', scope: ['b.js'] }, { id: 'c', title: 'C', deps: ['b'], scope: ['c.js'] }]);
        looks += 1;
        assert.match(body.parts[0].text, /\[b\] Part "B" \(failed\)[\s\S]*Bad gateway/);
        assert.match(body.parts[0].text, /\[a\] Part "A" \(done\)/);
        return `\`\`\`json\n${JSON.stringify({ tasks: [{ id: 'a', title: 'B again, smaller', brief: 'Do b in two steps', scope: ['b.js', 'c.js'], deps: ['b'] }], replaces: ['b', 'c', 'a'] })}\n\`\`\``;
      },
      worker: async ({ sess, api }) => {
        if (sess.info.metadata.node === 'b') return api.fail({ name: 'APIError', data: { statusCode: 502, message: 'Bad gateway' } });
        await api.ask({ permission: 'edit', patterns: ['b.js'], metadata: { filepath: abs('b.js') } });
        api.say(report());
      },
    }),
  });
  const s = await t.start();
  const snap = await finished(t.ctl, s.id);
  assert.equal(looks, 1, 'one look: the added part finished with nothing left');
  assert.equal(snap.phase, 'done');
  assert.equal(snap.round, 1);
  const added = snap.agents.filter((a) => a.role === 'worker' && a.round === 1);
  assert.equal(added.length, 1);
  assert.notEqual(added[0].id, 'a', 'an id that is taken is not used twice');
  assert.equal(added[0].status, 'done');
  assert.deepEqual(added[0].deps, ['lead']);
  assert.equal(agent(snap, 'b').replaced, 1);
  assert.equal(agent(snap, 'c').replaced, 1);
  assert.equal(agent(snap, 'a').replaced, 0, 'a part that finished is never replaced');
  assert.ok(agent(snap, 'check').deps.includes(added[0].id));
  assert.deepEqual(snap.agents.slice(-2).map((a) => a.id), ['check', 'summary']);
  assert.equal(snap.resumable, false, 'what was taken over is not left to do');
  assert.match(prompts(t.engine, CHAT).at(-1).parts[0].text, /did not finish; a later part took it over/);
  // The later part's agent is told what is finished already.
  assert.match(prompts(t.engine, added[0].sessionId)[0].system, /Also finished so far:\n- A: Changed: something/);
});

test('follow-ups: something "left" calls for a look; an empty answer, a repeated plan or an error goes on to the check; at most two rounds', async () => {
  for (const answer of ['{"tasks":[]}', 'I think all is well.', plan([{ id: 'a', title: 'A' }]), null]) {
    let looks = 0;
    const t = setup({
      script: script({
        planText: '',
        worker: ({ api }) => api.say(report('the docs')),
      }),
    });
    const usual = t.engine.script;
    t.engine.script = (ctx) => {
      if (ctx.role !== 'lead') return usual(ctx);
      if (!isFollow(ctx.body)) return ctx.api.say(plan([{ id: 'a', title: 'A' }]));
      looks += 1;
      return answer === null ? ctx.api.fail({ name: 'APIError', data: { statusCode: 500, message: 'Down' } }) : ctx.api.say(answer);
    };
    const s = await t.start();
    const snap = await finished(t.ctl, s.id);
    assert.equal(snap.phase, 'done', String(answer));
    assert.equal(looks, 1, String(answer));
    assert.equal(snap.agents.filter((a) => a.role === 'worker').length, 1, String(answer));
    assert.equal(agent(snap, 'summary').status, 'done');
  }
  let n = 0;
  const t = setup({ script: script({ planText: () => plan([{ id: `p${n += 1}`, title: `Part ${n}` }]), worker: ({ api }) => api.say(report('more of it')) }) });
  const s = await t.start();
  const snap = await finished(t.ctl, s.id);
  assert.equal(snap.round, 2);
  assert.equal(snap.agents.filter((a) => a.role === 'worker').length, 3, 'the plan and two rounds, however much is left');
});

test('follow-ups: none when a person stopped the part, when nothing finished, when switched off, or near the token cap', async () => {
  const count = async (o, during) => {
    let looks = 0;
    const t = setup({ ...o, script: script({ planText: ({ body }) => { if (isFollow(body)) looks += 1; return isFollow(body) ? '{"tasks":[]}' : plan([{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }, { id: 'c', title: 'C', deps: ['b'] }]); }, worker: o.worker }) });
    const s = await t.start();
    if (during) await during(t, s);
    return { looks, snap: await finished(t.ctl, s.id) };
  };
  const bad = ({ api }) => api.fail({ name: 'APIError', data: { statusCode: 400, message: 'Bad request' } });
  const stopped = await count({ worker: async ({ sess, api }) => { if (sess.info.metadata.node === 'b') await api.wait(3000); if (!api.aborted()) api.say(report()); } }, async (t, s) => {
    await waitFor(() => agent(t.ctl.get(s.id), 'b')?.status === 'running' && agent(t.ctl.get(s.id), 'b').sessionId, 4000, 'b at work');
    await t.ctl.stopAgent(s.id, 'b');
  });
  assert.equal(stopped.looks, 0, 'the person stopped it: it is not taken up again');
  assert.equal(agent(stopped.snap, 'c').status, 'skipped');
  const none = await count({ worker: bad });
  assert.equal(none.looks, 0);
  assert.equal(none.snap.phase, 'failed');
  assert.equal((await count({ limits: { followUps: false }, worker: ({ api }) => api.say(report('a lot')) })).looks, 0);
  assert.equal((await count({ limits: { tokenCap: 500000 }, worker: ({ api }) => api.say(report('a lot'), { tokens: { input: 120000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }) })).looks, 0);
});

test('follow-ups with "Ask first": the person says yes to the new parts, or leaves them out and the swarm still finishes', async () => {
  for (const yes of [true, false]) {
    const t = setup({
      approval: 'ask',
      script: script({
        planText: ({ body }) => (isFollow(body) ? '{"tasks":[{"id":"x","title":"Docs","scope":["d.md"]}],"replaces":["b"]}' : plan([{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }])),
        worker: ({ sess, api }) => (sess.info.metadata.node === 'b' ? api.fail({ name: 'APIError', data: { statusCode: 400, message: 'No' } }) : api.say(report())),
      }),
    });
    const s = await t.start();
    await review(t.ctl, s.id);
    t.ctl.approve(s.id);
    const again = await waitFor(() => { const x = t.ctl.get(s.id); return x.phase === 'review' && x.round === 1 && x; }, 4000, 'the second review');
    assert.equal(agent(again, 'x').status, 'queued');
    assert.equal(agent(again, 'b').replaced, 1);
    if (yes) t.ctl.approve(s.id); else await t.ctl.cancel(s.id);
    const snap = await finished(t.ctl, s.id);
    assert.equal(snap.phase, 'done');
    assert.equal(agent(snap, 'summary').status, 'done');
    assert.equal(agent(snap, 'x')?.status, yes ? 'done' : undefined);
    assert.equal(agent(snap, 'b').replaced, yes ? 1 : 0);
    assert.ok(!agent(snap, yes ? 'summary' : 'check').deps.includes('x'));
  }
});

test('the second look can be stopped (the swarm goes on), and a swarm closed in the middle of one can continue', async () => {
  let release = 0;
  const make = (dataDir) => setup({
    dataDir,
    script: script({
      planText: '',
      worker: ({ sess, api }) => (sess.info.metadata.node === 'b' && sess.turns < 3 ? api.fail({ name: 'APIError', data: { statusCode: 400, message: 'No' } }) : api.say(report())),
    }),
  });
  const wire = (t) => {
    const usual = t.engine.script;
    t.engine.script = async (ctx) => {
      if (ctx.role !== 'lead') return usual(ctx);
      if (!isFollow(ctx.body)) return ctx.api.say(plan([{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }]));
      await ctx.api.wait(release || 3000);
      if (!ctx.api.aborted()) ctx.api.say('{"tasks":[]}');
    };
    return t;
  };
  const looking = (t, s) => waitFor(() => { const x = t.ctl.get(s.id); return x.phase === 'replanning' && agent(x, 'lead').status === 'running' && t.engine.sessions.get(agent(x, 'lead').sessionId).busy; }, 4000, 'the second look');
  const t = wire(make());
  const s = await t.start();
  await looking(t, s);
  await t.ctl.stopAgent(s.id, 'lead');
  const snap = await finished(t.ctl, s.id);
  assert.equal(snap.phase, 'done');
  assert.equal(agent(snap, 'lead').status, 'done');

  const u = wire(make());
  const s2 = await u.start();
  await looking(u, s2);
  await u.ctl.closeAll('app closed', { engine: false });
  assert.equal(u.ctl.get(s2.id).resumable, true, 'the plan was made: what is left can go on');
  release = 5;
  await u.ctl.resume(s2.id);
  const end = await finished(u.ctl, s2.id);
  assert.equal(end.phase, 'done');
  assert.equal(agent(end, 'lead').status, 'done');
});

test('a message to an agent at work goes into its session without a turn of its own, under the same prompt', async () => {
  let go;
  const held = new Promise((r) => { go = r; });
  const t = setup({
    script: script({
      planText: plan([{ id: 'a', title: 'A', scope: ['a.js'] }, { id: 'b', title: 'B', deps: ['a'] }]),
      worker: async ({ sess, api }) => {
        if (sess.info.metadata.node === 'a') { api.tool('read', { filePath: abs('a.js') }); await held; }
        api.say(report());
      },
    }),
  });
  const s = await t.start();
  await waitFor(() => agent(t.ctl.get(s.id), 'a')?.steps, 4000, 'a at work');
  const sid = agent(t.ctl.get(s.id), 'a').sessionId;
  await assert.rejects(t.ctl.tell(s.id, 'a', '   '), /Write a message/);
  await assert.rejects(t.ctl.tell(s.id, 'nobody', 'hi'), /No such agent/);
  await t.ctl.tell(s.id, 'a', 'Use tabs, not spaces.');
  await t.ctl.tell(s.id, 'b', 'Skip the changelog.');
  const all = await t.ctl.tell(s.id, '', 'Keep the public API as it is.');
  assert.equal(all.notes[0].text, 'Keep the public API as it is.');
  go();
  const snap = await finished(t.ctl, s.id);
  const sent = prompts(t.engine, sid);
  assert.equal(sent.length, 3);
  assert.equal(sent[0].noReply, undefined);
  for (const m of sent.slice(1)) {
    assert.equal(m.noReply, true);
    assert.equal(m.agent, 'swarm-worker', 'the engine reads the agent and the prompt off the last message');
    assert.equal(m.system, sent[0].system);
  }
  assert.match(sent[1].parts[0].text, /^Use tabs, not spaces\./);
  // Not started yet: with its brief. For the whole swarm: in the prompt of everyone who starts later.
  const b = prompts(t.engine, agent(snap, 'b').sessionId)[0];
  assert.match(b.parts[0].text, /The person added:\n- Skip the changelog\./);
  assert.match(b.system, /What the person told the whole swarm:\n- Keep the public API as it is\./);
  assert.deepEqual(agent(snap, 'a').told.map((x) => x.text), ['Use tabs, not spaces.', 'Keep the public API as it is.']);
  assert.match(prompts(t.engine, CHAT).at(-1).parts[0].text, /Keep the public API as it is\./);
  await assert.rejects(t.ctl.tell(s.id, 'a', 'More'), /has ended/);
});

test('a message that lands as the turn ends is not lost, and one to a finished part starts it again', async () => {
  let node;
  const t = setup({
    script: script({
      planText: plan([{ id: 'a', title: 'A' }, { id: 'slow', title: 'Slow' }]),
      worker: async ({ sess, api }) => {
        if (sess.info.metadata.node === 'slow') { await api.wait(400); return api.say(report()); }
        api.say(report());
        // Said after its last words, before the engine calls the session idle.
        if (sess.turns === 1) { node = sess; await t.ctl.tell(t.id, 'a', 'One more thing: rename x.'); }
      },
    }),
  });
  const s = await t.start();
  t.id = s.id;
  await waitFor(() => node && node.turns === 2 && agent(t.ctl.get(s.id), 'a').status === 'done', 4000, 'the turn for the message');
  const sid = node.info.id;
  assert.match(prompts(t.engine, sid)[2].parts[0].text, /Take the message above into account/);
  await t.ctl.tell(s.id, 'a', 'And y.');
  await waitFor(() => node.turns === 3 && agent(t.ctl.get(s.id), 'a').status === 'done', 4000, 'the part to go on');
  assert.match(prompts(t.engine, sid)[3].parts[0].text, /^And y\./);
  assert.equal((await finished(t.ctl, s.id)).phase, 'done');
});

test('changing a plan that waits for a yes: the lead plans again; without a usable answer the plan stays', async () => {
  let answer = plan([{ id: 'a', title: 'Only this' }]);
  const t = setup({ approval: 'ask', script: script({ planText: ({ body, sess }) => { if (sess.turns > 1) assert.match(body.parts[0].text, /Leave the docs alone/); return sess.turns > 1 ? answer : plan([{ id: 'a', title: 'A' }, { id: 'b', title: 'Docs' }]); } }) });
  const s = await t.start();
  await review(t.ctl, s.id);
  await t.ctl.tell(s.id, '', 'Leave the docs alone.');
  let snap = await waitFor(() => { const x = t.ctl.get(s.id); return x.phase === 'review' && !agent(x, 'b') && x; }, 4000, 'the new plan');
  assert.equal(agent(snap, 'a').title, 'Only this');
  assert.deepEqual(agent(snap, 'check').deps, ['a']);
  answer = 'No.';
  await t.ctl.tell(s.id, 'lead', 'Leave the docs alone, again.');
  snap = await waitFor(() => { const x = t.ctl.get(s.id); return x.phase === 'review' && x; }, 4000, 'the plan as it was');
  assert.equal(agent(snap, 'a').title, 'Only this');
  assert.match(agent(snap, 'lead').activity.at(-1).text, /Kept the plan as it was/);
  t.ctl.approve(s.id);
  assert.equal((await finished(t.ctl, s.id)).phase, 'done');
});

test('Try again: a failed part goes on in its own session, and what was skipped because of it runs after all', async () => {
  let tries = 0;
  const t = setup({
    script: script({
      planText: plan([{ id: 'a', title: 'A' }, { id: 'b', title: 'B', deps: ['a'] }, { id: 'slow', title: 'Slow' }]),
      worker: async ({ sess, api }) => {
        const node = sess.info.metadata.node;
        if (node === 'slow') await api.wait(500);
        if (node === 'a' && (tries += 1) === 1) return api.fail({ name: 'APIError', data: { statusCode: 400, message: 'Context too long' } });
        api.say(report());
      },
    }),
  });
  const s = await t.start();
  const failed = await waitFor(() => { const x = t.ctl.get(s.id); return agent(x, 'b')?.status === 'skipped' && x; }, 4000, 'b skipped');
  assert.equal(agent(failed, 'a').status, 'failed');
  await assert.rejects(t.ctl.retry(s.id, 'slow'), /not one to try again/);
  await assert.rejects(t.ctl.retry(s.id, 'check'), /No such part/);
  t.gate.stopped.add(agent(failed, 'a').sessionId);
  await t.ctl.retry(s.id, 'a');
  const snap = await finished(t.ctl, s.id);
  assert.deepEqual(['a', 'b', 'slow'].map((x) => agent(snap, x).status), ['done', 'done', 'done']);
  assert.equal(agent(snap, 'a').sessionId, agent(failed, 'a').sessionId);
  assert.match(prompts(t.engine, agent(snap, 'a').sessionId)[1].parts[0].text, /asked you to go on[\s\S]*Context too long/);
  assert.ok(!t.gate.stopped.has(agent(snap, 'a').sessionId), 'the gate lets it work again');
  await assert.rejects(t.ctl.retry(s.id, 'a'), /Continue it instead/);
});

test('the part that holds up the most starts first, and "at once" comes back up after a quiet while', async () => {
  const started = [];
  const t = setup({ limits: { atOnce: 1 }, script: script({ planText: plan([{ id: 'alone', title: 'Alone' }, { id: 'root', title: 'Root' }, { id: 'x', title: 'X', deps: ['root'] }, { id: 'y', title: 'Y', deps: ['x'] }]), worker: ({ sess, api }) => { started.push(sess.info.metadata.node); api.say(report()); } }) });
  await finished(t.ctl, (await t.start()).id);
  assert.deepEqual(started, ['root', 'x', 'alone', 'y']);

  let skew = 0;
  const clock = { now: () => Date.now() + skew, setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (x) => clearTimeout(x) };
  const u = setup({ clock, limits: { atOnce: 3 }, script: script({ planText: plan([{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }]), worker: async ({ sess, api }) => { if (sess.info.metadata.node === 'a') api.retrying('429 Too many requests'); await api.wait(600); if (!api.aborted()) api.say(report()); } }) });
  const s = await u.start();
  await waitFor(() => u.ctl.get(s.id).atOnceNow === 2, 4000, 'one fewer');
  skew = 60000;
  await sleep(60);
  assert.equal(u.ctl.get(s.id).atOnceNow, 2, 'not yet');
  // While a call still waits out the limits nothing is added.
  skew = 3 * 60000;
  await sleep(60);
  assert.equal(u.ctl.get(s.id).atOnceNow, 2, 'an agent is still waiting');
  u.engine.ev('session.status', { sessionID: agent(u.ctl.get(s.id), 'a').sessionId, status: { type: 'busy' } });
  await waitFor(() => u.ctl.get(s.id).atOnceNow === 3, 4000, 'one more again');
  await finished(u.ctl, s.id);
});

test('what the viewer is told: last words, to-do list, lines changed, kinds of steps, context, and the line of time', async () => {
  let go;
  const held = new Promise((r) => { go = r; });
  const t = setup({
    script: script({
      planText: plan([{ id: 'a', title: 'A', scope: ['a.js', 'n.js'] }]),
      worker: async ({ sess, api, engine }) => {
        const sid = sess.info.id;
        engine.ev('todo.updated', { sessionID: sid, todos: [{ content: 'Read it', status: 'completed', priority: 'high' }, { content: 'Change it', status: 'in_progress' }, { content: '' }] });
        api.tool('read', { filePath: abs('a.js') });
        api.tool('edit', { filePath: abs('a.js') }, 'completed', { metadata: { filediff: { file: abs('a.js'), additions: 3, deletions: 1 } } });
        api.tool('edit', { filePath: abs('a.js') }, 'completed', { metadata: { filediff: { file: abs('a.js'), additions: 2, deletions: 0 } } });
        api.tool('write', { filePath: abs('n.js'), content: 'x\ny\n' }, 'completed', { metadata: { exists: false } });
        api.tool('bash', { command: 'npm test' }, 'error', { error: 'no' });
        const m = api.say('', { tokens: { input: 1000, output: 5, reasoning: 0, cache: { read: 20000, write: 500 } } });
        engine.ev('message.part.updated', { part: { id: 'prt_words', type: 'reasoning', text: '', sessionID: sid, messageID: m.info.id } });
        engine.ev('message.part.delta', { sessionID: sid, messageID: m.info.id, partID: 'prt_words', field: 'text', delta: 'The tests fail. ' });
        engine.ev('message.part.delta', { sessionID: sid, messageID: m.info.id, partID: 'prt_other', field: 'text', delta: 'not this' });
        engine.ev('message.part.delta', { sessionID: sid, messageID: m.info.id, partID: 'prt_words', field: 'text', delta: 'I will look at **a.js** first' });
        await held;
        api.say(report());
      },
    }),
  });
  const s = await t.start();
  // From the updates the window gets: words that come right after others, with none following, are not held back.
  const a = await waitFor(() => { const x = t.updates.length && agent(t.updates.at(-1), 'a'); return x && /first$/.test(x.say) && x; }, 4000, 'its words');
  assert.equal(a.say, 'The tests fail. I will look at a.js first');
  assert.equal(a.sayKind, 'reasoning');
  assert.deepEqual(a.todo, [{ text: 'Read it', status: 'completed' }, { text: 'Change it', status: 'in_progress' }]);
  assert.deepEqual(a.changes, [{ file: 'a.js', add: 5, del: 1 }, { file: 'n.js', add: 2, del: 0 }]);
  assert.deepEqual(a.calls, { read: 1, edit: 3, run: 0, search: 0, web: 0, act: 0, other: 0, failed: 1 });
  assert.equal(a.context, 21500);
  assert.deepEqual(a.marks.map((m) => m[1]), ['read', 'edit', 'edit', 'edit', 'failed']);
  go();
  const end = agent(await finished(t.ctl, s.id), 'a');
  assert.equal(end.say, '', 'an agent that ended says nothing any more');
  assert.ok(end.spans.length === 1 && end.spans[0][1] >= end.spans[0][0] && end.spans[0][0] >= end.startedAt, 'one stretch of work, ended');
  assert.deepEqual(agent(JSON.parse(fs.readFileSync(path.join(t.dataDir, `${s.id}.json`), 'utf8')).snapshot, 'a').changes, end.changes);
  assert.equal(lastWords('```json\n{"tasks":[1'), '', 'code and JSON are not words');
  assert.deepEqual(linesOf({ tool: 'write', state: { input: { filePath: 'x', content: 'a' }, metadata: { exists: true } } }), [], 'an overwritten file: its lines are not known');
});

// ---------- doing things: a chat's swarm, the browser, the apps, pictures ----------

const can = () => ({ browser: true, apps: true, pictures: true });
const sessionOf = (t, node) => t.engine.calls.find((c) => c.method === 'POST' && c.path === '/session' && c.body.metadata && c.body.metadata.node === node);
const promptOf = (t, node) => t.engine.calls.find((c) => /prompt_async$/.test(c.path) && c.body.system && c.path.includes([...t.engine.sessions.values()].find((x) => (x.info.metadata || {}).node === node).info.id));

test('a swarm in a chat acts: it follows the approval setting, runs commands, and keeps its files in a folder of its own', async () => {
  const seen = {};
  const t = setup({ can, approval: 'auto', script: script({
    planText: plan([{ id: 'a', title: 'A', scope: ['notes.md', '.'], kind: 'edit' }]),
    worker: async ({ api, sess }) => {
      const base = sess.info.metadata.swarm.replace('swm_', 'swarm-');
      seen.base = base;
      seen.own = await api.ask({ permission: 'edit', metadata: { filepath: path.join(DIR, base, 'notes.md') } });
      seen.other = await api.ask({ permission: 'edit', metadata: { filepath: path.join(DIR, 'someone-elses.md') } });
      seen.run = await api.ask({ permission: 'bash', patterns: ['node x.js'], metadata: { command: 'node x.js' } });
      api.say('Did: wrote notes.md. Checked: read it. Left: none.');
    },
    summary: ({ api, text }) => { seen.summary = text; api.say('Done.'); },
  }) });
  const s = await t.start({ where: 'chat', agent: 'chat' });
  assert.equal(s.approval, 'auto');
  const snap = await finished(t.ctl, s.id);
  assert.equal(snap.phase, 'done');
  assert.deepEqual(agent(snap, 'a').scope, [`${seen.base}/notes.md`, seen.base], 'every file goes under the swarm\'s own folder');
  assert.deepEqual([seen.own.reply, seen.other.reply, seen.run.reply], ['once', 'reject', 'once']);
  assert.ok(seen.summary.includes(path.join(DIR, seen.base)), 'the answer can say where the files are');
  assert.match(promptOf(t, 'lead').body.system, /There is no project folder/);
});

test('one part at a time holds the browser, and one the apps; the parts that need neither go on meanwhile', async () => {
  const on = { browser: 0, apps: 0 };
  const most = { browser: 0, apps: 0 };
  const uses = { a: ['browser'], b: ['browser'], c: ['apps'], d: ['browser', 'apps'], e: [], f: [] };
  let together = 0;
  let now = 0;
  const t = setup({ can, approval: 'auto', script: script({
    planText: plan(Object.entries(uses).map(([id, u]) => ({ id, title: id.toUpperCase(), kind: 'act', uses: u, scope: [] }))),
    worker: async ({ api, sess }) => {
      const mine = uses[sess.info.metadata.node];
      together = Math.max(together, ++now);
      for (const u of mine) most[u] = Math.max(most[u], ++on[u]);
      await api.wait(25);
      for (const u of mine) on[u] -= 1;
      now -= 1;
      api.say('Did: it. Checked: looked. Left: none.');
    },
  }) });
  const s = await t.start({ limits: { atOnce: 5 } });
  const snap = await finished(t.ctl, s.id);
  assert.equal(snap.phase, 'done');
  assert.deepEqual(snap.agents.filter((a) => a.role === 'worker').map((a) => a.status), Array(6).fill('done'), 'nobody waits for ever');
  assert.deepEqual(most, { browser: 1, apps: 1 });
  assert.ok(together >= 3, `the others worked meanwhile: ${together}`);
  const waited = t.updates.flatMap((u) => u.agents).filter((a) => a.id === 'b' && a.waitsOn);
  assert.ok(waited.length && waited.every((a) => a.waitsOn === 'browser' && a.status === 'queued'), 'the viewer is told what it waits for');
  assert.equal(agent(snap, 'b').waitsOn, '');
});

test('a part gets the tools its plan names and this computer has, with the rules for acting for the person', async () => {
  const tasks = [{ id: 'a', title: 'Post it', kind: 'act' }, { id: 'b', title: 'Pictures', kind: 'edit', uses: ['images', 'nonsense'], scope: ['pics'] }, { id: 'c', title: 'Look', kind: 'research' }];
  const t = setup({ can, approval: 'auto', script: script({ planText: plan(tasks) }) });
  const snap = await finished(t.ctl, (await t.start()).id);
  assert.deepEqual(['a', 'b', 'c'].map((x) => agent(snap, x).uses), [['browser'], ['pictures'], []], 'an act that names nothing gets the browser');
  const has = (id, perm) => sessionOf(t, id).body.permission.some((r) => r.permission === perm && r.action === 'allow');
  assert.ok(has('a', 'web_browser_click') && !has('a', 'media_create_image') && !has('a', 'computer_click'));
  assert.ok(has('b', 'media_create_image') && !has('b', 'web_browser_click'));
  assert.deepEqual(sessionOf(t, 'c').body.permission, [{ permission: 'edit', pattern: '*', action: 'ask' }]);
  const words = promptOf(t, 'a').body.system;
  assert.match(words, /You have the browser/);
  assert.match(words, /Leave these to the person: signing in, making an account, a CAPTCHA, a code, paying/);
  assert.match(words, /Needs you:/);
  assert.match(promptOf(t, 'lead').body.system, /wants the task done, not described/);
  // A computer without a browser: the plan is not told of one, and nothing is given.
  const t2 = setup({ can: () => ({ pictures: true }), approval: 'auto', script: script({ planText: plan([{ id: 'a', title: 'A', kind: 'act', uses: ['browser', 'apps'] }]) }) });
  assert.deepEqual(agent(await finished(t2.ctl, (await t2.start()).id), 'a').uses, []);
  assert.doesNotMatch(promptOf(t2, 'lead').body.system, /"browser" \(/);
  // A swarm that only reads gives nothing out.
  const t3 = setup({ can, approval: 'auto', script: script({ planText: plan(tasks) }) });
  const ro = await finished(t3.ctl, (await t3.start({ agent: 'plan' })).id);
  assert.ok(ro.agents.every((a) => !a.uses.length));
  assert.ok(!sessionOf(t3, 'a').body.permission.some((r) => r.action === 'allow'));
});

test('planned as research only: the lead is asked once whether something was to be done, and adds the parts that do it', async () => {
  let looks = 0;
  const t = setup({ can, approval: 'auto', script: script({
    planText: ({ text }) => {
      if (!/What each part reported/.test(text)) return plan([{ id: 'a', title: 'Plan the page', kind: 'research' }]);
      looks += 1;
      assert.match(text, /only looked things up and wrote reports/);
      return plan([{ id: 'f1', title: 'Make the page', kind: 'edit', scope: ['page.html'] }]);
    },
    worker: async ({ api, sess }) => {
      if (sess.info.metadata.node === 'f1') await api.ask({ permission: 'edit', metadata: { filepath: path.join(DIR, 'page.html') } });
      api.say('Did: it. Checked: yes. Needs you: sign in at https://site.example. Left: none.');
    },
  }) });
  const snap = await finished(t.ctl, (await t.start()).id);
  assert.equal(looks, 1, 'once');
  assert.deepEqual(agent(snap, 'f1').files, ['page.html']);
});

test('"Ask first": a click asks the person in words, and "Allow commands" does not cover it', async () => {
  const got = {};
  const t = setup({ can, approval: 'ask', script: script({
    planText: plan([{ id: 'a', title: 'A', kind: 'act', uses: ['browser'] }]),
    worker: async ({ api }) => {
      api.tool('web_browser_click', { element: 'Send button', target: 'e3' }, 'running');
      got.click = await api.ask({ permission: 'web_browser_click', patterns: ['*'] });
      api.say('Did: it. Checked: yes. Left: none.');
    },
  }) });
  const s = await t.start();
  await waitFor(() => t.ctl.get(s.id).phase === 'review', 4000, 'the plan');
  t.ctl.approve(s.id);
  await waitFor(() => t.ctl.get(s.id).waiting === 1, 4000, 'the question');
  assert.equal(agent(t.ctl.get(s.id), 'a').permission.title, 'Click in the browser: Send button');
  await t.ctl.allowCommands(s.id, true);
  assert.equal(t.ctl.get(s.id).waiting, 1, 'still the person\'s to answer');
  await t.ctl.answer(s.id, agent(t.ctl.get(s.id), 'a').permission.id, 'once');
  const snap = await finished(t.ctl, s.id);
  assert.equal(got.click.reply, 'once');
  assert.equal(snap.phase, 'done');
});
