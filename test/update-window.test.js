'use strict';
/**
 * The update window (updater-ui.js, window.exyleUpdateWindowBusy): when Update now is greyed out and Later hidden.
 * 0.1.2 greyed out Update now for 0.1.3 once the background download had finished, and hid Later.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load() {
  const window = {}; // no window.exyle: the script defines its logic and builds nothing
  const file = path.join(__dirname, '..', 'src', 'renderer', 'updater-ui.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), vm.createContext({ window, document: {} }), { filename: file });
  return window;
}
const ui = load();
const busy = ui.exyleUpdateWindowBusy;
// The script runs in its own context: its arrays and objects are copied out plainly before they are compared.
const plain = (x) => JSON.parse(JSON.stringify(x));
const plan = (...a) => plain(ui.exyleResumePlan(...a));
const s = (patch) => ({ status: 'idle', current: '0.1.2', version: '0.1.3', percent: 0, mode: 'auto', quiet: false, prompt: true, ...patch });

test('an update fetched in the background is one click away: Update now stays live and Later stays', () => {
  assert.equal(busy(s({ status: 'ready', percent: 100 })), false, 'downloaded in the background, nobody clicked yet');
  assert.equal(busy(s({ status: 'downloading', percent: 40 })), false, 'still downloading in the background');
  assert.equal(busy(s({ status: 'available' })), false);
  assert.equal(busy(s({ status: 'error', error: 'offline' })), false, 'Try again stays live');
});

test('busy once the person pressed Update now, and while it installs', () => {
  assert.equal(busy(s({ status: 'downloading', percent: 40, asked: true })), true);
  assert.equal(busy(s({ status: 'ready', percent: 100, asked: true })), true, 'about to install');
  assert.equal(busy(s({ status: 'installing' })), true);
  assert.equal(busy(null), true);
});

test('the window uses it for Update now and Later', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'updater-ui.js'), 'utf8');
  assert.match(src, /const working = window\.exyleUpdateWindowBusy\(s\);/);
  assert.match(src, /now\.disabled = working;/);
  assert.match(src, /later\.hidden = working;/);
});

test('the pill says running tasks go on after the restart', () => {
  const p = ui.exyleUpdatePill(s({ status: 'ready', busy: true }));
  assert.equal(p.label, 'Update Exyle now');
  assert.match(p.title, /running now go on after the restart/);
  assert.doesNotMatch(ui.exyleUpdatePill(s({ status: 'ready' })).title, /running/);
});

test('after an update restart: the open task comes back, running tasks go on, unsent text returns', () => {
  const saved = {
    busy: ['ses_eng'],
    snapshot: { computer: '', current: 'ses_open', busy: ['ses_open', 'ses_lkx1'], drafts: [['ses_open', { text: 'half', files: [] }], [null, { text: 'new', files: [] }], ['ses_gone', { text: 'x', files: [] }]] },
  };
  const here = new Set(['ses_open', 'ses_eng', 'ses_lkx1']);
  const p = plan(saved, { present: (id) => here.has(id) });
  assert.equal(p.open, 'ses_open');
  assert.deepEqual([...p.cont].sort(), ['ses_eng', 'ses_lkx1', 'ses_open']);
  assert.deepEqual(p.drafts.map((d) => d[0]), ['ses_open', null], 'the draft of a task that is gone is dropped');
});

test('nothing goes on twice, a swarm\'s task is only opened, and another computer\'s tasks are never told to go on', () => {
  const present = () => true;
  const saved = { busy: ['ses_a'], snapshot: { computer: '', current: 'ses_a', busy: ['ses_b', 'ses_c'], drafts: [] } };
  assert.deepEqual(plan(saved, { present, runningNow: (id) => id === 'ses_b', skip: (id) => id === 'ses_c' }).cont, ['ses_a']);
  const remote = { busy: ['ses_local'], snapshot: { computer: 'pc2', current: 'ses_r', busy: ['ses_r'], drafts: [[null, { text: 'x', files: [] }]] } };
  assert.deepEqual(plan(remote, { present, computer: 'pc2' }), { open: 'ses_r', cont: [], drafts: [[null, { text: 'x', files: [] }]] }, 'the other computer\'s tasks did not stop');
  assert.deepEqual(plan(remote, { present, computer: '' }), { open: '', cont: ['ses_local'], drafts: [] }, 'this computer\'s running tasks go on; nothing of the other view is guessed');
  assert.deepEqual(plan({ busy: ['ses_x'] }, { present }), { open: '', cont: ['ses_x'], drafts: [] }, 'without the window\'s part the engine\'s tasks still go on');
  assert.deepEqual(plan(null, { present }), { open: '', cont: [], drafts: [] });
  assert.deepEqual(plan(saved, { present: () => false }), { open: '', cont: [], drafts: [] }, 'tasks that are not in the list now are left alone');
});
