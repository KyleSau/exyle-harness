'use strict';
/**
 * Terminals (main/terminal.js): the bridge between the window and the engine's pseudo-terminals (/pty), against a
 * stand-in engine and stand-in sockets. Nothing here starts a shell, opens a window or touches the clipboard.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const terminal = require('../src/main/terminal');
const { ISOLATE, NO_FETCH } = require('../src/main/engine');

const { TerminalBridge, registerTerminal, fromApp, pickShell, shellEnv, systemTerminal, argsFor, labelOf, windowsBuild, MAX_TERMINALS, FLUSH_BYTES, MAX_INPUT } = terminal;
const wait = (ms = 25) => new Promise((r) => setTimeout(r, ms));
/** The app's own page, as an IPC call's senderFrame shows it. */
const PAGE = { parent: null, url: 'file:///C:/Exyle/resources/app.asar/src/renderer/index.html' };
const fromPage = (sender) => ({ sender, senderFrame: PAGE });
const fakeIpc = () => ({ handlers: {}, listeners: {}, handle(c, f) { this.handlers[c] = f; }, on(c, f) { this.listeners[c] = f; } });
const WIN_SHELLS = [
  { path: 'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.EXE', name: 'powershell', acceptable: true },
  { path: 'C:\\WINDOWS\\system32\\cmd.exe', name: 'cmd', acceptable: true },
];

/** The engine as the bridge sees it: status, request(), events. Keeps its terminals in a Map. */
class FakeEngine extends EventEmitter {
  constructor(shells = WIN_SHELLS) {
    super();
    this.status = 'ready';
    this.workspace = 'C:\\work space';
    this.baseURL = 'http://127.0.0.1:4100';
    this.shells = shells;
    this.ptys = new Map();
    this.calls = [];
    this.n = 0;
  }
  authHeader() {
    return 'Basic b3BlbmNvZGU6c2VjcmV0';
  }
  async request(method, p, body) {
    this.calls.push({ method, path: p, body });
    if (this.status !== 'ready') throw new Error('The agent engine is not running.');
    if (method === 'GET' && p === '/pty/shells') return this.shells;
    if (method === 'GET' && p === '/pty') return [...this.ptys.values()].filter((x) => x.status === 'running');
    if (method === 'POST' && p === '/pty') {
      const info = { id: `pty_${++this.n}`, title: body.title, command: body.command, args: body.args, cwd: body.cwd, status: 'running', pid: 1000 + this.n };
      this.ptys.set(info.id, info);
      return info;
    }
    const m = /^\/pty\/(pty_\w+)$/.exec(p);
    const pty = m && this.ptys.get(m[1]);
    if (!pty) throw new Error(`Engine ${method} ${p}: Session not found`);
    if (method === 'GET') return pty;
    if (method === 'PUT') return pty;
    if (method === 'DELETE') {
      this.ptys.delete(m[1]);
      return true;
    }
    throw new Error(`unexpected ${method} ${p}`);
  }
  setStatus(status) {
    this.status = status;
    this.emit('status', { status, error: '', waiting: [] });
  }
  of(method, prefix) {
    return this.calls.filter((c) => c.method === method && c.path.startsWith(prefix));
  }
}

/** WebSocket stand-ins: they open on the next turn unless `refuse` is set. */
function fakeSockets() {
  const sockets = [];
  class WS {
    constructor(url, opts) {
      this.url = url;
      this.opts = opts;
      this.readyState = 0;
      this.sent = [];
      this.closed = false;
      sockets.push(this);
      setImmediate(() => {
        if (this.closed) return;
        if (WS.refuse) {
          this.closed = true;
          this.readyState = 3;
          if (this.onclose) this.onclose({ code: 1006 });
          return;
        }
        this.readyState = 1;
        if (this.onopen) this.onopen();
      });
    }
    send(d) {
      this.sent.push(d);
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.readyState = 3;
      setImmediate(() => this.onclose && this.onclose({ code: 1000 }));
    }
    /** The engine sends something. */
    message(data) {
      if (this.onmessage) this.onmessage({ data });
    }
    /** The engine closes the socket (the shell ended, or the socket alone went). */
    drop() {
      this.closed = true;
      this.readyState = 3;
      if (this.onclose) this.onclose({ code: 1000 });
    }
  }
  WS.refuse = false;
  return { WS, sockets };
}

