'use strict';
// What differs from one system to the next: where the engine program is, which browser is driven, what the agent is
// told about Windows app control, and how the engine's memory is measured.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { engineBinary } = require('../src/main/engine');
const { engineConfig, findBrowser, instructionsFor, INSTRUCTIONS } = require('../src/main/engine-config');
const { parseTree } = require('../src/main/sysinfo');

test('an installed app runs the engine it carries; a source folder runs the one npm installed', () => {
  const resources = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-resources-'));
  const fromSource = engineBinary({ resources });
  assert.ok(fs.existsSync(fromSource), `the engine npm installed is at ${fromSource}`);
  assert.match(fromSource, /node_modules[\\/]opencode-ai[\\/]bin[\\/]opencode(\.exe)?$/);

  fs.mkdirSync(path.join(resources, 'engine'));
  for (const [platform, name] of [['win32', 'opencode.exe'], ['darwin', 'opencode'], ['linux', 'opencode']]) {
    const carried = path.join(resources, 'engine', name);
    fs.writeFileSync(carried, '');
    assert.equal(engineBinary({ resources, platform }), carried);
    fs.rmSync(carried);
    assert.equal(engineBinary({ resources, platform }), fromSource, 'without a carried engine it falls back');
  }
  assert.equal(engineBinary({ resources: undefined }), fromSource);
});

test('the browser is the Edge or Chrome on the computer: Edge first on Windows, Chrome first elsewhere, or none', () => {
  const env = { 'PROGRAMFILES(X86)': 'C:\\Program Files (x86)', PROGRAMFILES: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' };
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const chromeUser = 'C:\\Users\\a\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe';
  const has = (...files) => (p) => files.includes(p);
  assert.equal(findBrowser({ platform: 'win32', env, exists: has(edge, chromeUser) }), 'msedge');
  assert.equal(findBrowser({ platform: 'win32', env, exists: has(chromeUser) }), 'chrome');
  assert.equal(findBrowser({ platform: 'win32', env, exists: has() }), null);

  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const macEdge = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
  assert.equal(findBrowser({ platform: 'darwin', exists: has(macChrome, macEdge) }), 'chrome');
  assert.equal(findBrowser({ platform: 'darwin', exists: has(macEdge) }), 'msedge');
  assert.equal(findBrowser({ platform: 'darwin', exists: has() }), null);

  assert.equal(findBrowser({ platform: 'linux', exists: has('/opt/google/chrome/chrome') }), 'chrome');
  assert.equal(findBrowser({ platform: 'linux', exists: has('/opt/microsoft/msedge/msedge') }), 'msedge');
  assert.equal(findBrowser({ platform: 'linux', exists: has('/usr/bin/firefox') }), null);
  assert.equal(findBrowser({ platform: 'freebsd', exists: () => true }), null);
});

test('the engine gets browser tools only when a browser was found, and drives the one found', () => {
  const base = { gatewayURL: 'http://127.0.0.1:8787/v1', dataDir: path.join(os.tmpdir(), 'exyle-platform-test'), workspace: os.tmpdir() };
  const withChrome = engineConfig({ ...base, browserChannel: 'chrome' });
  const command = withChrome.mcp.web.command;
  assert.equal(command[command.indexOf('--browser') + 1], 'chrome');
  assert.equal(withChrome.permission.web_browser_click, 'ask');

  const none = engineConfig({ ...base, browserChannel: null, computer: false });
  // Web search and the superbot-tools suite run on this computer whether or not a browser was found; pictures (exyle's) are what is left.
  assert.deepEqual(Object.keys(none.mcp), ['search', 'sbt', 'media']);
  assert.equal(none.permission.web_browser_click, undefined);
  for (const [k, v] of Object.entries({ edit: 'ask', bash: 'ask', webfetch: 'ask', search_web: 'allow', media_create_image: 'allow', media_make_video: 'allow', 'sbt_*': 'ask', sbt_desktop_read: 'allow', sbt_web_search: 'allow' })) assert.equal(none.permission[k], v, k);
  assert.deepEqual(none.permission.skill, { '*': 'allow', 'customize-opencode': 'deny' });
  assert.equal(none.permission.sbt_desktop_write, undefined, 'a tool not listed falls under sbt_* (ask)');
});

test('only the Windows agent is told about Windows app control; the rest of its instructions are the same', () => {
  const windows = instructionsFor('win32');
  assert.match(windows, /computer_list_windows/);
  for (const platform of ['darwin', 'linux']) {
    const other = instructionsFor(platform);
    assert.doesNotMatch(other, /computer_|native Windows/);
    assert.match(other, /CAPTCHA/);
    assert.match(other, /No sexual content involving minors/);
    // Taking the Windows lines out of the Windows text gives exactly the other text.
    assert.equal(windows.split('\n').filter((line) => !/native Windows work|computer_click, computer_type_text/.test(line)).join('\n'), other);
  }
  assert.equal(INSTRUCTIONS, instructionsFor(process.platform));
});

test('the engine\'s memory on macOS and Linux is the sum over its process tree', () => {
  const ps = ['  1     0   900', ' 50     1  1000', ' 51    50  2000', ' 52    51   500', ' 60     1  7000', 'junk line', ''].join('\n');
  assert.deepEqual(parseTree(ps, 50), { bytes: 3500 * 1024, processes: 3 });
  assert.deepEqual(parseTree(ps, 60), { bytes: 7000 * 1024, processes: 1 });
  assert.equal(parseTree(ps, 999), null);
  assert.equal(parseTree('', 50), null);
});

test('the instructions give the computer\'s time zone, so times are converted to it, and leave it out when unknown', () => {
  const pacific = instructionsFor('win32', 'America/Los_Angeles');
  assert.match(pacific, /The person's time zone is America\/Los_Angeles\./);
  assert.match(pacific, /usually Eastern/);
  assert.doesNotMatch(instructionsFor('win32', ''), /time zone/);
});
