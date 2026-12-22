'use strict';
// Linked ACP agents (src/main/linked/acp.js, acp-agents.js) against a stand-in agent (test/fakes/fake-acp.js) that
// speaks the Agent Client Protocol's agent side: no network, no account. Covers presets and profiles, streaming,
// permissions in each approval mode, exyle's own card for a write made without asking, files kept inside the task's
// folder, Stop (session/cancel), resume with session/load (and without it), Undo through checkpoints, two profiles.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Profiles, label } = require('../src/main/linked/profiles');
const cli = require('../src/main/linked/cli');
const acpAgents = require('../src/main/linked/acp-agents');
const { inside } = require('../src/main/linked/acp');
const { LinkedTasks } = require('../src/main/linked/tasks');
const { Checkpoints } = require('../src/main/checkpoints');

const FAKE = path.join(__dirname, 'fakes', 'fake-acp.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let hasGit = true;
try {
  execFileSync('git', ['--version'], { stdio: 'ignore' });
} catch {
  hasGit = false;
}

const open = [];
test.afterEach(async () => {
  for (const tasks of open.splice(0)) await tasks.closeAll().catch(() => {});
});

function setup({ control = 'ask', env: more = {}, checkpoints = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-acp-'));
  const data = path.join(root, 'data');
  const project = path.join(root, 'project');
  const chats = path.join(root, 'chats');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(chats, { recursive: true });
  fs.writeFileSync(path.join(project, 'notes.txt'), 'one\ntwo\nthree\n');
  fs.writeFileSync(path.join(root, 'outside.txt'), 'secret');
  const logFile = path.join(root, 'cli.log');
  const env = { ...process.env, EXYLE_GEMINI_BIN: FAKE, EXYLE_KIRO_BIN: FAKE, EXYLE_QWEN_BIN: FAKE, FAKE_CLI_LOG: logFile, ...more };
  const profiles = new Profiles({ dir: data });
  const ctx = { control };
  const events = [];
  const cp = checkpoints ? new Checkpoints({ dataDir: path.join(data, 'checkpoints') }) : null;
  const tasks = new LinkedTasks({ dir: data, profiles, chatsDir: () => chats, control: () => ctx.control, env, version: '9.9.9', checkpoints: cp });
  tasks.on('event', (ev, where) => events.push({ ...ev, where }));
  open.push(tasks);
  const log = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { root, data, project, chats, env, profiles, tasks, events, ctx, log };
}

async function until(fn, ms = 8000, what = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for ${what}`);
}
const turns = (s, sid) => s.events.filter((e) => e.type === 'session.idle' && e.properties.sessionID === sid).length;
async function say(s, sid, text, agent = 'build') {
  const before = turns(s, sid);
  await s.tasks.call('POST', `/session/${sid}/prompt_async`, { parts: [{ type: 'text', text }], agent }, s.project);
  return before;
}
const idleAfter = (s, sid, before, ms = 8000) => until(() => turns(s, sid) > before && !s.tasks.tasks.get(sid).busy, ms, 'idle');
const lastAnswer = (s, sid) => {
  const m = s.tasks.tasks.get(sid).messages.filter((x) => x.info.role === 'assistant').pop();
  return m ? m.parts.filter((p) => p.type === 'text').map((p) => p.text).join('') : '';
};
const asked = (s, sid) => s.events.filter((e) => e.type === 'permission.asked' && e.properties.sessionID === sid).map((e) => e.properties);
const newTask = (s, p, dir) => s.tasks.call('POST', '/session', { title: 'T', linked: `linked:${p.id}` }, dir || s.project);

test('presets and profiles: Gemini gets a folder per profile, agents without one use this computer\'s sign-in, Other takes a command', async () => {
  const s = setup();
  const a = s.profiles.add({ vendor: 'acp', agent: 'gemini', name: 'Work' });
  const b = s.profiles.add({ vendor: 'acp', agent: 'gemini', name: 'Personal' });
  assert.equal(label(a), 'Gemini · Work');
  assert.notEqual(s.profiles.env(a).GEMINI_CLI_HOME, s.profiles.env(b).GEMINI_CLI_HOME);
  assert.ok(fs.existsSync(s.profiles.env(a).GEMINI_CLI_HOME));
  const q = s.profiles.add({ vendor: 'acp', agent: 'qwen', name: '' });
  assert.equal(q.useDefault, true);
  assert.equal(s.profiles.home(q), '');
  assert.throws(() => s.profiles.add({ vendor: 'acp', agent: 'qwen', name: 'Again' }), /one is enough/);
  assert.throws(() => s.profiles.add({ vendor: 'acp', agent: 'nope', name: 'x' }), /Pick an agent/);
  assert.throws(() => s.profiles.add({ vendor: 'acp', agent: 'other', name: 'x', command: 'a | b' }), /plain command/);
  const o = s.profiles.add({ vendor: 'acp', agent: 'other', name: 'Mine', command: 'npx -y pi-acp' });
  assert.equal(label(o), 'pi-acp · Mine');
  assert.deepEqual(acpAgents.split('"C:\\My Tools\\agent.exe" --acp'), ['C:\\My Tools\\agent.exe', '--acp']);
  // Every preset names its ACP start command and install page.
  for (const [k, p] of Object.entries(acpAgents.PRESETS)) if (k !== 'other') assert.ok(p.args.length && /^https:\/\//.test(p.install), k);
  // Kept across a restart.
  assert.equal(new Profiles({ dir: s.data }).all().length, 4);
  // Detection: installed, version from its documented flag; sign-in is not guessed (null) where none is documented.
  const r = await cli.checkAcp(acpAgents.PRESETS.gemini, acpAgents.command(a, s.env, cli.findBin).bin, s.profiles.env(a, s.env));
  assert.deepEqual([r.installed, r.version, r.signedIn], [true, '1.2.3', null]);
  const none = await cli.checkAcp(acpAgents.PRESETS.gemini, '', {});
  assert.equal(none.installed, false);
  // Sign-in: the agent's own login in a terminal script, with the profile's folder set.
  const login = cli.openLogin({ vendor: 'acp-gemini', bin: FAKE, args: [], who: 'Gemini CLI', hint: 'Pick "Sign in with Google".', homeVar: 'GEMINI_CLI_HOME', home: s.profiles.home(b), dir: path.join(s.data, 'linked', 'sign-in') });
  const script = fs.readFileSync(login.script, 'utf8');
  assert.ok(script.includes(s.profiles.home(b)) && script.includes('GEMINI_CLI_HOME') && script.includes('Gemini CLI'));
});

test('streams an answer, thought and plan; initialize and session/new follow the spec; two profiles stay apart', async () => {
  const s = setup();
  const a = s.profiles.add({ vendor: 'acp', agent: 'gemini', name: 'Work' });
  const b = s.profiles.add({ vendor: 'acp', agent: 'gemini', name: 'Personal' });
  const ta = await newTask(s, a);
  const tb = await newTask(s, b);
  assert.match(ta.id, /^ses_lk/);
  assert.equal(ta.linked.label, 'Gemini · Work');
  let n = await say(s, ta.id, 'hello there');
  await idleAfter(s, ta.id, n);
  n = await say(s, tb.id, 'hi');
  await idleAfter(s, tb.id, n);
  assert.equal(lastAnswer(s, ta.id), `Hello from fake ACP ${a.id} (project): hello there`);
  assert.equal(lastAnswer(s, tb.id), `Hello from fake ACP ${b.id} (project): hi`);
  assert.ok(s.events.filter((e) => e.type === 'message.part.delta').length > 5, 'text arrives in pieces');
  const parts = s.tasks.tasks.get(ta.id).messages[1].parts;
  assert.ok(parts.some((p) => p.type === 'reasoning' && p.text === 'Thinking about it.'));
  const plan = parts.find((p) => p.type === 'tool' && p.tool === 'todowrite');
  assert.match(plan.state.output, /\[x\] Read the message\n\[~\] Answer it/);
  assert.equal(s.tasks.tasks.get(ta.id).messages[1].info.modelID, 'Gemini · Work');
  assert.match(s.tasks.tasks.get(ta.id).info.native, /^fake-acp-/);
  const init = s.log().find((l) => l.method === 'initialize');
  assert.equal(init.params.protocolVersion, 1);
  assert.deepEqual(init.params.clientCapabilities, { fs: { readTextFile: true, writeTextFile: true }, terminal: false });
  const sn = s.log().find((l) => l.method === 'session/new');
  assert.equal(sn.params.cwd, s.project);
  assert.deepEqual(sn.params.mcpServers, []);
  assert.ok(s.log().some((l) => l.args && l.args.includes('--acp')), 'started with --acp');
  await s.tasks.closeAll();
});

test('permissions: Ask first shows cards (once, always), Read only / Plan / chats refuse, Don\'t ask allows', async () => {
  const s = setup();
  const p = s.profiles.add({ vendor: 'acp', agent: 'gemini', name: 'Work' });
  const t = await newTask(s, p);
  // Ask first: a card for the edit; "Allow once" writes the file.
  let n = await say(s, t.id, 'EDIT a.txt first');
  let card = await until(() => asked(s, t.id)[0], 8000, 'card');
  assert.equal(card.permission, 'edit');
  assert.equal(card.metadata.who, 'Gemini · Work');
  assert.equal(s.tasks.merge('GET', '/permission', [], s.project).length, 1);
  await s.tasks.call('POST', `/permission/${card.id}/reply`, { reply: 'once' }, s.project);
  await idleAfter(s, t.id, n);
  assert.equal(fs.readFileSync(path.join(s.project, 'a.txt'), 'utf8'), 'first');
  assert.match(lastAnswer(s, t.id), /Wrote a\.txt \(yes\)/);
  // A command asks as "bash"; "Always for this task" picks allow_always, and the next edit is not asked about.
  n = await say(s, t.id, 'RUN make build');
  card = await until(() => asked(s, t.id)[1], 8000, 'second card');
  assert.equal(card.permission, 'bash');
  await s.tasks.call('POST', `/permission/${card.id}/reply`, { reply: 'reject' }, s.project);
  await idleAfter(s, t.id, n);
  assert.match(lastAnswer(s, t.id), /Not allowed to run make/);
  n = await say(s, t.id, 'EDIT b.txt second');
  card = await until(() => asked(s, t.id)[2], 8000, 'third card');
  await s.tasks.call('POST', `/permission/${card.id}/reply`, { reply: 'always' }, s.project);
  await idleAfter(s, t.id, n);
  assert.match(lastAnswer(s, t.id), /Wrote b\.txt \(yes-always\)/);
  n = await say(s, t.id, 'EDIT c.txt third');
  await idleAfter(s, t.id, n);
  assert.equal(asked(s, t.id).length, 3, 'always: no new card');
  assert.equal(fs.readFileSync(path.join(s.project, 'c.txt'), 'utf8'), 'third');
  // Read only: refused without a card, nothing written; a write without asking is refused too.
  s.ctx.control = 'off';
  n = await say(s, t.id, 'EDIT d.txt nope');
  await idleAfter(s, t.id, n);
  assert.ok(!fs.existsSync(path.join(s.project, 'd.txt')));
  assert.match(lastAnswer(s, t.id), /Not allowed to edit d\.txt/);
  n = await say(s, t.id, 'WRITE d.txt nope');
  await idleAfter(s, t.id, n);
  assert.match(lastAnswer(s, t.id), /Could not write d\.txt: .*Read only/);
  assert.ok(!fs.existsSync(path.join(s.project, 'd.txt')));
  // Plan (with Ask first on) refuses the same way.
  s.ctx.control = 'ask';
  n = await say(s, t.id, 'EDIT e.txt nope', 'plan');
  await idleAfter(s, t.id, n);
  assert.ok(!fs.existsSync(path.join(s.project, 'e.txt')));
  assert.equal(asked(s, t.id).length, 3);
  // Don't ask: allowed without a card, in a fresh task.
  s.ctx.control = 'always';
  const t2 = await newTask(s, p);
  n = await say(s, t2.id, 'EDIT f.txt yes');
  await idleAfter(s, t2.id, n);
  assert.equal(fs.readFileSync(path.join(s.project, 'f.txt'), 'utf8'), 'yes');
  assert.equal(asked(s, t2.id).length, 0);
  // A plain chat (no folder) is read only whatever the setting.
  const t3 = await newTask(s, p, s.chats);
  n = await s.tasks.call('POST', `/session/${t3.id}/prompt_async`, { parts: [{ type: 'text', text: 'EDIT g.txt no' }], agent: 'chat' }, s.chats).then(() => 0);
  await idleAfter(s, t3.id, n);
  assert.ok(!fs.existsSync(path.join(s.chats, 'g.txt')));
  const outcomes = s.log().filter((l) => l.method === 'permission-answer').map((l) => l.outcome.optionId || l.outcome.outcome);
  assert.deepEqual(outcomes, ['yes', 'no', 'yes-always', 'yes', 'no', 'no', 'yes', 'no']);
  await s.tasks.closeAll();
});

test('a write made without asking gets exyle\'s own card in Ask first; files stay inside the task\'s folder', async () => {
  const s = setup();
  const p = s.profiles.add({ vendor: 'acp', agent: 'gemini', name: 'Work' });
  const t = await newTask(s, p);
  let n = await say(s, t.id, 'WRITE w.txt hello');
  const card = await until(() => asked(s, t.id)[0], 8000, 'card');
  assert.equal(card.permission, 'edit');
  assert.ok(card.patterns[0].endsWith('w.txt'));
  await s.tasks.call('POST', `/permission/${card.id}/reply`, { reply: 'reject' }, s.project);
  await idleAfter(s, t.id, n);
  assert.match(lastAnswer(s, t.id), /Could not write w\.txt: The person declined/);
  assert.ok(!fs.existsSync(path.join(s.project, 'w.txt')));
  // Reading: inside works (with line and limit), outside is refused.
  n = await say(s, t.id, 'READ notes.txt');
  await idleAfter(s, t.id, n);
  assert.match(lastAnswer(s, t.id), /Read notes\.txt: one\ntwo\nthree/);
  n = await say(s, t.id, `READ ${path.join(s.root, 'outside.txt')}`);
  await idleAfter(s, t.id, n);
  assert.match(lastAnswer(s, t.id), /Could not read .*only lets the agent use files in this task's folder/);
  assert.doesNotMatch(lastAnswer(s, t.id), /secret/);
  // Writing outside, even in Don't ask, is refused.
  s.ctx.control = 'always';
  n = await say(s, t.id, 'WRITE ../evil.txt x');
  await idleAfter(s, t.id, n);
  assert.ok(!fs.existsSync(path.join(s.root, 'evil.txt')));
  assert.throws(() => inside(s.project, 'relative.txt'), /absolute/);
  assert.equal(inside(s.project, path.join(s.project, 'new', 'x.txt')), path.join(fs.realpathSync.native(s.project), 'new', 'x.txt'));
  await s.tasks.closeAll();
});

test('Stop: session/cancel ends the turn as interrupted, and an open question is answered "cancelled"', async () => {
  const s = setup();
  const p = s.profiles.add({ vendor: 'acp', agent: 'gemini', name: 'Work' });
  const t = await newTask(s, p);
  let n = await say(s, t.id, 'SLOW');
  await until(() => lastAnswer(s, t.id).includes('tick 3'), 8000, 'ticks');
  const t0 = Date.now();
  await s.tasks.call('POST', `/session/${t.id}/abort`, {}, s.project);
  await idleAfter(s, t.id, n, 4000);
  assert.ok(Date.now() - t0 < 4000, 'stopped by the agent, not by the 5 s kill');
  const m = s.tasks.tasks.get(t.id).messages.filter((x) => x.info.role === 'assistant').pop();
  assert.equal(m.info.interrupted, true);
  assert.ok(s.log().some((l) => l.method === 'session/cancel'));
  assert.ok(s.tasks.tasks.get(t.id).run && !s.tasks.tasks.get(t.id).run.dead, 'the agent stays up');
  // Stop while a card is open.
  n = await say(s, t.id, 'EDIT x.txt y');
  await until(() => asked(s, t.id)[0], 8000, 'card');
  await s.tasks.call('POST', `/session/${t.id}/abort`, {}, s.project);
  await idleAfter(s, t.id, n, 4000);
  assert.deepEqual(s.log().filter((l) => l.method === 'permission-answer').pop().outcome, { outcome: 'cancelled' });
  assert.ok(!fs.existsSync(path.join(s.project, 'x.txt')));
  await s.tasks.closeAll();
});

test('resume: session/load reopens the conversation (its replay is not shown again); without loadSession a note says so', async () => {
  const s = setup();
  const p = s.profiles.add({ vendor: 'acp', agent: 'gemini', name: 'Work' });
  const t = await newTask(s, p);
  let n = await say(s, t.id, 'hello');
  await idleAfter(s, t.id, n);
  const native = s.tasks.tasks.get(t.id).info.native;
  await s.tasks.reap(Date.now() + 60 * 60 * 1000); // idle agents are ended
  assert.equal(s.tasks.tasks.get(t.id).run, null);
  n = await say(s, t.id, 'MEMORY');
  await idleAfter(s, t.id, n);
  assert.equal(lastAnswer(s, t.id), 'This session has seen 1 earlier messages.');
  const load = s.log().find((l) => l.method === 'session/load');
  assert.equal(load.params.sessionId, native);
  assert.equal(s.tasks.tasks.get(t.id).info.native, native);
  const all = s.tasks.tasks.get(t.id).messages.flatMap((m) => m.parts.map((x) => x.text || '')).join('\n');
  assert.doesNotMatch(all, /REPLAYED/);
  await s.tasks.closeAll();

  const s2 = setup({ env: { FAKE_ACP_NOLOAD: '1' } });
  const p2 = s2.profiles.add({ vendor: 'acp', agent: 'gemini', name: 'Work' });
  const t2 = await newTask(s2, p2);
  n = await say(s2, t2.id, 'hello');
  await idleAfter(s2, t2.id, n);
  await s2.tasks.reap(Date.now() + 60 * 60 * 1000);
  n = await say(s2, t2.id, 'MEMORY');
  await idleAfter(s2, t2.id, n);
  assert.match(lastAnswer(s2, t2.id), /cannot reopen earlier conversations[\s\S]*seen 0 earlier/);
  assert.ok(!s2.log().some((l) => l.method === 'session/load'));
  await s2.tasks.closeAll();
});

test('sign-in needed: the task says where to sign in; "Other ACP agent" runs the typed command', async () => {
  const s = setup({ env: { FAKE_ACP_AUTH: '1' } });
  const p = s.profiles.add({ vendor: 'acp', agent: 'kiro', name: 'Work' });
  const t = await newTask(s, p);
  await assert.rejects(say(s, t.id, 'hello'), /Kiro CLI needs you to sign in: Settings > Coding agents > Sign in/);
  fs.writeFileSync(path.join(s.profiles.home(p), 'fake-login.json'), '{}');
  const t2 = await newTask(s, p);
  const n = await say(s, t2.id, 'hello');
  await idleAfter(s, t2.id, n);
  assert.match(lastAnswer(s, t2.id), new RegExp(`fake ACP ${p.id}`));
  assert.ok(s.log().some((l) => l.home === s.profiles.home(p) && l.args.includes('acp')), 'KIRO_HOME set, started with acp');

  await s.tasks.closeAll();

  const s2 = setup();
  const o = s2.profiles.add({ vendor: 'acp', agent: 'other', name: 'Mine', command: `"${FAKE}" --acp --flag` });
  assert.equal(label(o), 'fake-acp · Mine');
  const t3 = await newTask(s2, o);
  const n3 = await say(s2, t3.id, 'hi');
  await idleAfter(s2, t3.id, n3);
  assert.match(lastAnswer(s2, t3.id), /Hello from fake ACP default-home \(project\): hi/);
  assert.ok(s2.log().some((l) => l.args && l.args.join(' ') === '--acp --flag'));
});

test('Undo: a file the agent wrote through exyle goes back with the checkpoint', { skip: !hasGit && 'git is not installed' }, async () => {
  const s = setup({ control: 'always', checkpoints: true });
  const p = s.profiles.add({ vendor: 'acp', agent: 'gemini', name: 'Work' });
  const t = await newTask(s, p);
  let n = await say(s, t.id, 'EDIT notes.txt changed');
  await idleAfter(s, t.id, n);
  n = await say(s, t.id, 'WRITE added.txt new file');
  await idleAfter(s, t.id, n);
  assert.equal(fs.readFileSync(path.join(s.project, 'notes.txt'), 'utf8'), 'changed');
  assert.ok(fs.existsSync(path.join(s.project, 'added.txt')));
  const first = s.tasks.tasks.get(t.id).messages.find((m) => m.info.role === 'user');
  const undo = await s.tasks.checkpoints.preview(s.project, t.id, first.info.id, first.info.time.created);
  await s.tasks.call('POST', `/session/${t.id}/revert`, { messageID: first.info.id, previewToken: undo.token }, s.project);
  assert.equal(fs.readFileSync(path.join(s.project, 'notes.txt'), 'utf8').replace(/\r\n/g, '\n'), 'one\ntwo\nthree\n');
  assert.ok(!fs.existsSync(path.join(s.project, 'added.txt')));
  const redo = await s.tasks.checkpoints.preview(s.project, t.id, null, null);
  await s.tasks.call('POST', `/session/${t.id}/unrevert`, { previewToken: redo.token }, s.project);
  assert.equal(fs.readFileSync(path.join(s.project, 'notes.txt'), 'utf8'), 'changed');
  await s.tasks.closeAll();
});
