'use strict';
/**
 * The System panel: how much memory exyle itself uses (app windows plus the agent engine), the computer's memory,
 * the graphics card and the processor. Adapted from github.com/KyleSau/harness-xp.
 */
const os = require('node:os');
const { execFile } = require('node:child_process');
const { diskSpace } = require('./disk');

const run = (cmd, args, timeoutMs = 4000) =>
  new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: timeoutMs }, (err, stdout) => resolve(err ? '' : String(stdout)));
  });

function parseGpu(csv) {
  const number = (s) => (s !== undefined && s !== '' && Number.isFinite(Number(s)) ? Number(s) : null);
  return String(csv)
    .split(/\r?\n/)
    .map((l) => l.split(',').map((x) => x.trim()))
    .filter((p) => p.length >= 3 && p[0] && Number(p[2]) > 0)
    .map((p) => ({ name: p[0], usedMb: Number(p[1]) || 0, totalMb: Number(p[2]) || 0, load: number(p[3]) }));
}

async function gpus() {
  return parseGpu(await run('nvidia-smi', ['--query-gpu=name,memory.used,memory.total,utilization.gpu', '--format=csv,noheader,nounits']));
}

/**
 * Processor load since the last reading, in percent. The first reading has nothing to compare with, and neither has
 * one after more than 10 s without readings (the System monitor was closed or the window hidden): it would give the
 * average over that whole time as the load now. Both are null, and the next reading is right.
 */
const CPU_GAP_MS = 10000;
let lastCpu = null;
function cpuLoad(cpus = os.cpus(), at = Date.now()) {
  const now = cpus.reduce((a, c) => {
    const t = c.times;
    return { idle: a.idle + t.idle, total: a.total + t.user + t.nice + t.sys + t.irq + t.idle, at };
  }, { idle: 0, total: 0, at });
  const prev = lastCpu;
  lastCpu = now;
  if (!prev || at - prev.at > CPU_GAP_MS || at < prev.at || now.total === prev.total) return null;
  return Math.round((1 - (now.idle - prev.idle) / (now.total - prev.total)) * 100);
}

/** Memory of a process tree from `ps -A -o pid=,ppid=,rss=` (one "pid parent kilobytes" line per process). */
function parseTree(text, root) {
  const rows = String(text)
    .split(/\r?\n/)
    .map((l) => l.trim().split(/\s+/).map(Number))
    .filter((r) => r.length === 3 && r.every(Number.isFinite));
  const ids = new Set([Number(root)]);
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid, parent] of rows) {
      if (ids.has(parent) && !ids.has(pid)) {
        ids.add(pid);
        grew = true;
      }
    }
  }
  const mine = rows.filter(([pid]) => ids.has(pid));
  return mine.length ? { bytes: mine.reduce((sum, r) => sum + r[2] * 1024, 0), processes: mine.length } : null;
}

/** Memory in use by a process tree rooted at `pid` (the engine and anything it started). */
async function treeMemory(pid) {
  if (!pid) return null;
  if (process.platform !== 'win32') return parseTree(await run('ps', ['-A', '-o', 'pid=,ppid=,rss=']), pid);
  const script = `$all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize;` +
    `$ids = New-Object System.Collections.Generic.HashSet[int]; [void]$ids.Add(${Number(pid)});` +
    `do { $n = $ids.Count; foreach ($p in $all) { if ($ids.Contains([int]$p.ParentProcessId)) { [void]$ids.Add([int]$p.ProcessId) } } } while ($ids.Count -ne $n);` +
    `$sum = 0; $cnt = 0; foreach ($p in $all) { if ($ids.Contains([int]$p.ProcessId)) { $sum += $p.WorkingSetSize; $cnt++ } }; "$sum $cnt"`;
  const out = (await run('powershell.exe', ['-NoProfile', '-Command', script], 8000)).trim();
  const [bytes, count] = out.split(/\s+/).map(Number);
  return Number.isFinite(bytes) ? { bytes, processes: count || 0 } : null;
}

/**
 * The agent's memory for the System monitor, which reads every 2 s while it is open. On Windows a reading is a
 * PowerShell run (about half a second of work), so it is read again at most every 6 s, in the background: a call
 * in between gets the last reading at once. Only the first reading for an engine is waited for.
 */
const ENGINE_MEMORY_EVERY_MS = 6000;
let engineMemoryRead = { pid: null, at: 0, value: null, pending: null };
async function engineMemory(pid, read = treeMemory, now = Date.now()) {
  if (!pid) return null;
  const last = engineMemoryRead.pid === pid ? engineMemoryRead : (engineMemoryRead = { pid, at: 0, value: null, pending: null });
  if (!last.pending && (!last.at || now - last.at >= ENGINE_MEMORY_EVERY_MS)) {
    last.pending = read(pid)
      .catch(() => null)
      .then((value) => {
        Object.assign(last, { value, at: Date.now(), pending: null });
        return value;
      });
  }
  return last.at ? last.value : last.pending;
}

/** @param {{ appMetrics: Electron.ProcessMetric[], enginePid: number|null }} */
async function sysinfo({ appMetrics, enginePid }) {
  const [g, engine, disk] = await Promise.all([gpus(), engineMemory(enginePid), diskSpace()]);
  const appBytes = (appMetrics || []).reduce((s, m) => s + ((m.memory && m.memory.workingSetSize) || 0) * 1024, 0);
  const total = os.totalmem();
  const free = os.freemem();
  const cpus = os.cpus();
  return {
    exyle: { appBytes, appProcesses: (appMetrics || []).length, engineBytes: engine ? engine.bytes : null, engineProcesses: engine ? engine.processes : 0 },
    memory: { total, free, used: total - free },
    disk,
    gpus: g,
    cpu: { name: (cpus[0] && cpus[0].model.trim()) || '', threads: cpus.length, load: cpuLoad() },
    at: Date.now(),
  };
}

module.exports = { sysinfo, parseGpu, parseTree, treeMemory, engineMemory, cpuLoad };
