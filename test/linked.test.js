'use strict';
// Linked accounts (src/main/linked) against stand-ins for `claude` and `codex` (test/fakes): no network, no account.
// Covers profiles (two of each, own folders), detection, streaming, approvals in each mode, Stop, steering, resume,
// and the routing that makes linked tasks look like the engine's own to the window and to a phone.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Profiles, label } = require('../src/main/linked/profiles');
const cli = require('../src/main/linked/cli');
const { LinkedTasks } = require('../src/main/linked/tasks');

const FAKE_CLAUDE = path.join(__dirname, 'fakes', 'fake-claude.js');
const FAKE_CODEX = path.join(__dirname, 'fakes', 'fake-codex.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setup(control = 'ask') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-linked-'));
  const data = path.join(root, 'data');
  const project = path.join(root, 'project');
  const chats = path.join(root, 'chats');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(chats, { recursive: true });
  const logFile = path.join(root, 'cli.log');
  const env = { ...process.env, EXYLE_CLAUDE_BIN: FAKE_CLAUDE, EXYLE_CODEX_BIN: FAKE_CODEX, FAKE_CLI_LOG: logFile };
  const profiles = new Profiles({ dir: data });
  const ctx = { control };
  const events = [];
  const tasks = new LinkedTasks({ dir: data, profiles, chatsDir: () => chats, control: () => ctx.control, env, version: '9.9.9' });
  tasks.on('event', (ev, where) => events.push({ ...ev, where }));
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

const idle = (s, sid) => until(() => s.events.some((e) => e.type === 'session.idle' && e.properties.sessionID === sid && !s.tasks.tasks.get(sid).busy), 8000, 'idle');
const answerText = (s, sid) => s.tasks.tasks.get(sid).messages.filter((m) => m.info.role === 'assistant').flatMap((m) => m.parts.filter((p) => p.type === 'text').map((p) => p.text)).join('\n');
const toolParts = (s, sid) => s.tasks.tasks.get(sid).messages.flatMap((m) => m.parts.filter((p) => p.type === 'tool'));
const send = (s, sid, text, agent = 'build') => s.tasks.call('POST', `/session/${sid}/prompt_async`, { parts: [{ type: 'text', text }], agent }, s.project);

test('profiles: several per vendor, each with its own CLI home; usual sign-in leaves the home alone', () => {
  const s = setup();
  const a = s.profiles.add({ vendor: 'claude-code', name: 'Work' });
  const b = s.profiles.add({ vendor: 'claude-code', name: 'Personal' });
  const c = s.profiles.add({ vendor: 'codex', name: 'Plus' });
  const d = s.profiles.add({ vendor: 'claude-code', name: '', useDefault: true });
  assert.throws(() => s.profiles.add({ vendor: 'claude-code', name: 'work' }), /already/);
  assert.throws(() => s.profiles.add({ vendor: 'claude-code', useDefault: true }), /already linked/);
  assert.throws(() => s.profiles.add({ vendor: 'gemini', name: 'x' }), /Pick Claude, ChatGPT or an agent/);
  assert.notEqual(s.profiles.env(a).CLAUDE_CONFIG_DIR, s.profiles.env(b).CLAUDE_CONFIG_DIR);
  assert.ok(fs.existsSync(s.profiles.env(a).CLAUDE_CONFIG_DIR));
  assert.equal(s.profiles.env(c).CODEX_HOME, path.join(s.data, 'linked', 'homes', c.id));
  assert.equal(s.profiles.env(d, { PATH: 'x' }).CLAUDE_CONFIG_DIR, undefined);
  assert.equal(label(a), 'Claude · Work');
  assert.equal(label(c), 'ChatGPT · Plus');
  // Kept across a restart, and unlinking deletes only the profile's own folder.
  const again = new Profiles({ dir: s.data });
  assert.equal(again.all().length, 4);
  const home = s.profiles.home(a);
  assert.ok(again.remove(a.id));
  assert.ok(!fs.existsSync(home));
  assert.equal(new Profiles({ dir: s.data }).all().length, 3);
});