function fakeSender() {
  const s = new EventEmitter();
  s.sent = [];
  s.pastes = 0;
  s.send = (channel, payload) => s.sent.push([channel, payload]);
  s.isDestroyed = () => false;
  s.paste = () => {
    s.pastes += 1;
  };
  s.of = (channel) => s.sent.filter(([c]) => c === channel).map(([, p]) => p);
  return s;
}

const meta = (cursor) => {
  const json = Buffer.from(JSON.stringify({ cursor }));
  const bytes = new Uint8Array(json.length + 1);
  bytes.set(json, 1);
  return bytes.buffer;
};

function setup(t, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-term-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'my project');
  const chats = path.join(root, 'chats');
  fs.mkdirSync(project);
  fs.mkdirSync(chats);
  const engine = new FakeEngine(opts.shells);
  const { WS, sockets } = fakeSockets();
  const where = { dir: project, other: false };
  const spawned = [];
  const bridge = new TerminalBridge({
    engine,
    folder: () => where.dir,
    onOther: () => where.other,
    test: opts.test || false,
    platform: opts.platform || 'win32',
    env: opts.env || { XDG_CONFIG_HOME: 'C:\\Users\\me\\.config', PATH: 'C:\\bin', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', ComSpec: 'C:\\WINDOWS\\system32\\cmd.exe' },
    WebSocket: WS,
    spawn: (command, args, o) => {
      spawned.push({ command, args, o });
      return { on() {}, unref() {} };
    },
    exists: opts.exists || (() => false),
    flushMs: 5,
    release: '10.0.26300',
  });
  return { root, project, chats, engine, WS, sockets, where, bridge, sender: fakeSender(), spawned };
}

test('a terminal opens PowerShell in the open project, at the window\'s size, connected with the engine\'s password', async (t) => {
  const { bridge, engine, sockets, sender, project } = setup(t);
  const info = await bridge.create(sender, { cols: 120, rows: 33 });
  assert.deepEqual(info, { id: 'pty_1', shell: 'powershell', label: 'PowerShell', cwd: project, folder: 'my project' });

  const [post] = engine.of('POST', '/pty');
  assert.equal(post.body.command, WIN_SHELLS[0].path);
  assert.deepEqual(post.body.args, ['-NoLogo']);
  assert.equal(post.body.cwd, project);
  assert.equal(post.body.title, 'PowerShell in my project');
  const [put] = engine.of('PUT', '/pty/pty_1');
  assert.deepEqual(put.body, { size: { cols: 120, rows: 33 } });

  assert.equal(sockets.length, 1);
  const url = new URL(sockets[0].url);
  assert.equal(url.protocol, 'ws:');
  assert.equal(url.host, '127.0.0.1:4100');
  assert.equal(url.pathname, '/pty/pty_1/connect');
  assert.equal(url.searchParams.get('directory'), 'C:\\work space');
  assert.equal(url.searchParams.get('cursor'), null, 'the first socket replays everything');
  assert.equal(sockets[0].opts.headers.authorization, 'Basic b3BlbmNvZGU6c2VjcmV0');
  assert.equal(sockets[0].binaryType, 'arraybuffer');
});

