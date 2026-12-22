'use strict';
// The resizable tasks list and side panel (src/renderer/panels.js): the widths in use, and how far a grip can go.
// The page part is tried in the real window by run-layout-selftest.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function panels() {
  const window = {};
  const file = path.join(__dirname, '..', 'src', 'renderer', 'panels.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), vm.createContext({ window }), { filename: file });
  return window.exylePanels;
}

const both = { side: true, panel: true };

test('standard widths are the stylesheet\'s, and are left alone', () => {
  const p = panels();
  assert.equal(Math.round(p.standard('side', 1320)), 259, '19.6vw of 1320');
  assert.equal(p.standard('side', 900), 224, 'never under 224');
  assert.equal(p.standard('side', 2000), 288, 'never over 288');
  assert.equal(p.standard('panel', 1320), 292);
  assert.deepEqual({ ...p.fit({ inner: 1320, wanted: { side: null, panel: null }, shown: both }) }, { side: 259, panel: 292 });
  // A narrow window with standard widths: the window's own rule (the tasks list makes room) handles it.
  assert.deepEqual({ ...p.fit({ inner: 1000, wanted: { side: null, panel: null }, shown: both }) }, { side: 224, panel: 292 });
});

test('chosen widths give way, the side panel first, so the main column keeps 480 px', () => {
  const p = panels();
  // 480 + 560 + 480 = 1520: room for everything.
  assert.deepEqual({ ...p.fit({ inner: 1600, wanted: { side: 480, panel: 560 }, shown: both }) }, { side: 480, panel: 560 });
  // 1320: the panel gives up 200 px (560 -> 360).
  assert.deepEqual({ ...p.fit({ inner: 1320, wanted: { side: 480, panel: 560 }, shown: both }) }, { side: 480, panel: 360 });
  // 1100: the panel goes down to its least (240), then the list gives the rest (480 -> 380).
  assert.deepEqual({ ...p.fit({ inner: 1100, wanted: { side: 480, panel: 560 }, shown: both }) }, { side: 380, panel: 240 });
  // Too narrow for both at their least: neither goes under its least.
  assert.deepEqual({ ...p.fit({ inner: 900, wanted: { side: 480, panel: 560 }, shown: both }) }, { side: 200, panel: 240 });
  // A closed one takes no room, and keeps its chosen width for when it opens again.
  assert.deepEqual({ ...p.fit({ inner: 1100, wanted: { side: 480, panel: 560 }, shown: { side: true, panel: false } }) }, { side: 480, panel: 560 });
  // Only a chosen width gives way; a standard one beside it stays.
  assert.deepEqual({ ...p.fit({ inner: 1200, wanted: { side: null, panel: 560 }, shown: both }) }, { side: 235, panel: 485 });
});

test('a grip goes no further than its limits and the room beside the other one', () => {
  const p = panels();
  const fitted = { side: 259, panel: 292 };
  assert.equal(p.widest('side', { inner: 1320, fitted, shown: both }), 480, 'its own limit');
  assert.equal(p.widest('panel', { inner: 1320, fitted, shown: both }), 560, 'its own limit');
  assert.equal(p.widest('side', { inner: 1100, fitted, shown: both }), 328, '1100 - 480 - 292');
  assert.equal(p.widest('panel', { inner: 1100, fitted, shown: both }), 361, '1100 - 480 - 259');
  assert.equal(p.widest('panel', { inner: 1100, fitted, shown: { side: false, panel: true } }), 560, 'the list is closed');
  assert.equal(p.widest('side', { inner: 600, fitted, shown: both }), 200, 'never under its least');
  assert.equal(p.clamp('side', 120, 480), 200);
  assert.equal(p.clamp('side', 700, 480), 480);
  assert.equal(p.clamp('panel', 300.4, 560), 300);
  assert.equal(p.clamp('panel', 'x', 560), 240);
  assert.equal(p.MAIN_MIN, 480);
  assert.deepEqual({ ...p.LIMITS.side }, { min: 200, max: 480 });
  assert.deepEqual({ ...p.LIMITS.panel }, { min: 240, max: 560 });
});

test('the processor load is for the last seconds, never the average over a time the monitor was closed', () => {
  const { cpuLoad } = require('../src/main/sysinfo');
  // One processor, its times in ms as os.cpus() gives them.
  const cpu = (idle, busy) => [{ times: { idle, user: busy, nice: 0, sys: 0, irq: 0 } }];
  assert.equal(cpuLoad(cpu(1000, 1000), 0), null, 'nothing to compare with yet');
  assert.equal(cpuLoad(cpu(1500, 2500), 2000), 75, '500 ms idle of 2000');
  // Closed for 5 minutes, busy nearly all of it and idle for the last 2 s: no reading, rather than 99%.
  assert.equal(cpuLoad(cpu(3500, 300500), 302000), null);
  // The next reading, 2 s later, is the load of those 2 s.
  assert.equal(cpuLoad(cpu(5300, 300700), 304000), 10);
  // A clock set back: no reading either.
  assert.equal(cpuLoad(cpu(5400, 301600), 1000), null);
  assert.equal(cpuLoad(cpu(5900, 303100), 3000), 75);
});

test('the agent\'s memory is read at most every 6 s, and a call in between gets the last reading at once', async () => {
  const { engineMemory } = require('../src/main/sysinfo');
  let reads = 0;
  let release;
  const read = () => {
    reads += 1;
    return new Promise((resolve) => (release = () => resolve({ bytes: reads * 1000, processes: 3 })));
  };
  assert.equal(await engineMemory(null, read, 0), null, 'no engine, nothing to read');
  // The first reading for an engine is waited for.
  const first = engineMemory(4242, read, 1000);
  release();
  assert.deepEqual(await first, { bytes: 1000, processes: 3 });
  assert.equal(reads, 1);
  // Within 6 s: the same reading, no new read.
  assert.deepEqual(await engineMemory(4242, read, Date.now() + 2000), { bytes: 1000, processes: 3 });
  assert.equal(reads, 1);
  // Later: the last reading at once while a new one is read in the background.
  assert.deepEqual(await engineMemory(4242, read, Date.now() + 7000), { bytes: 1000, processes: 3 });
  assert.equal(reads, 2);
  release();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(await engineMemory(4242, read, Date.now() + 1000), { bytes: 2000, processes: 3 });
  // Another engine (a restart): its first reading is waited for again.
  const other = engineMemory(5151, read, Date.now());
  release();
  assert.deepEqual(await other, { bytes: 3000, processes: 3 });
});
