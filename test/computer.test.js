'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ComputerHost, TOOLS, callTool } = require('../src/main/computer-mcp');
const { computerServer } = require('../src/main/engine-config');
const { McpClient, contentText } = require('./mcp-client');

// The last three tests work the real screen: they read the open windows, save full-screen pictures,
// open a test window and send real clicks and typing to it. On someone's own computer the clicks and
// the text land in whatever window is in front, so they run only on a build machine (CI) or when
// asked for with EXYLE_REAL_DESKTOP_TESTS=1.
const REAL_SCREEN = process.platform !== 'win32'
  ? 'Windows only'
  : (process.env.CI === 'true' || process.env.EXYLE_REAL_DESKTOP_TESTS === '1')
    ? false
    : 'works the real screen: set EXYLE_REAL_DESKTOP_TESTS=1 to run it (CI runs it by itself)';

test('computer tool schemas cover read and controlled native actions', async () => {
  assert.deepEqual(TOOLS.map((tool) => tool.name), ['snapshot', 'list_windows', 'click', 'type_text', 'press_key', 'scroll', 'launch']);
  await assert.rejects(() => callTool({ call: async () => { throw new Error('must not run'); } }, 'click', { x: 'not-a-number', y: 20 }), /finite screen coordinate/);
});

test('the native MCP server lists its tools and reads windows', { skip: REAL_SCREEN, timeout: 60000 }, async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-computer-mcp-'));
  const client = new McpClient(computerServer({ dataDir: out, workspace: out, nodePath: process.execPath }));
  try {
    await client.start();
    const tools = await client.request('tools/list');
    assert.deepEqual(tools.tools.map((tool) => tool.name), TOOLS.map((tool) => tool.name));
    const windows = await client.call('list_windows');
    assert.match(contentText(windows), /"windows"/);
  } finally {
    await client.stop();
  }
});

test('native input, window reading and desktop capture work', { skip: REAL_SCREEN }, async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-computer-read-'));
  const host = new ComputerHost(out);
  try {
    await host.start();
    const windows = await host.call('windows');
    assert.ok(Array.isArray(windows.windows));
    const shot = await host.call('snapshot', { controls: false });
    assert.equal(fs.existsSync(shot.screenshot), true);
    assert.equal(fs.readFileSync(shot.screenshot).subarray(1, 4).toString(), 'PNG');
    assert.ok(shot.width > 0 && shot.height > 0);
  } finally {
    await host.stop();
  }
});

test('a real native button can be clicked and text can be typed', { skip: REAL_SCREEN }, async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-computer-act-'));
  const clicked = path.join(out, 'clicked.txt');
  const typed = path.join(out, 'typed.txt');
  const { spawn } = require('node:child_process');
  const target = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'native-target.ps1'), '-ResultFile', clicked, '-TextFile', typed], { windowsHide: false, stdio: ['ignore', 'pipe', 'pipe'] });
  let targetError = '';
  target.stderr.on('data', (chunk) => { targetError += String(chunk); });
  const host = new ComputerHost(out);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    await host.start();
    let button;
    let edit;
    let lastControls = [];
    for (let i = 0; i < 40 && (!button || !edit); i += 1) {
      await sleep(250);
      const snap = await host.call('snapshot', { controls: true, pid: target.pid });
      lastControls = snap.controls;
      button = snap.controls.find((c) => c.name === 'exyle test button');
      edit = snap.controls.find((c) => c.name === 'exyle text target');
    }
    const diagnostic = `${targetError}\nVisible controls: ${lastControls.slice(0, 40).map((c) => `${c.type}:${c.name}`).join(' | ')}`;
    assert.ok(button, `the test button is visible to UI Automation. ${diagnostic}`);
    assert.ok(edit, `the test input is visible to UI Automation. ${diagnostic}`);
    await host.call('click', { x: button.x, y: button.y });
    await host.call('click', { x: edit.x, y: edit.y });
    await host.call('type', { text: 'Native text ✓' });
    // Typing returns once the keys are queued; the window takes them a moment later, so wait for the whole text.
    const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
    for (let i = 0; i < 40 && (read(clicked) !== 'native click worked' || read(typed) !== 'Native text ✓'); i += 1) await sleep(150);
    assert.equal(fs.readFileSync(clicked, 'utf8'), 'native click worked');
    assert.equal(fs.readFileSync(typed, 'utf8'), 'Native text ✓');
  } finally {
    await host.stop();
    target.kill();
  }
});