test('detection: installed, version, and signed in per profile (the CLI is asked, no credential file is read)', async () => {
  const s = setup();
  const a = s.profiles.add({ vendor: 'claude-code', name: 'A' });
  const b = s.profiles.add({ vendor: 'claude-code', name: 'B' });
  const c = s.profiles.add({ vendor: 'codex', name: 'C' });
  fs.writeFileSync(path.join(s.profiles.home(a), 'fake-login.json'), '{}');
  fs.writeFileSync(path.join(s.profiles.home(c), 'fake-login.json'), '{}');
  const envOf = (p) => s.profiles.env(p, cli.cleanEnv(s.env));
  const ra = await cli.check('claude-code', envOf(a));
  const rb = await cli.check('claude-code', envOf(b));
  const rc = await cli.check('codex', envOf(c));
  assert.deepEqual([ra.installed, ra.version, ra.signedIn], [true, '2.9.9', true]);
  assert.equal(rb.signedIn, false);
  assert.deepEqual([rc.installed, rc.version, rc.signedIn, rc.how], [true, '0.200.0', true, 'ChatGPT']);
  const none = await cli.check('codex', { ...s.env, EXYLE_CODEX_BIN: path.join(s.root, 'missing.js') });
  assert.equal(none.installed, false);
  assert.match(none.install, /^https:\/\/developers\.openai\.com/);
  // A parent Claude Code session's variables do not reach the child.
  assert.equal(cli.cleanEnv({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'x', KEEP: 'y' }).CLAUDECODE, undefined);
  assert.equal(cli.cleanEnv({ KEEP: 'y' }).KEEP, 'y');
  // Sign-in is the CLI's own login in a script for a terminal window, with the profile's home set.
  const r = cli.openLogin({ vendor: 'claude-code', bin: FAKE_CLAUDE, homeVar: 'CLAUDE_CONFIG_DIR', home: s.profiles.home(b), dir: path.join(s.data, 'linked', 'sign-in') });
  const script = fs.readFileSync(r.script, 'utf8');
  assert.match(script, /auth login/);
  assert.ok(script.includes(s.profiles.home(b)));
});

test('Claude Code: streams an answer, keeps the session id, and resumes it after a restart', async () => {
  const s = setup();
  const p = s.profiles.add({ vendor: 'claude-code', name: 'Work' });
  const info = await s.tasks.call('POST', '/session', { title: 'Hello', linked: `linked:${p.id}` }, s.project);
  assert.match(info.id, /^ses_lk/);
  assert.equal(info.linked.label, 'Claude · Work');
  assert.ok(s.events.some((e) => e.type === 'session.created' && e.where === 'project'));
  await send(s, info.id, 'hello there');
  await idle(s, info.id);
  assert.match(answerText(s, info.id), new RegExp(`Hello from fake Claude ${p.id} \\(mode default\\): hello there`));
  assert.ok(s.events.filter((e) => e.type === 'message.part.delta').length > 3, 'text arrives in pieces');
  const native = s.tasks.tasks.get(info.id).info.native;
  assert.match(native, /^fake-claude-/);
  // The window's routes: list, one task, its messages, status.
  assert.equal(s.tasks.merge('GET', '/session', [{ id: 'ses_engine' }], s.project).length, 2);
  assert.equal(s.tasks.merge('GET', '/session', [], s.chats).length, 0);
  const msgs = await s.tasks.call('GET', `/session/${info.id}/message`, null, s.project);
  assert.deepEqual(msgs.map((m) => m.info.role), ['user', 'assistant']);
  await s.tasks.closeAll();
  // A new app start reads the task back and the CLI resumes Claude Code's own session.
  const again = new LinkedTasks({ dir: s.data, profiles: s.profiles, chatsDir: () => s.chats, control: () => 'ask', env: s.env });
  again.on('event', (ev, where) => s.events.push({ ...ev, where }));
  s.tasks = again;
  await send(s, info.id, 'second message');
  await until(() => /resumed/.test(answerText(s, info.id)), 8000, 'resumed answer');
  assert.ok(answerText(s, info.id).includes(`resumed ${native}`));
  const starts = s.log().filter((l) => l.cli === 'claude' && l.args[0] === '-p');
  assert.ok(starts.at(-1).args.includes('--resume'));
  assert.ok(starts.every((l) => l.args.includes('--permission-prompt-tool') && l.args.includes('stdio')));
  assert.equal(fs.realpathSync(starts[0].cwd), fs.realpathSync(s.project)); // on a Mac /var is a link to /private/var
  await again.closeAll();
});