test('the shell gets the environment the app was started with, not the engine\'s private one', async (t) => {
  const { bridge, engine, sender } = setup(t);
  await bridge.create(sender, {});
  const env = engine.of('POST', '/pty')[0].body.env;
  assert.equal(env.EXYLE_KEY, '', 'the model forwarder\'s key never reaches a shell');
  assert.equal(env.OPENCODE_SERVER_PASSWORD, '');
  assert.equal(env.OPENCODE_CONFIG, '');
  assert.equal(env.AGENT, '');
  assert.equal(env.OPENCODE, '');
  assert.equal(env.XDG_CONFIG_HOME, 'C:\\Users\\me\\.config', 'the person\'s own value comes back');
  assert.equal(env.XDG_DATA_HOME, '');
  for (const name of [...Object.keys(ISOLATE), ...Object.keys(NO_FETCH)]) assert.equal(env[name], '', name);
  assert.equal(env.PATH, undefined, 'everything else is the engine\'s, which is the app\'s');
  assert.equal(shellEnv({ EXYLE_KEY: 'secret', AGENT: '1' }).EXYLE_KEY, '');
  assert.equal(shellEnv({ AGENT: '1' }).AGENT, '1');
  if (process.platform === 'win32') {
    assert.equal(shellEnv({}).BUN_JSC_forceRAMSize, '0');
    assert.equal(shellEnv({ BUN_JSC_forceRAMSize: '123' }).BUN_JSC_forceRAMSize, undefined);
  }
  // The person's own OPENCODE_* settings, which the engine was started without, are theirs again in a terminal.
  const back = shellEnv({ OPENCODE_CONFIG_DIR: 'C:\\Users\\me\\oc', OPENCODE_PERMISSION: '{"bash":"ask"}', OPENCODE_SERVER_PASSWORD: 'mine', PATH: 'C:\\bin' });
  assert.equal(back.OPENCODE_CONFIG_DIR, 'C:\\Users\\me\\oc');
  assert.equal(back.OPENCODE_PERMISSION, '{"bash":"ask"}');
  assert.equal(back.OPENCODE_SERVER_PASSWORD, 'mine', 'the person\'s own value, never the engine\'s');
  assert.equal(back.PATH, undefined);
  assert.deepEqual(Object.keys(shellEnv({ opencode_config: 'x' })).filter((k) => /^opencode_config$/i.test(k)), ['OPENCODE_CONFIG'], 'one name per variable, whatever its case');
});

