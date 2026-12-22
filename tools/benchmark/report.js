'use strict';
const fs = require('node:fs');
const path = require('node:path');
const mib = 1024 ** 2;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length || !sorted.every(Number.isFinite)) throw new Error('Missing or invalid samples');
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}

// Exyle.exe is both the Chromium host and the Node runtime for MCP children.
// Resolve the engine subtree before classifying by executable name.
function group(rows, root) {
  const processes = new Map(rows.map(r => [r.pid, r]));
  return rows.map(r => {
    const seen = new Set();
    let ancestor = r;
    let bucket = /^(exyle|electron)$/i.test(r.name) || r.pid === root ? 'app' : 'other';
    while (ancestor.pid !== root) {
      if (/^opencode$/i.test(ancestor.name)) {
        bucket = ancestor === r ? 'engine' : 'tools';
        break;
      }
      if (seen.has(ancestor.pid) || !processes.has(ancestor.ppid)) throw new Error('Incomplete process tree');
      seen.add(ancestor.pid);
      ancestor = processes.get(ancestor.ppid);
    }
    return { ...r, bucket };
  });
}

function summarize(run) {
  if (!run.ok || run.appCode !== 0 || run.sampleCode !== 0) throw new Error('Failed run');
  const { marks, mode } = run;
  const phases = { idle: [marks.idle, marks.idleEnd] };
  const timing = { loadMs: marks.loaded - run.start };
  if (marks.first) {
    phases.stream = [marks.first, marks.done];
    phases.after = [marks.after, marks.afterEnd];
    timing.firstMs = marks.first - marks.send;
    const request = run.requests.find(r => r.tools && r.stream && r.at >= marks.send);
    if (!request || request.at > marks.first) throw new Error('Missing matching local model request');
    timing.requestMs = request.at - marks.send;
    timing.displayMs = marks.first - request.at;
  }
  if (marks.still) {
    phases.still = [marks.still, marks.stillEnd];
    phases.restored = [marks.restored, marks.restoredEnd];
  }
  if (mode === 'soak') {
    if (!marks.turn3 || marks.settled - marks.turn3 < 59900) throw new Error('Short soak test');
    phases.settled = [marks.settled, marks.settledEnd];
  }
  if (marks.first || marks.still) timing.readyMs = marks.ready - run.start;
  const workersOnly = mode.startsWith('tools-');
  const labels = new Map(run.samples.flatMap(s => s.rows.filter(r => r.role && (!workersOnly || r.pid !== run.pid))
    .map(r => [r.pid, r.role])));
  const groups = ['app', 'engine', 'tools', 'other'];
  return Object.entries(phases).map(([phase, [start, end]]) => {
    const samples = run.samples.filter(s => s.at >= start && s.at < end)
      .map(s => ({ at: s.at, rows: workersOnly
        ? s.rows.filter(r => r.pid !== run.pid).map(r => ({ ...r, bucket: 'tools' }))
        : group(s.rows, run.pid) }));
    if (samples.length < 5) throw new Error('Insufficient samples for ' + mode + ' ' + phase);
    const first = samples[0], last = samples.at(-1);
    // Duration-normalized CPU for persistent shell processes, in percent of one logical CPU.
    const hostCpu = last.rows.filter(r => r.bucket === 'app').reduce((sum, r) => {
      const initial = first.rows.find(a => a.pid === r.pid);
      if (!initial) throw new Error('App process changed during ' + phase);
      return sum + r.cpuMs - initial.cpuMs;
    }, 0);
    const series = samples.map(({ rows }) => {
      const values = { app: 0, engine: 0, tools: 0, other: 0, total: 0, workingSet: 0 };
      for (const r of rows) {
        const ram = r.privateWs / mib;
        values[r.bucket] += ram;
        values.total += ram;
        values.workingSet += r.workingSet / mib;
        const label = labels.get(r.pid);
        if (label) values[label] = (values[label] || 0) + ram;
      }
      values.appPct = 100 * values.app / values.total;
      if (!(workersOnly ? values.tools : values.app) || (timing.readyMs && !values.engine)) {
        throw new Error('Missing process in ' + phase);
      }
      return values;
    });
    const columns = [...new Set([...groups, 'total', 'workingSet', 'appPct', ...labels.values()])];
    return { mode, phase, count: samples.length,
      ...Object.fromEntries(columns.map(key => [key, median(series.map(s => s[key] || 0))])),
      peak: Math.max(...series.map(s => s.total)),
      appCpu: 100 * hostCpu / (last.at - first.at),
      ...(phase === 'idle' ? timing : {}),
    };
  });
}

function aggregate(runs) {
  return Object.values(Object.groupBy(runs.flatMap(summarize), r => r.mode + '/' + r.phase)).map(rows => {
    const { mode, phase } = rows[0];
    const result = { mode, phase, runs: rows.length };
    for (const key of Object.keys(rows[0])) {
      if (typeof rows[0][key] !== 'number' || key === 'count' || rows.some(r => r[key] === undefined)) continue;
      result[key] = Number(median(rows.map(r => r[key])).toFixed(1));
    }
    return result;
  });
}

if (require.main === module) {
  const folders = process.argv.slice(2);
  if (!folders.length) throw new Error('Usage: node report.js scratch/benchmark-... [more folders]');
  const runs = folders.flatMap(folder => fs.readdirSync(folder)
    .filter(f => /^(blank|signed-out|chat|project|effects|soak|tools-electron|tools-node)-\d+\.json$/.test(f))
    .map(f => JSON.parse(fs.readFileSync(path.join(folder, f)))));
  if (!runs.length) throw new Error('No benchmark runs found');
  const results = aggregate(runs);
  console.log('Private working set in MiB, median of per-run medians. Peak is the median of sampled maxima.');
  console.log('appCpu is % of one logical CPU. Times are ms. workingSet includes shared pages.');
  console.table(results, ['mode', 'phase', 'runs', 'app', 'engine', 'tools', 'other', 'total', 'peak',
    'appPct', 'appCpu', 'loadMs', 'readyMs', 'firstMs', 'requestMs', 'displayMs', 'workingSet']);
  console.log('Private MiB by process role');
  console.table(results, ['mode', 'phase', 'main', 'renderer', 'gpu-process', 'utility', 'playwright',
    'automation', 'computer', 'media', 'search', 'superbot']);
}
module.exports = { group, median, summarize, aggregate };