test('Claude Code approvals: Ask first shows a card (allow and reject); Don\'t ask and Read only answer themselves', async () => {
  const s = setup('ask');
  const p = s.profiles.add({ vendor: 'claude-code', name: 'Work' });
  const t = await s.tasks.call('POST', '/session', { linked: p.id }, s.project);
  await send(s, t.id, 'BASH please');
  const asked = await until(() => s.events.find((e) => e.type === 'permission.asked'), 8000, 'permission.asked');
  assert.match(asked.properties.id, /^per_lk/);
  assert.equal(asked.properties.permission, 'bash');
  assert.equal(asked.properties.metadata.command, 'echo hi');
  assert.equal(asked.properties.metadata.who, 'Claude · Work');
  assert.equal(s.tasks.merge('GET', '/permission', [], s.project).length, 1);
  assert.ok(s.tasks.owns('POST', `/permission/${asked.properties.id}/reply`, {}));
  await s.tasks.call('POST', `/permission/${asked.properties.id}/reply`, { reply: 'once' }, s.project);
  await idle(s, t.id);
  const tool = toolParts(s, t.id)[0];
  assert.equal(tool.tool, 'bash');
  assert.equal(tool.state.status, 'completed');
  assert.equal(tool.state.output, 'hi');
  assert.match(answerText(s, t.id), /Ran it\./);
  assert.ok(s.events.some((e) => e.type === 'permission.replied' && e.properties.requestID === asked.properties.id));

  s.events.length = 0;
  await send(s, t.id, 'BASH again');
  const second = await until(() => s.events.find((e) => e.type === 'permission.asked'), 8000, 'second ask');
  await s.tasks.call('POST', `/permission/${second.properties.id}/reply`, { reply: 'reject' }, s.project);
  await idle(s, t.id);
  assert.equal(toolParts(s, t.id).at(-1).state.status, 'error');
  assert.match(answerText(s, t.id), /Not allowed\./);

  // Don't ask: no card, allowed.
  s.ctx.control = 'always';
  s.events.length = 0;
  await send(s, t.id, 'BASH third');
  await idle(s, t.id);
  assert.ok(!s.events.some((e) => e.type === 'permission.asked'));
  assert.equal(toolParts(s, t.id).at(-1).state.status, 'completed');

  // Read only: refused without a card, and the CLI is in plan mode.
  s.ctx.control = 'off';
  s.events.length = 0;
  await s.tasks.closeAll();
  await send(s, t.id, 'BASH fourth');
  await idle(s, t.id);
  assert.ok(!s.events.some((e) => e.type === 'permission.asked'));
  assert.equal(toolParts(s, t.id).at(-1).state.status, 'error');
  assert.ok(s.log().filter((l) => l.cli === 'claude' && l.args[0] === '-p').at(-1).args.join(' ').includes('--permission-mode plan'));
  await s.tasks.closeAll();
});

