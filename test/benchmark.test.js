'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { group, median, summarize, aggregate } = require('../tools/benchmark/report');

test('the agent owns its Node workers even when they use the same executable as the UI', () => {
  const rows = [
    { pid: 4, ppid: 3, name: 'Exyle' },
    { pid: 5, ppid: 4, name: 'powershell' },
    { pid: 2, ppid: 1, name: 'Exyle' },
    { pid: 1, ppid: 0, name: 'Exyle' },
    { pid: 3, ppid: 1, name: 'opencode' },
    { pid: 6, ppid: 1, name: 'powershell' },
  ];
  assert.deepEqual(group(rows, 1).map(r => r.bucket), ['tools', 'tools', 'app', 'app', 'engine', 'other']);
  assert.throws(() => group(rows.slice(0, 1), 1), /Incomplete/);
});

function run(values) {
  return {
    mode: 'blank', pid: 1, appCode: 0, sampleCode: 0, ok: true, start: 10,
    marks: { loaded: 60, idle: 1000, idleEnd: values.length * 1000 },
    samples: values.map((value, i) => ({
      at: i * 1000,
      rows: [{ pid: 1, ppid: 0, name: 'electron', role: 'main', privateWs: value * 2 ** 20,
        workingSet: 500 * 2 ** 20, cpuMs: 10 + i * 250 }],
    })),
  };
}

test('measures private MiB, excludes startup and normalizes CPU to a single logical processor', () => {
  const [row] = summarize(run([300, 11, 12, 9, 10, 13, 14]));
  assert.equal(row.app, 11.5);
  assert.equal(row.total, 11.5);
  assert.equal(row.workingSet, 500);
  assert.equal(row.peak, 14);
  assert.equal(row.appCpu, 25);
  assert.equal(row.loadMs, 50);
});

test('longer runs have equal weight and incomplete runs are rejected', () => {
  const [result] = aggregate([run([0, 1, 1, 1, 1, 1]), run([0, 3, 3, 3, 3, 3, 3, 3])]);
  assert.equal(result.total, 2);
  assert.throws(() => summarize(run([0, 3, 3])), /Insufficient/);
  assert.throws(() => summarize({ ok: false }), /Failed/);
  assert.throws(() => median([3, NaN]), /invalid/);
});

test('the runtime comparison excludes the Node driver and includes nested tool helpers', () => {
  const trial = run([10, 10, 10, 10, 10, 10]);
  trial.mode = 'tools-electron';
  for (const s of trial.samples) {
    s.rows.push({ ...s.rows[0], pid: 2, ppid: 1, name: 'Exyle', role: 'computer' },
      { ...s.rows[0], pid: 3, ppid: 2, name: 'powershell', role: 'automation' });
  }
  const [row] = summarize(trial);
  assert.equal(row.total, 20);
  assert.equal(row.tools, 20);
  assert.equal(row.app, 0);
  assert.equal(row.automation, 10);
});

test('extended idle measurement requires a third reply and a full minute to settle', () => {
  const trial = run([100, 100, 100, 100, 100, 100]);
  trial.mode = 'soak';
  Object.assign(trial.marks, { turn3: 10000, settled: 70000, settledEnd: 76000 });
  trial.samples.push(...trial.samples.map(s => ({ ...s, at: 70000 + s.at })));
  assert.equal(summarize(trial).at(-1).phase, 'settled');
  trial.marks.settled = 50000;
  assert.throws(() => summarize(trial), /Short soak/);
});
