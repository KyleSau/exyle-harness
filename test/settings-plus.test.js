'use strict';
/** Settings > General (notices, Quick Ask) and Connectors > "Find in my other apps": desk-extras.js, connector-import.js. */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { findElsewhere, parseCodexToml, parseJsonLoose } = require('../src/main/connector-import');
const connectors = require('../src/main/connectors');
const { registerExtras, noticeText } = require('../src/main/desk-extras');

const HOME = path.join('C:', 'Users', 'someone');
const APPDATA = path.join(HOME, 'AppData', 'Roaming');

test('finds servers in Claude Code, Claude Desktop, Codex, Cursor and VS Code, and reads nothing else', () => {
  const files = {
    [path.join(HOME, '.claude.json')]: JSON.stringify({ oauthAccount: { emailAddress: 'x' }, mcpServers: { blender: { command: 'uvx', args: ['blender-mcp'] }, docs: { type: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer t' } } } }),
    [path.join(APPDATA, 'Claude', 'claude_desktop_config.json')]: JSON.stringify({ mcpServers: { files: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', 'C:\\work'], env: { DEBUG: '1' } } } }),
    [path.join(HOME, '.codex', 'config.toml')]: [
      'model = "x"',
      '[mcp_servers.github]',
      'command = "npx"',
      'args = [',
      '  "-y", "@github/mcp"',
      ']',
      'env = { GITHUB_TOKEN = "secret" }',
      '[mcp_servers.remote]',
      'url = "https://r.example.com/mcp"',
      '[mcp_servers.remote.http_headers]',
      'X-Key = "k"',
      '[profiles.y]',
      'command = "nope"',
    ].join('\n'),
    [path.join(HOME, '.cursor', 'mcp.json')]: '{ // mine\n "mcpServers": { "old": { "command": "node", "args": ["s.js"], "disabled": true }, }, }',
    [path.join(APPDATA, 'Code', 'User', 'mcp.json')]: JSON.stringify({ servers: { 'my server!': { type: 'stdio', command: 'python', args: ['-m', 'srv'] }, bad: { nothing: 1 } } }),
  };
  const read = (f) => {
    if (!(f in files)) throw new Error('ENOENT');
    return files[f];
  };
  const found = findElsewhere({ home: HOME, appData: APPDATA, platform: 'win32', read });
  const by = Object.fromEntries(found.map((f) => [f.key, f]));
  assert.deepEqual(by['Claude Code/blender'].command, ['uvx', 'blender-mcp']);
  assert.equal(by['Claude Code/docs'].url, 'https://mcp.example.com/mcp');
  assert.deepEqual(by['Claude Code/docs'].headers, { Authorization: 'Bearer t' });
  assert.deepEqual(by['Claude Desktop/files'].env, { DEBUG: '1' });
  assert.deepEqual(by['Codex/github'].command, ['npx', '-y', '@github/mcp']);
  assert.deepEqual(by['Codex/github'].env, { GITHUB_TOKEN: 'secret' });
  assert.deepEqual(by['Codex/remote'].headers, { 'X-Key': 'k' });
  assert.equal(by['Cursor/old'].off, true, 'comments and trailing commas are read; "disabled" is shown');
  assert.equal(by['VS Code/my server!'].name, 'my server', 'names become ones Exyle accepts');
  assert.ok(!found.some((f) => f.key.endsWith('/bad')), 'an entry with neither a command nor a URL is skipped');
  assert.equal(found.length, 7);
});

test('an imported connector keeps its env or headers, and the engine gets them; Exyle\'s own values win', () => {
  const c = connectors.make({ name: 'github', command: ['npx', '-y', '@github/mcp'], env: { GITHUB_TOKEN: 'secret', EXYLE_KEY: 'theirs', 'bad key': 'x' } }, []);
  assert.deepEqual(c.env, { GITHUB_TOKEN: 'secret', EXYLE_KEY: 'theirs' });
  const r = connectors.make({ name: 'remote', url: 'https://r.example.com/mcp', headers: { 'X-Key': 'k' } }, [c]);
  const [kept1, kept2] = connectors.clean([c, r]);
  assert.deepEqual(kept1.env, c.env, 'kept in settings');
  const mcp = connectors.engineEntries([kept1, kept2], { bridgePath: 'bridge.js', nodePath: 'node' });
  assert.equal(mcp.x_github.environment.GITHUB_TOKEN, 'secret');
  assert.equal(mcp.x_github.environment.EXYLE_KEY, '{env:EXYLE_KEY}', 'its own EXYLE_KEY never replaces the app\'s');
  assert.deepEqual(mcp.x_remote.headers, { 'X-Key': 'k' });
});

test('imported commands with shell symbols or ${...} placeholders are refused, typed ones still split', () => {
  assert.throws(() => connectors.make({ name: 'a', command: ['cmd', '/c', 'x & y'] }, []), /shell symbols/);
  assert.throws(() => connectors.make({ name: 'b', command: ['npx', '${input:token}'] }, []), /placeholders/);
  assert.deepEqual(connectors.make({ name: 'c', command: 'uvx blender-mcp' }, []).command, ['uvx', 'blender-mcp']);
});

test('the TOML and loose-JSON readers handle what these apps write', () => {
  const t = parseCodexToml('[mcp_servers."my-srv"]\ncommand = \'node\' # comment\nargs = ["a", "b"]\nenabled = false\n');
  assert.deepEqual(t.mcp_servers['my-srv'], { command: 'node', args: ['a', 'b'], enabled: false });
  assert.deepEqual(parseJsonLoose('{"a": "http://x/y", /* c */ "b": [1,],}'), { a: 'http://x/y', b: [1] });
});

function fakeElectron({ focused = false } = {}) {
  const handlers = new Map();
  const sent = [];
  const shown = [];
  const registered = new Map();
  class FakeNotification extends EventEmitter {
    static isSupported() {
      return true;
    }
    constructor(o) {
      super();
      this.o = o;
    }
    show() {
      shown.push(this);
    }
  }
  const win = { flashed: 0, focusedCalls: 0, isDestroyed: () => false, isFocused: () => focused, isVisible: () => true, isMinimized: () => false, restore() {}, show() {}, focus() { this.focusedCalls++; }, flashFrame() { this.flashed++; } };
  const data = { notifyDone: true, notifyAsk: true, quickAsk: '' };
  const deps = {
    app: { on() {} },
    ipcMain: { handle: (n, fn) => handlers.set(n, fn) },
    globalShortcut: { register: (k, fn) => (k === 'Alt+Space' ? false : (registered.set(k, fn), true)), unregister: (k) => registered.delete(k), unregisterAll() {} },
    Notification: FakeNotification,
    settings: { get: (k) => data[k] },
    send: (...a) => sent.push(a),
    getWin: () => win,
  };
  return { deps, handlers, sent, shown, registered, win, data };
}

test('notices: only while Exyle is not in front, each switch respected, a click opens the task', async () => {
  const f = fakeElectron();
  registerExtras(f.deps);
  const show = f.handlers.get('notify:show');
  assert.equal(await show(null, { kind: 'done', sessionId: 'ses_1', title: 'Build the chair' }), true);
  assert.deepEqual(f.shown[0].o.title, 'Task finished');
  assert.equal(f.shown[0].o.body, 'Build the chair');
  assert.equal(f.shown[0].o.silent, true, 'the window plays its own chime');
  f.shown[0].emit('click');
  assert.deepEqual(f.sent.at(-1), ['notify:open', 'ses_1']);
  assert.equal(await show(null, { kind: 'ask', sessionId: 'ses_1', title: 'T', detail: 'Run command' }), true);
  assert.equal(f.win.flashed, 1, 'an approval flashes the taskbar button');
  f.data.notifyDone = false;
  assert.equal(await show(null, { kind: 'done', sessionId: 'ses_1' }), false);
  assert.equal(await show(null, { kind: 'whatever' }), false);
  const g = fakeElectron({ focused: true });
  registerExtras(g.deps);
  assert.equal(await g.handlers.get('notify:show')(null, { kind: 'done', sessionId: 'x' }), false, 'nothing while the person is looking at Exyle');
  assert.equal(noticeText({ kind: 'error', title: 'T', detail: 'out of credit' }).body, 'T: out of credit');
});

test('Quick Ask: registered from the setting, a taken key is reported, changing it frees the old one', async () => {
  const f = fakeElectron();
  const x = registerExtras(f.deps);
  f.data.quickAsk = 'Alt+Space';
  assert.match(x.applyQuickAsk(), /taken by another program/);
  f.data.quickAsk = 'Control+Shift+Space';
  assert.equal(x.applyQuickAsk(), '');
  assert.ok(f.registered.has('Control+Shift+Space'));
  f.registered.get('Control+Shift+Space')();
  assert.deepEqual(f.sent.at(-1), ['quick-ask']);
  assert.equal(f.win.focusedCalls, 1, 'brings the window up');
  f.data.quickAsk = '';
  assert.deepEqual(await f.handlers.get('quickask:apply')(), { key: '', error: '' });
  assert.equal(f.registered.size, 0);
});