test('Claude Code: Stop ends a running turn, a failure shows on the answer, and two profiles use two homes', async () => {
  const s = setup();
  const a = s.profiles.add({ vendor: 'claude-code', name: 'Alpha' });
  const b = s.profiles.add({ vendor: 'claude-code', name: 'Beta' });
  const ta = await s.tasks.call('POST', '/session', { linked: a.id }, s.project);
  const tb = await s.tasks.call('POST', '/session', { linked: b.id }, s.project);
  await send(s, ta.id, 'SLOW please');
  await until(() => /tick3/.test(answerText(s, ta.id)), 8000, 'ticks');
  assert.equal(s.tasks.merge('GET', '/session/status', {}, s.project)[ta.id].type, 'busy');
  const t0 = Date.now();
  await s.tasks.call('POST', `/session/${ta.id}/abort`, {}, s.project);
  await idle(s, ta.id);
  assert.ok(Date.now() - t0 < 3000, 'stopped quickly');
  const last = s.tasks.tasks.get(ta.id).messages.at(-1);
  assert.equal(last.info.interrupted, true);
  assert.equal(last.info.error, undefined);

  await send(s, tb.id, 'FAIL now');
  await idle(s, tb.id);
  assert.match(s.tasks.tasks.get(tb.id).messages.at(-1).info.error.data.message, /Fake failure/);

  await send(s, ta.id, 'who are you');
  await send(s, tb.id, 'who are you');
  await idle(s, ta.id);
  await until(() => /Hello from fake Claude/.test(answerText(s, tb.id)), 8000, 'beta answer');
  assert.match(answerText(s, ta.id), new RegExp(a.id));
  assert.match(answerText(s, tb.id), new RegExp(b.id));
  const homes = new Set(s.log().filter((l) => l.cli === 'claude' && l.args[0] === '-p').map((l) => l.home));
  assert.deepEqual([...homes].sort(), [s.profiles.home(a), s.profiles.home(b)].sort());
  await s.tasks.closeAll();
});

test('Codex: streams, asks for approval through app-server, steers, stops, resumes the thread, two profiles', async () => {
  const s = setup('ask');
  const a = s.profiles.add({ vendor: 'codex', name: 'Plus' });
  const b = s.profiles.add({ vendor: 'codex', name: 'Team' });
  const t = await s.tasks.call('POST', '/session', { linked: `linked:${a.id}` }, s.project);
  await send(s, t.id, 'hello codex');
  await idle(s, t.id);
  assert.match(answerText(s, t.id), new RegExp(`Hello from fake Codex ${a.id}: hello codex`));
  const native = s.tasks.tasks.get(t.id).info.native;
  assert.match(native, /^thr_/);
  const turn1 = s.log().find((l) => l.turn);
  assert.equal(turn1.approvalPolicy, 'untrusted');
  assert.deepEqual(turn1.sandboxPolicy, { type: 'readOnly' });

  await send(s, t.id, 'BASH it');
  const asked = await until(() => s.events.find((e) => e.type === 'permission.asked'), 8000, 'codex ask');
  assert.equal(asked.properties.permission, 'bash');
  assert.equal(asked.properties.metadata.command, 'echo hi');
  await s.tasks.call('POST', `/permission/${asked.properties.id}/reply`, { reply: 'always' }, s.project);
  await idle(s, t.id);
  assert.equal(toolParts(s, t.id).at(-1).state.status, 'completed');
  assert.match(toolParts(s, t.id).at(-1).state.output, /hi/);
  // "Always allow" holds for the rest of the task: the next command is not asked about.
  s.events.length = 0;
  await send(s, t.id, 'BASH again');
  await idle(s, t.id);
  assert.ok(!s.events.some((e) => e.type === 'permission.asked'));

  // Steering while it works, then Stop.
  await send(s, t.id, 'SLOW work');
  await until(() => /tick2/.test(answerText(s, t.id)), 8000, 'codex ticks');
  await send(s, t.id, 'focus on tests');
  await until(() => /steered: focus on tests/.test(answerText(s, t.id)), 8000, 'steer echo');
  await s.tasks.call('POST', `/session/${t.id}/abort`, {}, s.project);
  await idle(s, t.id);
  assert.equal(s.tasks.tasks.get(t.id).busy, false);

  // Don't ask: no approvals, workspace write; resumed thread after a restart of the CLI.
  s.ctx.control = 'always';
  await s.tasks.closeAll();
  const again = new LinkedTasks({ dir: s.data, profiles: s.profiles, chatsDir: () => s.chats, control: () => 'always', env: s.env });
  again.on('event', (ev, where) => s.events.push({ ...ev, where }));
  s.tasks = again;
  await send(s, t.id, 'after restart');
  await idle(s, t.id);
  assert.ok(s.log().some((l) => l.threadResume === native));
  const lastTurn = s.log().filter((l) => l.turn).at(-1);
  assert.equal(lastTurn.approvalPolicy, 'never');
  assert.equal(lastTurn.sandboxPolicy.type, 'workspaceWrite');

  const tb = await again.call('POST', '/session', { linked: b.id }, s.project);
  await send(s, tb.id, 'hi team');
  await idle(s, tb.id);
  assert.match(answerText(s, tb.id), new RegExp(b.id));
  const homes = new Set(s.log().filter((l) => l.args && l.args[0] === 'app-server').map((l) => l.home));
  assert.deepEqual([...homes].sort(), [s.profiles.home(a), s.profiles.home(b)].sort());
  await again.closeAll();
});

