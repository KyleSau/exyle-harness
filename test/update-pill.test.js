'use strict';
/** The version pill in the title bar (updater-ui.js, window.exyleUpdatePill): what it says and does in each state. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function pillFor() {
  const window = {}; // no window.exyle: the script defines the pill's logic and builds nothing
  const file = path.join(__dirname, '..', 'src', 'renderer', 'updater-ui.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), vm.createContext({ window, document: {} }), { filename: file });
  return window.exyleUpdatePill;
}
const pill = pillFor();
const s = (patch) => ({ status: 'idle', current: '0.1.0', version: '', percent: 0, mode: 'auto', quiet: false, ...patch });

test('always shows the version; a click checks for updates', () => {
  for (const status of ['idle', 'none']) {
    const p = pill(s({ status }), '0.1.0');
    assert.equal(p.version, '0.1.0');
    assert.equal(p.label, '');
    assert.equal(p.kind, 'quiet');
    assert.equal(p.action, 'check');
    assert.equal(p.disabled, false);
  }
  assert.match(pill(s({ status: 'none' }), '').title, /latest/);
});

test('an update: "Update Exyle now" with the new version until clicked; nothing restarts by itself', () => {
  const p = pill(s({ status: 'available', version: '0.1.1' }), '0.1.0');
  assert.deepEqual([p.kind, p.label, p.version, p.action], ['update', 'Update Exyle now', '0.1.1', 'download']);
  const q = pill(s({ status: 'downloading', version: '0.1.1', percent: 42 }));
  assert.deepEqual([q.kind, q.label, q.action, q.disabled], ['update', 'Update Exyle now', 'download', false], 'a background download still waits for the click');
  const d = pill(s({ status: 'downloading', version: '0.1.1', percent: 42, asked: true }));
  assert.deepEqual([d.kind, d.label, d.disabled], ['busy', 'Updating 42%', true]);
  const r = pill(s({ status: 'ready', version: '0.1.1' }));
  assert.deepEqual([r.kind, r.label, r.action], ['update', 'Update Exyle now', 'install']);
  const i = pill(s({ status: 'installing', version: '0.1.1' }));
  assert.deepEqual([i.kind, i.label, i.disabled], ['busy', 'Restarting', true]);
});

test('an unsigned Mac or the .deb: the button says Download (the download page), not Update now', () => {
  const p = pill(s({ status: 'available', version: '0.1.1', mode: 'manual' }));
  assert.deepEqual([p.label, p.action], ['Download', 'download']);
});

test('the first run after an update says "Updated" with the new version', () => {
  const p = pill(s({ status: 'none', current: '0.1.1' }), '0.1.0');
  assert.deepEqual([p.kind, p.label, p.version], ['done', 'Updated', '0.1.1']);
  assert.match(p.title, /0\.1\.0 to 0\.1\.1/);
  assert.equal(pill(s({ status: 'none', current: '0.1.1' }), '0.1.1').kind, 'quiet', 'not on later runs');
  assert.equal(pill(s({ status: 'none', current: '0.1.1' }), '').kind, 'quiet', 'not on a first install');
});

test('errors: a quiet failed check stays the plain version; a failed update the person started shows and retries', () => {
  assert.equal(pill(s({ status: 'error', quiet: true, error: 'offline' })).kind, 'quiet');
  const e = pill(s({ status: 'error', quiet: false, error: 'The download failed' }));
  assert.deepEqual([e.kind, e.label, e.action], ['error', 'Update failed', 'check']);
  assert.match(e.title, /download failed/);
});

test('not the installed app: the version shows, the click does nothing', () => {
  const p = pill(s({ status: 'off' }));
  assert.deepEqual([p.version, p.action], ['0.1.0', 'none']);
  assert.match(p.title, /installed app/);
});

test('the pill sits in the title bar and is wired to the updater', () => {
  const ui = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'updater-ui.js'), 'utf8');
  assert.match(ui, /querySelector\('\.titlebar \.tb-actions'\)/);
  assert.match(ui, /pillAction === 'download'\) return render\(await api\.download\(\)\)/);
  assert.match(ui, /pillAction === 'install'\) return render\(await api\.install\(\)\)/);
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'updater.css'), 'utf8');
  assert.match(css, /\.titlebar \.update-pill \{ -webkit-app-region: no-drag;/, 'clickable inside the draggable bar');
});
