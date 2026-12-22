'use strict';
// Settings > Coding agents > Detect: copies inside the vendors' apps are found, nothing is run,
// and only a copy Detect found can be picked.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cli = require('../src/main/linked/cli');

const touch = (f) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '');
  return f;
};

test('detect finds Codex in the ChatGPT app and Claude Code in editor extensions, newest first', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-detect-'));
  const local = path.join(home, 'AppData', 'Local');
  const codex = touch(path.join(local, 'OpenAI', 'Codex', 'bin', '5449c1f0', 'codex.exe'));
  const older = touch(path.join(home, '.vscode', 'extensions', 'anthropic.claude-code-2.1.1-win32-x64', 'resources', 'native-binary', 'claude.exe'));
  const newer = touch(path.join(home, '.cursor', 'extensions', 'anthropic.claude-code-2.1.348-win32-x64', 'resources', 'native-binary', 'claude.exe'));
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(older, past, past);
  const opts = { home, env: { PATH: '', LOCALAPPDATA: local }, platform: 'win32' };

  assert.deepStrictEqual(cli.appCopies('codex', opts), [codex]);
  assert.deepStrictEqual(cli.appCopies('claude', opts), [newer, older]);
  const found = cli.detect('claude', opts).filter((f) => f.path.startsWith(home));
  assert.deepStrictEqual(found.map((f) => f.path), [newer, older]);
  assert.strictEqual(found[0].where, "inside Cursor's Claude Code extension");
  assert.strictEqual(cli.detect('codex', opts).find((f) => f.path === codex).where, 'inside the ChatGPT / Codex app');
  assert.deepStrictEqual(cli.detect('grok', opts).filter((f) => f.path.startsWith(home)), []);
  assert.deepStrictEqual(cli.detect('bad name;rm', opts), []);
});

test('a picked copy is used before the PATH, and only while it exists', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-pick-'));
  const picked = touch(path.join(dir, 'picked', 'zz-agent-tool.exe'));
  cli.setChosen({ 'zz-agent-tool': picked });
  try {
    assert.strictEqual(cli.findBin('zz-agent-tool', '', { PATH: '' }), picked);
    fs.rmSync(picked);
    assert.strictEqual(cli.findBin('zz-agent-tool', '', { PATH: '' }), '');
  } finally {
    cli.setChosen({});
  }
});

test('linked:use takes only a copy Detect found, keeps it in bins.json and connects that agent', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-linked-'));
  const bin = path.join(data, 'bin');
  const exe = process.platform === 'win32' ? '.exe' : '';
  const fake = touch(path.join(bin, `codex${exe}`));
  const handlers = {};
  const realCheck = cli.check;
  const oldPath = process.env.PATH;
  cli.check = async () => ({ installed: true, signedIn: true }); // nothing is started in this test
  process.env.PATH = bin;
  try {
    const { createLinked } = require('../src/main/linked');
    createLinked({
      app: { getPath: () => data, getVersion: () => '0.0.0' },
      ipcMain: { handle: (name, fn) => (handlers[name] = fn) },
      shell: { openExternal() {}, openPath() {} },
      settings: { get: () => undefined, set() {} },
      send() {},
      chatsDir: () => path.join(data, 'chats'),
      test: true,
    });
    const rows = await handlers['linked:detect']();
    const codexRow = rows.find((r) => r.key === 'codex');
    assert.ok(codexRow.found.some((f) => f.path === fake));

    await assert.rejects(handlers['linked:use']({}, 'codex', path.join(data, 'elsewhere', `codex${exe}`)), /no longer there/);
    await assert.rejects(handlers['linked:use']({}, 'nope', fake), /Unknown agent/);
    assert.ok(!fs.existsSync(path.join(data, 'linked', 'bins.json')));

    const view = await handlers['linked:use']({}, 'codex', fake);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(data, 'linked', 'bins.json'), 'utf8')), { codex: fake });
    const p = view.find((x) => x.vendor === 'codex');
    assert.ok(p && p.useDefault, 'Codex connected on this computer\'s sign-in');
    assert.strictEqual(p.status.signedIn, true);
    assert.strictEqual(cli.locate('codex', {}), fake);
  } finally {
    cli.check = realCheck;
    process.env.PATH = oldPath;
    cli.setChosen({});
  }
});