test('routing: which calls are linked, the Model menu choice, chats are read only, and delete', async () => {
  const s = setup('always');
  const p = s.profiles.add({ vendor: 'claude-code', name: 'Work' });
  assert.equal(s.tasks.owns('POST', '/session', { title: 'x' }, 'exyle'), false);
  assert.equal(s.tasks.owns('POST', '/session', { title: 'x' }, `linked:${p.id}`), true);
  assert.equal(s.tasks.owns('POST', '/session', { title: 'x', linked: false }, `linked:${p.id}`), false);
  assert.equal(s.tasks.owns('POST', '/session/ses_abc/prompt_async', {}, ''), false);
  assert.equal(s.tasks.owns('GET', '/session/ses_lkabc123/message', null, ''), true);
  // A phone's POST /session has no "linked": it follows the desktop's Model menu.
  const chat = await s.tasks.call('POST', '/session', { title: 'from phone' }, s.chats, `linked:${p.id}`);
  assert.equal(chat.linked.profileId, p.id);
  assert.ok(s.events.some((e) => e.type === 'session.created' && e.where === 'chat'));
  // A plain chat has no folder to change: Read only whatever the setting.
  await send(s, chat.id, 'BASH in a chat');
  await idle(s, chat.id);
  assert.equal(toolParts(s, chat.id).at(-1).state.status, 'error');
  // Plan mode: Claude Code's plan is shown in the answer and nothing is changed.
  const plan = await s.tasks.call('POST', '/session', { linked: p.id }, s.project);
  await send(s, plan.id, 'PLAN the fix', 'plan');
  await idle(s, plan.id);
  assert.match(answerText(s, plan.id), /1\. Read the code[\s\S]*Waiting for you\./);
  assert.ok(s.log().filter((l) => l.cli === 'claude' && l.args[0] === '-p').at(-1).args.join(' ').includes('--permission-mode plan'));
  await assert.rejects(() => s.tasks.call('POST', '/session/ses_lknotthere1/prompt_async', {}, s.project), /not here/);
  await assert.rejects(() => s.tasks.call('POST', '/session', { linked: 'lp_missing00' }, s.project), /not here any more/);
  await s.tasks.call('DELETE', `/session/${chat.id}`, null, s.chats);
  assert.ok(s.events.some((e) => e.type === 'session.deleted'));
  assert.equal(s.tasks.list(s.chats).length, 0);
  await s.tasks.closeAll();
});