test('the shell: PowerShell 7 where installed, the person\'s own shell on a Mac or Linux, or one asked for by name', () => {
  assert.equal(pickShell([...WIN_SHELLS, { path: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', name: 'pwsh', acceptable: true }], { platform: 'win32' }).name, 'pwsh');
  assert.equal(pickShell(WIN_SHELLS, { platform: 'win32' }).name, 'powershell');
  assert.equal(pickShell([], { platform: 'win32' }).path, 'powershell.exe', 'no list: PowerShell by name');
  const unix = [
    { path: '/bin/bash', name: 'bash', acceptable: true },
    { path: '/bin/zsh', name: 'zsh', acceptable: true },
    { path: '/usr/bin/fish', name: 'fish', acceptable: true },
  ];
  assert.equal(pickShell(unix, { platform: 'darwin', env: { SHELL: '/usr/bin/fish' } }).name, 'fish');
  assert.equal(pickShell(unix, { platform: 'darwin', env: {} }).name, 'zsh');
  assert.equal(pickShell(unix, { platform: 'linux', env: { SHELL: '/bin/bash' } }).name, 'bash');
  assert.equal(pickShell(unix, { platform: 'linux', want: 'zsh' }).name, 'zsh');
  assert.equal(pickShell(unix, { platform: 'linux', want: 'nu' }), null, 'one that is not there');
  assert.equal(pickShell([{ path: 'x', name: 'bad name!' }], { platform: 'linux', want: 'bad name!' }), null);
  assert.deepEqual(argsFor('powershell'), ['-NoLogo']);
  assert.deepEqual(argsFor('bash'), []);
  assert.equal(labelOf('cmd'), 'Command Prompt');
  assert.equal(labelOf('xonsh'), 'xonsh');
  assert.equal(windowsBuild('10.0.26300'), 26300);
  assert.equal(windowsBuild('6.8.0-45-generic'), 0);
});

test('output reaches the window in batches; the marker after the replay is not output', async (t) => {
  const { bridge, sockets, sender } = setup(t);
  const a = await bridge.create(sender, {});
  const b = await bridge.create(sender, {});
  sockets[0].message('PS C:\\> ');
  sockets[0].message('echo hi');
  sockets[0].message(meta(15));
  sockets[1].message(new TextEncoder().encode('héllo').buffer);
  assert.deepEqual(sender.of('term:data'), [], 'not yet: they wait for the batch');
  await wait();
  const batches = sender.of('term:data');
  assert.equal(batches.length, 1, 'one message for all of it');
  assert.deepEqual(batches[0], [
    { id: a.id, data: 'PS C:\\> echo hi' },
    { id: b.id, data: 'héllo' },
  ]);
  assert.equal(bridge.terms.get(a.id).cursor, 15, 'where the replay ended, for a socket opened again');
});

test('a lot of output goes at once, without waiting', async (t) => {
  const { bridge, sockets, sender } = setup(t);
  const { id } = await bridge.create(sender, {});
  sockets[0].message('x'.repeat(FLUSH_BYTES));
  const batches = sender.of('term:data');
  assert.equal(batches.length, 1);
  assert.equal(batches[0][0].id, id);
  assert.equal(batches[0][0].data.length, FLUSH_BYTES);
});

test('typing goes to the socket; bad input is ignored', async (t) => {
  const { bridge, sockets, sender } = setup(t);
  const { id } = await bridge.create(sender, {});
  assert.equal(bridge.write(id, 'echo exyle\r'), true);
  assert.deepEqual(sockets[0].sent, ['echo exyle\r']);
  assert.equal(bridge.write('pty_nope', 'x'), false, 'not a terminal of the window');
  assert.equal(bridge.write('../../etc', 'x'), false);
  assert.equal(bridge.write(id, 42), false);
  assert.equal(bridge.write(id, ''), false);
  assert.equal(bridge.write(id, 'x'.repeat(MAX_INPUT + 1)), false, 'too long for one message');
  assert.deepEqual(sockets[0].sent, ['echo exyle\r']);
});

test('a socket that closes while the shell runs is opened again, after what the window has; typing waits for it', async (t) => {
  const { bridge, engine, sockets, sender } = setup(t);
  const { id } = await bridge.create(sender, {});
  sockets[0].message('abc');
  sockets[0].message(meta(3));
  sockets[0].drop();
  assert.equal(bridge.write(id, 'dir\r'), true, 'kept until a socket is open');
  assert.deepEqual(sockets[0].sent, []);
  await wait(10);
  assert.equal(sockets.length, 2, 'connected again');
  assert.equal(new URL(sockets[1].url).searchParams.get('cursor'), '3', 'only what came after what the window has');
  assert.deepEqual(sockets[1].sent, ['dir\r']);
  assert.equal(engine.of('GET', `/pty/${id}`).length, 1, 'it asked whether the shell still runs');
  assert.deepEqual(sender.of('term:exit'), []);
});

test('resizing: whole sizes in range only, and the newest of quick changes', async (t) => {
  const { bridge, engine, sender } = setup(t);
  const { id } = await bridge.create(sender, { cols: 80, rows: 24 });
  for (const [c, r] of [[0, 10], [2.5, 10], [1001, 10], [80, 501], ['80', 24], [80, null]]) assert.equal(bridge.resize(id, c, r), false, `${c}x${r}`);
  assert.equal(bridge.resize('pty_nope', 80, 24), false);
  assert.equal(bridge.resize(id, 120, 40), true);
  assert.equal(bridge.resize(id, 130, 40), true);
  assert.equal(bridge.resize(id, 140, 50), true);
  await wait();
  const sizes = engine.of('PUT', `/pty/${id}`).map((c) => c.body.size);
  assert.deepEqual(sizes, [{ cols: 80, rows: 24 }, { cols: 120, rows: 40 }, { cols: 140, rows: 50 }]);
  bridge.resize(id, 140, 50);
  await wait();
  assert.equal(engine.of('PUT', `/pty/${id}`).length, 3, 'the same size is not sent again');
});

test('closing a terminal ends its shell; the window is not told what it did itself', async (t) => {
  const { bridge, engine, sockets, sender } = setup(t);
  const { id } = await bridge.create(sender, {});
  assert.equal(await bridge.close(id), true);
  assert.equal(engine.of('DELETE', `/pty/${id}`).length, 1);
  assert.equal(sockets[0].closed, true);
  assert.equal(bridge.terms.size, 0);
  assert.equal(await bridge.close(id), false, 'already closed');
  assert.equal(await bridge.close({ id }), false);
  await wait();
  assert.deepEqual(sender.of('term:exit'), []);
  assert.deepEqual(await bridge.list(), []);
});

test('quitting the app closes every terminal', async (t) => {
  const { engine, sender, WS, project } = setup(t);
  const app = new EventEmitter();
  const ipc = fakeIpc();
  const bridge = registerTerminal({ app, ipcMain: ipc, engine, folder: () => project, WebSocket: WS, platform: 'win32', env: {}, flushMs: 5 });
  assert.deepEqual(Object.keys(ipc.handlers).sort(), ['term:close', 'term:create', 'term:list', 'term:open-system', 'term:paste', 'term:shells']);
  assert.deepEqual(Object.keys(ipc.listeners).sort(), ['term:resize', 'term:write']);
  const one = await ipc.handlers['term:create'](fromPage(sender), {});
  const two = await ipc.handlers['term:create'](fromPage(sender), { shell: 'cmd' });
  assert.equal(two.label, 'Command Prompt');
  assert.equal(engine.ptys.size, 2);
  app.emit('before-quit', { preventDefault() {} });
  await wait();
  assert.equal(engine.ptys.size, 0, 'both ended');
  assert.deepEqual(engine.of('DELETE', '/pty/').map((c) => c.path).sort(), [`/pty/${one.id}`, `/pty/${two.id}`]);
  assert.equal(bridge.terms.size, 0);
});

test('only the app page can use terminals, and only the window that opened one can type in it', async (t) => {
  const { engine, sender, WS, sockets, project } = setup(t);
  const ipc = fakeIpc();
  const noSpawn = () => {
    throw new Error('nothing is started in this test');
  };
  const bridge = registerTerminal({ ipcMain: ipc, engine, folder: () => project, WebSocket: WS, platform: 'win32', env: {}, flushMs: 5, test: true, spawn: noSpawn });
  const ok = fromPage(sender);
  assert.equal(fromApp(ok), true);
  const { id } = await ipc.handlers['term:create'](ok, {});
  await wait();
  const notTheApp = [
    { sender, senderFrame: { parent: PAGE, url: PAGE.url } }, // a frame inside the page
    { sender, senderFrame: { parent: null, url: 'https://example.com/' } }, // a page from the web
    { sender, senderFrame: null }, // a frame that is gone
    { senderFrame: PAGE }, // no sender
  ];
  for (const e of notTheApp) {
    assert.equal(fromApp(e), false);
    for (const channel of ['term:shells', 'term:create', 'term:list', 'term:paste', 'term:open-system', 'term:close']) {
      await assert.rejects(async () => ipc.handlers[channel](e, channel === 'term:open-system' ? project : id), /only from the app itself/, channel);
    }
  }
  const otherWindow = fromPage(fakeSender());
  for (const e of [...notTheApp, otherWindow]) {
    ipc.listeners['term:write'](e, id, 'dir\r');
    ipc.listeners['term:resize'](e, id, 100, 30);
  }
  assert.equal(await ipc.handlers['term:close'](otherWindow, id), false);
  await wait();
  assert.deepEqual(sockets[0].sent, [], 'nothing was typed');
  assert.equal(engine.of('PUT', `/pty/${id}`).length, 0, 'nothing was resized');
  assert.equal(bridge.terms.size, 1, 'nothing was closed');
  assert.equal(sender.pastes, 0);

  ipc.listeners['term:write'](ok, id, 'dir\r');
  ipc.listeners['term:resize'](ok, id, 100, 30);
  await wait();
  assert.deepEqual(sockets[0].sent, ['dir\r']);
  assert.equal(engine.of('PUT', `/pty/${id}`).length, 1);
  assert.equal(await ipc.handlers['term:close'](ok, id), true);
  assert.equal(bridge.terms.size, 0);
});

test('when the engine stops (restart, sign-out, quit) every terminal ends and the window hears why', async (t) => {
  const { bridge, engine, sockets, sender } = setup(t);
  const a = await bridge.create(sender, {});
  const b = await bridge.create(sender, {});
  sockets[0].message('last words');
  engine.setStatus('stopped');
  const exits = sender.of('term:exit');
  assert.deepEqual(exits, [
    { id: a.id, reason: 'engine', code: null },
    { id: b.id, reason: 'engine', code: null },
  ]);
  const order = sender.sent.map(([c]) => c);
  assert.ok(order.indexOf('term:data') < order.indexOf('term:exit'), 'what it printed last comes first');
  assert.equal(bridge.terms.size, 0);
  assert.ok(sockets.every((s) => s.closed));
  assert.equal(bridge.write(a.id, 'x'), false);
  await assert.rejects(bridge.create(sender, {}), /once the agent engine is running/);

  // Started again (another folder, or signed in again): new terminals work, and the shells are read again.
  engine.setStatus('starting');
  engine.setStatus('ready');
  const before = engine.of('GET', '/pty/shells').length;
  await bridge.create(sender, {});
  assert.equal(engine.of('GET', '/pty/shells').length, before + 1);
});

test('a shell that exits by itself: the window hears its exit code', async (t) => {
  const { bridge, engine, sockets, sender } = setup(t);
  const { id } = await bridge.create(sender, {});
  sockets[0].message('bye\r\n');
  engine.ptys.get(id).status = 'exited';
  engine.emit('event', { type: 'pty.exited', properties: { id, exitCode: 3 } }, 'project');
  sockets[0].drop();
  await wait();
  assert.deepEqual(sender.of('term:exit'), [{ id, reason: 'exit', code: 3 }]);
  assert.deepEqual(sender.of('term:data').flat(), [{ id, data: 'bye\r\n' }]);
  assert.equal(sockets.length, 1, 'not connected again');
  assert.equal(bridge.terms.size, 0);
});

test('what the window may ask for is checked', async (t) => {
  const { bridge, engine, sender, where, project, chats, root } = setup(t);
  await assert.rejects(bridge.create(sender, { cwd: chats }), /project folder or the chats folder/, 'a folder no terminal opened in');
  await assert.rejects(bridge.create(sender, { cwd: 'relative\\dir' }), /project folder or the chats folder/);
  await assert.rejects(bridge.create(sender, { cwd: 7 }), /project folder or the chats folder/);
  await assert.rejects(bridge.create(sender, { shell: 'nope' }), /not on this computer/);
  await assert.rejects(bridge.create(sender, { shell: 'cmd.exe & calc' }), /not on this computer/);
  await assert.rejects(bridge.create(sender, { cols: 80 }), /Not a terminal size/);
  await assert.rejects(bridge.create(sender, { cols: 80, rows: 0 }), /Not a terminal size/);
  assert.equal(engine.of('POST', '/pty').length, 0, 'none of those reached the engine');

  // A tab may start a new shell in the folder it had, after the person opened another project.
  const first = await bridge.create(sender, {});
  where.dir = chats;
  const again = await bridge.create(sender, { cwd: first.cwd });
  assert.equal(again.cwd, project);
  const now = await bridge.create(sender, {});
  assert.equal(now.cwd, chats, 'new terminals follow the open folder');
  const gone = path.join(root, 'gone');
  fs.mkdirSync(gone);
  where.dir = gone;
  await bridge.create(sender, {});
  fs.rmSync(gone, { recursive: true });
  await assert.rejects(bridge.create(sender, { cwd: gone }), /not there any more/);
  await assert.rejects(bridge.create(sender, {}), /not there any more/);
  where.dir = project;

  where.other = true;
  await assert.rejects(bridge.create(sender, {}), /Terminals are local/);
  where.other = false;
  engine.status = 'starting';
  await assert.rejects(bridge.create(sender, {}), /once the agent engine is running/);
  engine.status = 'ready';
  while (bridge.terms.size < MAX_TERMINALS) await bridge.create(sender, {});
  await assert.rejects(bridge.create(sender, {}), new RegExp(`At most ${MAX_TERMINALS}`));
});

test('a socket that never opens: the terminal fails and the engine\'s shell is ended', async (t) => {
  const { bridge, engine, WS, sender } = setup(t);
  WS.refuse = true;
  await assert.rejects(bridge.create(sender, {}), /did not start/);
  await wait(5);
  assert.equal(engine.ptys.size, 0);
  assert.equal(bridge.terms.size, 0);
  assert.deepEqual(sender.of('term:exit'), []);
});

test('the window going away closes its terminals; paste is only for that window', async (t) => {
  const { bridge, engine, sender } = setup(t);
  await bridge.create(sender, {});
  assert.equal(bridge.paste(fakeSender()), false, 'another page');
  assert.equal(bridge.paste(sender), true);
  assert.equal(sender.pastes, 1);
  sender.emit('destroyed');
  await wait(5);
  assert.equal(engine.ptys.size, 0);
  assert.equal(bridge.paste(sender), false);
});

test('the list names the window\'s own terminals', async (t) => {
  const { bridge, engine, sender } = setup(t);
  const { id } = await bridge.create(sender, {});
  engine.ptys.set('pty_other', { id: 'pty_other', title: 'Terminal 1', cwd: 'C:\\', status: 'running' });
  const list = await bridge.list();
  assert.deepEqual(list.map((p) => [p.id, p.mine]).sort(), [[id, true], ['pty_other', false]]);
  engine.status = 'stopped';
  assert.deepEqual(await bridge.list(), []);
});

test('the shells for the menu, and nothing while driving another computer', async (t) => {
  const { bridge, where } = setup(t);
  const r = await bridge.shells();
  assert.equal(r.platform, 'win32');
  assert.equal(r.build, 26300);
  assert.deepEqual(r.shells, [{ name: 'powershell', label: 'PowerShell' }, { name: 'cmd', label: 'Command Prompt' }]);
  where.other = true;
  assert.deepEqual((await bridge.shells()).shells, []);
});

test('the system terminal: Windows Terminal when installed, else PowerShell; Terminal on a Mac; Linux\'s own', () => {
  const env = { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', ComSpec: 'C:\\WINDOWS\\system32\\cmd.exe', SystemRoot: 'C:\\WINDOWS', PATH: '/usr/local/bin:/usr/bin' };
  const wt = systemTerminal('D:\\code', { platform: 'win32', env, exists: (p) => p.endsWith('wt.exe') });
  assert.equal(wt.app, 'Windows Terminal');
  assert.deepEqual([wt.command, ...wt.args], ['C:\\WINDOWS\\system32\\cmd.exe', '/d /c start "" "C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe" -d .']);
  assert.equal(wt.verbatim, true, 'the line is quoted here, not by spawn');
  assert.equal(wt.argv0, 'cmd');
  assert.equal(wt.cwd, 'D:\\code', 'the folder is the starting folder, not part of a command line');
  const ps = systemTerminal('D:\\code', { platform: 'win32', env, exists: () => false });
  assert.equal(ps.app, 'PowerShell');
  assert.deepEqual(ps.args, ['/d /c start "" "C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoExit -NoLogo']);
  const mac = systemTerminal('/Users/me/code', { platform: 'darwin', env, exists: () => false });
  assert.deepEqual([mac.command, ...mac.args], ['/usr/bin/open', '-a', 'Terminal', '/Users/me/code']);
  const linux = systemTerminal('/home/me', { platform: 'linux', env, exists: (p) => p === '/usr/bin/gnome-terminal' });
  assert.equal(linux.app, 'gnome-terminal');
  assert.equal(linux.command, '/usr/bin/gnome-terminal');
  assert.equal(linux.cwd, '/home/me');
  assert.equal(systemTerminal('/home/me', { platform: 'linux', env, exists: () => false }), null);
});

test('the system terminal never runs a program found in the project folder', () => {
  // cmd and start look in the current folder (here the project) before anywhere else: every program has its full path.
  const env = { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', ComSpec: 'C:\\WINDOWS\\system32\\cmd.exe', SystemRoot: 'C:\\WINDOWS' };
  for (const exists of [(p) => p.endsWith('wt.exe'), () => false]) {
    const plan = systemTerminal('D:\\repo', { platform: 'win32', env, exists });
    assert.match(plan.args[0], /^\/d \/c start "" "[A-Z]:\\[^"]+\\(wt|powershell)\.exe" /, plan.args[0]);
    assert.ok(path.win32.isAbsolute(plan.command));
  }
  // No usable ComSpec, SystemRoot or LOCALAPPDATA (relative or missing): still full paths, never a bare name.
  const bare = systemTerminal('D:\\repo', { platform: 'win32', env: { ComSpec: 'cmd.exe', LOCALAPPDATA: 'AppData' }, exists: () => true });
  assert.equal(bare.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(bare.app, 'PowerShell', 'a relative LOCALAPPDATA is not looked in');
  assert.match(bare.args[0], /"C:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe"/);
  // An & (or ^, or a space) in the user's folder stays inside the quotes, where cmd takes it as it is.
  const odd = systemTerminal('D:\\repo', { platform: 'win32', env: { ...env, LOCALAPPDATA: 'C:\\Users\\Tom & Jerry^\\AppData\\Local' }, exists: (p) => p.endsWith('wt.exe') });
  assert.equal(odd.args[0], '/d /c start "" "C:\\Users\\Tom & Jerry^\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe" -d .');
  // Linux: a relative entry on the search path ('.', 'bin') would be the project folder, so it is skipped.
  const linux = systemTerminal('/home/me/repo', { platform: 'linux', env: { PATH: '.:bin::/usr/bin' }, exists: (p) => p === 'xterm' || p === 'bin/xterm' || p === '/usr/bin/xterm' });
  assert.equal(linux.command, '/usr/bin/xterm');
});

test('"Open in system terminal" opens it in the folder; a self-test only gets the plan', async (t) => {
  const real = setup(t, { exists: (p) => p.endsWith('wt.exe') });
  await real.bridge.create(real.sender, {});
  assert.deepEqual(real.bridge.openSystem(real.project), { app: 'Windows Terminal' });
  assert.equal(real.spawned.length, 1);
  assert.equal(real.spawned[0].o.cwd, real.project);
  assert.equal(real.spawned[0].o.detached, true);
  assert.equal(real.spawned[0].o.stdio, 'ignore');
  assert.equal(real.spawned[0].o.windowsVerbatimArguments, true, 'the command line goes as quoted here');
  assert.equal(real.spawned[0].o.argv0, 'cmd');
  assert.match(real.spawned[0].args[0], /"C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\wt\.exe"/);
  assert.throws(() => real.bridge.openSystem(real.chats), /project folder or the chats folder/);
  real.where.other = true;
  assert.throws(() => real.bridge.openSystem(), /Terminals are local/);

  const selftest = setup(t, { test: true });
  const r = selftest.bridge.openSystem();
  assert.equal(r.test, true);
  assert.equal(r.app, 'PowerShell');
  assert.equal(r.plan.cwd, selftest.project);
  assert.equal(selftest.spawned.length, 0, 'nothing opened on the desktop');
});
