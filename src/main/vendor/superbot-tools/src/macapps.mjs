// Native Mac app control via AppleScript / JXA (osascript), app routing,
// bug reports and Terminal text entry.
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { onPath } from './local.mjs';
import { stateDir, readJson, writeJson } from './state.mjs';

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

function osa(args, timeoutMs = 30000) {
  if (!IS_MAC) return { ok: false, out: '', err: 'macOS only (osascript is not available on this system)', status: 127 };
  const r = spawnSync('osascript', args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim(), status: r.status };
}

function attachedFile() {
  return join(stateDir('mac'), 'attached.json');
}

export function macAttach(app, options = {}) {
  if (!app) throw new Error('an app name is required');
  const attached = readJson(attachedFile(), {});
  attached[options.session || 'default'] = { app, attachedAt: new Date().toISOString() };
  writeJson(attachedFile(), attached);
  return { session: options.session || 'default', app, attached: true };
}

export function macOpen(app, options = {}) {
  if (IS_MAC) {
    const r = spawnSync('open', ['-a', app], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error('could not open "' + app + '": ' + ((r.stderr || '').trim() || 'app not found'));
  } else if (IS_WIN) {
    // A detached start passed verbatim to cmd so inner quotes are not escaped; the caller never waits on it.
    try {
      spawn('cmd.exe', ['/d', '/s', '/c', 'start "" "' + String(app).replace(/"/g, '') + '"'], { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true }).unref();
    } catch (e) {
      throw new Error('could not open "' + app + '": ' + (e.message || 'start failed'));
    }
  } else if (!app) {
    throw new Error('an app name is required');
  }
  const attached = readJson(attachedFile(), {});
  attached[options.session || 'default'] = { app, attachedAt: new Date().toISOString() };
  writeJson(attachedFile(), attached);
  return { session: options.session || 'default', app, opened: true };
}

export function macClose(options = {}) {
  const attached = readJson(attachedFile(), {});
  const session = options.session || 'default';
  const app = attached[session]?.app;
  delete attached[session];
  writeJson(attachedFile(), attached);
  return { session, app: app || null, detached: true };
}

function attachedApp(session = 'default') {
  const attached = readJson(attachedFile(), {});
  const a = attached[session];
  if (!a) throw new Error('no Mac app attached: run mac_attach <app> or mac_open <app> first');
  return a.app;
}

const SNAPSHOT_JXA = `function run(argv) {
  const appName = argv[0];
  const se = Application('System Events');
  let proc;
  try { proc = se.processes.byName(appName); } catch (e) { return JSON.stringify({ error: 'process not found: ' + appName }); }
  if (!proc.exists()) return JSON.stringify({ error: 'app is not running: ' + appName });
  const out = [];
  let index = 0;
  function label(el) {
    let parts = [];
    try { const n = el.name(); if (n) parts.push(String(n)); } catch (e) {}
    try { const d = el.description(); if (d && parts.indexOf(d) === -1) parts.push(String(d)); } catch (e) {}
    try { const v = el.value(); if (v !== null && v !== undefined && typeof v !== 'object' && String(v).length < 120) parts.push('value=' + String(v)); } catch (e) {}
    return parts.join(' | ').slice(0, 200);
  }
  function walk(el, depth) {
    if (depth > 7 || out.length >= 300) return;
    let kids = [];
    try { kids = el.uiElements(); } catch (e) { kids = []; }
    for (const kid of kids) {
      if (out.length >= 300) return;
      let role = '';
      let subrole = '';
      try { role = String(kid.role()); } catch (e) {}
      try { subrole = String(kid.subrole()); } catch (e) {}
      const entry = { index: index++, role, subrole: subrole || undefined, label: label(kid) };
      try { const p = kid.position(); if (p) entry.position = [p[0], p[1]]; } catch (e) {}
      try { const s = kid.size(); if (s) entry.size = [s[0], s[1]]; } catch (e) {}
      out.push(entry);
      walk(kid, depth + 1);
    }
  }
  try {
    const wins = proc.windows();
    const winInfo = [];
    for (const w of wins) {
      let name = '';
      try { name = w.name(); } catch (e) {}
      winInfo.push(String(name || ''));
      walk(w, 0);
    }
    let front = '';
    try { front = String(proc.frontmost()); } catch (e) {}
    return JSON.stringify({ app: appName, frontmost: front === 'true', windows: winInfo, elements: out });
  } catch (e) {
    return JSON.stringify({ error: 'accessibility read failed: ' + (e.message || e) });
  }
}`;

export function macSnapshot(options = {}) {
  const app = options.app || attachedApp(options.session);
  const r = osa(['-l', 'JavaScript', '-e', SNAPSHOT_JXA, app]);
  if (!r.ok) return { app, error: r.err || 'osascript failed', elements: [] };
  try {
    const data = JSON.parse(r.out);
    return data.error ? { app, error: data.error, elements: [] } : data;
  } catch {
    return { app, error: 'could not parse accessibility output', raw: r.out.slice(0, 500), elements: [] };
  }
}

const ACT_JXA = `function run(argv) {
  const appName = argv[0];
  const action = argv[1];
  const index = Number(argv[2]);
  const text = argv[3] || '';
  const se = Application('System Events');
  const proc = se.processes.byName(appName);
  if (!proc.exists()) return JSON.stringify({ error: 'app is not running: ' + appName });
  let n = 0;
  let target = null;
  function walk(el, depth) {
    if (depth > 7 || target) return;
    let kids = [];
    try { kids = el.uiElements(); } catch (e) { kids = []; }
    for (const kid of kids) {
      if (target) return;
      if (n === index) { target = kid; return; }
      n++;
      walk(kid, depth + 1);
    }
  }
  try {
    for (const w of proc.windows()) { walk(w, 0); if (target) break; }
  } catch (e) { return JSON.stringify({ error: 'accessibility read failed: ' + (e.message || e) }); }
  if (!target) return JSON.stringify({ error: 'element index ' + index + ' not found; snapshot again' });
  try {
    if (action === 'click') { target.actions.byName('AXPress').perform(); }
    else if (action === 'type' || action === 'set_value') { target.value = text; }
    else if (action === 'focus') { target.actions.byName('AXFocused').perform(); }
    else return JSON.stringify({ error: 'unknown action ' + action });
    return JSON.stringify({ ok: true, action, index });
  } catch (e) {
    return JSON.stringify({ error: (e.message || String(e)) });
  }
}`;

export function macAct(action, options = {}) {
  const app = options.app || attachedApp(options.session);
  const index = options.elementIndex ?? options.index;
  if (index === undefined || index === null) throw new Error('an element index from mac_snapshot is required');
  const r = osa(['-l', 'JavaScript', '-e', ACT_JXA, app, action, String(index), options.text || options.value || '']);
  if (!r.ok) return { app, verified: false, error: r.err || 'osascript failed' };
  try { return { app, ...JSON.parse(r.out), verified: false }; } catch { return { app, verified: false, error: 'unparseable result', raw: r.out.slice(0, 300) }; }
}

export function macScreenshot(path, options = {}) {
  if (!IS_MAC) throw new Error('mac_screenshot is macOS only (use computer_snapshot on Windows).');
  const app = options.app || attachedApp(options.session);
  const outPath = path || join(stateDir('mac'), 'mac-' + Date.now() + '.png');
  // Front-window bounds via System Events; whole screen if unavailable.
  let region = null;
  try {
    const r = osa(['-e', 'tell application "System Events" to tell process "' + app.replace(/"/g, '\\"') + '" to get {position, size} of window 1']);
    if (r.ok) {
      const nums = r.out.split(',').map((s) => Number(s.trim()));
      if (nums.length === 4 && nums.every((n) => Number.isFinite(n))) region = nums;
    }
  } catch { /* ignore */ }
  const args = ['-x', '-o'];
  if (region) args.push('-R', region[0] + ',' + region[1] + ',' + region[2] + ',' + region[3]);
  args.push(outPath);
  const r = spawnSync('screencapture', args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('screencapture failed: ' + (r.stderr || '').trim());
  return { app, path: outPath, region: region || 'screen' };
}

export function macScript(script, options = {}) {
  const language = options.javascript || options.lang === 'js' ? 'JavaScript' : 'AppleScript';
  const r = language === 'JavaScript' ? osa(['-l', 'JavaScript', '-e', script]) : osa(['-e', script]);
  if (!r.ok) throw new Error('osascript failed: ' + r.err);
  return { language, output: r.out };
}

export function computerAccess() {
  const r = osa(['-e', 'tell application "System Events" to get name of first process whose frontmost is true'], 8000);
  if (!IS_MAC) {
    return { granted: false, backend: IS_WIN ? 'Windows native computer tools (computer-mcp.js)' : 'not available on this system', detail: IS_WIN ? 'macOS System Events is not present here; native Windows app control is done with the computer tools.' : 'Native app control here uses the system tools.', fix: null };
  }
  return {
    granted: r.ok,
    backend: 'macOS AppleScript / System Events',
    detail: r.ok ? 'System Events answered: ' + r.out : (r.err || 'not granted'),
    fix: r.ok ? null : 'Grant Accessibility to the terminal app running sbt in System Settings > Privacy & Security > Accessibility.',
  };
}

// --- route -------------------------------------------------------------------
const ROUTES = [
  { keywords: ['web', 'site', 'browser', 'scrape', 'html'], programs: ['Google Chrome', 'Brave Browser', 'Safari'] },
  { keywords: ['code', 'program', 'script', 'repo', 'git', 'develop'], programs: ['Cursor', 'Code', 'Antigravity'] },
  { keywords: ['image', 'picture', 'photo', 'design', 'draw'], programs: ['Keynote', 'Preview'] },
  { keywords: ['doc', 'word', 'document', 'report', 'pdf'], programs: ['Pages', 'Microsoft Word', 'LibreOffice'] },
  { keywords: ['sheet', 'excel', 'spreadsheet', 'numbers', 'csv'], programs: ['Numbers', 'Microsoft Excel'] },
  { keywords: ['slide', 'deck', 'presentation', 'powerpoint'], programs: ['Keynote', 'Microsoft PowerPoint'] },
  { keywords: ['audio', 'music', 'voice', 'sound'], programs: ['GarageBand', 'QuickTime Player'] },
  { keywords: ['video', 'clip', 'movie'], programs: ['QuickTime Player', 'iMovie'] },
];

function installedApps() {
  if (IS_MAC) {
    try { return readdirSync('/Applications').filter((f) => f.endsWith('.app')).map((f) => f.slice(0, -4)); } catch { return []; }
  }
  if (IS_WIN) {
    const dirs = [join(process.env.PROGRAMFILES || 'C:\\Program Files'), join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)')];
    const names = [];
    for (const d of dirs) {
      try { for (const f of readdirSync(d)) if (f.endsWith('.exe')) names.push(f.slice(0, -4)); } catch { /* none */ }
    }
    return names;
  }
  return [];
}

export function route(goal, options = {}) {
  const text = String(goal || '').toLowerCase();
  const apps = installedApps();
  const matched = ROUTES.find((r) => r.keywords.some((k) => text.includes(k)));
  const candidates = matched ? matched.programs : [];
  const ready = candidates.filter((p) => apps.includes(p) || existsSync('/System/Applications/' + p + '.app') || existsSync('/Applications/' + p + '.app'));
  return {
    goal,
    installedApps: apps,
    candidates,
    ready: ready[0] || null,
    alternatives: ready.slice(1),
    rejected: false,
    note: ready.length ? 'Use ' + ready[0] : (candidates.length ? 'None of the suggested apps are installed; pick from installedApps.' : 'No specific app matched; pick from installedApps or a CLI on PATH.'),
  };
}

export function superbotReportBug(options = {}) {
  const dir = stateDir('bugs');
  const file = join(dir, 'bug-' + Date.now() + '.json');
  const report = { reportedAt: new Date().toISOString(), title: options.title || 'Bug report', details: options.details || '', savedOnly: true };
  writeFileSync(file, JSON.stringify(report, null, 2));
  return { ...report, path: file, sent: false, note: 'Saved locally. Filing into Superbot requires the live app session.' };
}

export function showInTerminal(command) {
  if (!command) throw new Error('a command is required');
  if (IS_WIN) {
    try {
      spawn('cmd.exe', ['/c', 'start', '""', 'cmd.exe', '/k', String(command)], { detached: true, windowsHide: false, stdio: 'ignore' }).unref();
      return { command, typed: true, note: 'Opened a new Command Prompt window with the command as its starting command.' };
    } catch (e) {
      return { command, typed: false, note: 'Could not open a terminal window: ' + (e.message || e) };
    }
  }
  if (process.platform !== 'darwin') {
    // Linux and other Unix: the first terminal window program found opens running the command, and stays open after it.
    for (const [name, args] of [['x-terminal-emulator', ['-e']], ['gnome-terminal', ['--']], ['konsole', ['-e']], ['xfce4-terminal', ['-x']], ['xterm', ['-e']]]) {
      const bin = onPath(name);
      if (!bin) continue;
      const p = spawn(bin, [...args, 'sh', '-c', String(command) + '; exec sh'], { detached: true, stdio: 'ignore' });
      p.on('error', () => {});
      p.unref();
      return { command, typed: true, note: 'Opened ' + name + ' running the command.' };
    }
    return { command, typed: false, note: 'No terminal window program found on this system.' };
  }
  const escaped = String(command).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const script = 'tell application "Terminal"\n activate\n do script ""\n delay 0.3\n tell application "System Events" to keystroke "' + escaped + '"\nend tell';
  const r = osa(['-e', script], 15000);
  return { command, typed: r.ok, note: r.ok ? 'Opened Terminal and typed the command without running it.' : 'Could not drive Terminal: ' + (r.err || 'osascript failed') };
}
