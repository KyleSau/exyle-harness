// Desktop-side tools: background shell tasks, diagnostics, code search and
// symbol tools, Spotlight-backed search, and the desktop_call dispatcher.
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync, appendFileSync, rmSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { stateDir, readJson, writeJson } from './state.mjs';

const IS_WIN = process.platform === 'win32';

// --- background shell tasks (desktop_bash_list / output / write / kill) ----
function tasksFile() {
  return join(stateDir('tasks'), 'tasks.json');
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function shellFor(command) {
  if (IS_WIN) return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', command] };
  return { file: process.env.SHELL || '/bin/sh', args: ['-lc', command] };
}

export function bashStart(command, options = {}) {
  const { cwd = process.cwd(), name = null, timeoutMs = 0 } = options;
  const dir = stateDir('tasks');
  const id = 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const logPath = join(dir, id + '.log');
  const pipePath = join(dir, id + '.in');
  const inputPath = join(dir, id + '.stdin');
  try {
    if (!IS_WIN) execFileSync('mkfifo', [pipePath]);
  } catch { /* optional */ }
  let stdin = 'ignore';
  if (!IS_WIN && existsSync(pipePath)) {
    try { stdin = openSync(pipePath, 'r+'); } catch { stdin = 'ignore'; }
  } else if (IS_WIN) {
    // On Windows a file can be appended to and redirected as stdin. The task starts with an empty buffer and
    // bashWrite appends to it; a process that already read to EOF will not see later writes, which is fine for
    // the start-a-command-and-poll use this serves.
    writeFileSync(inputPath, '');
    try { stdin = openSync(inputPath, 'r'); } catch { stdin = 'ignore'; }
  }
  const { file, args } = shellFor(command);
  const out = openSync(logPath, 'a');
  const child = spawn(file, args, { cwd, detached: !IS_WIN, windowsHide: true, windowsVerbatimArguments: IS_WIN, stdio: [stdin, out, out] });
  child.unref();
  const all = readJson(tasksFile(), []);
  const task = { id, name: name || command.slice(0, 60), command, cwd, pid: child.pid, logPath, ...(IS_WIN ? { inputPath } : { pipePath }), startedAt: new Date().toISOString(), ...(timeoutMs ? { timeoutMs } : {}) };
  all.push(task);
  writeJson(tasksFile(), all);
  if (timeoutMs > 0) {
    const timer = spawn(process.execPath, ['-e', 'setTimeout(() => { try { process.kill(' + child.pid + ', "SIGTERM"); } catch {} }, ' + timeoutMs + ')'], { detached: true, stdio: 'ignore', windowsHide: true });
    timer.unref();
  }
  return { ...task, status: 'running' };
}

export function bashList() {
  const all = readJson(tasksFile(), []);
  return all.map((t) => ({ ...t, status: pidAlive(t.pid) ? 'running' : 'exited' }));
}

export function bashOutput(id, options = {}) {
  const { follow = false, lines = 200 } = options;
  const all = readJson(tasksFile(), []);
  const task = all.find((t) => t.id === id || t.name === id);
  if (!task) throw new Error('no background task "' + id + '" (see desktop_bash_list)');
  let text = existsSync(task.logPath) ? readFileSync(task.logPath, 'utf8') : '';
  const status = pidAlive(task.pid) ? 'running' : 'exited';
  if (lines) text = text.split('\n').slice(-lines).join('\n');
  return { id: task.id, pid: task.pid, status, command: task.command, output: text };
}

export function bashWrite(id, input) {
  const all = readJson(tasksFile(), []);
  const task = all.find((t) => t.id === id || t.name === id);
  if (!task) throw new Error('no background task "' + id + '"');
  if (IS_WIN && task.inputPath) {
    if (!existsSync(task.inputPath)) return { id: task.id, written: false, note: 'task has no stdin file' };
    appendFileSync(task.inputPath, input);
    return { id: task.id, written: true, bytes: Buffer.byteLength(input) };
  }
  if (!task.pipePath || !existsSync(task.pipePath)) return { id: task.id, written: false, note: 'task has no stdin pipe' };
  appendFileSync(task.pipePath, input);
  return { id: task.id, written: true, bytes: Buffer.byteLength(input) };
}

export function bashKill(id, signal = 'SIGTERM') {
  const all = readJson(tasksFile(), []);
  const task = all.find((t) => t.id === id || t.name === id);
  if (!task) throw new Error('no background task "' + id + '"');
  if (IS_WIN) {
    try { spawnSync('taskkill', ['/pid', String(task.pid), '/T', '/F'], { windowsHide: true }); } catch { /* gone */ }
  } else {
    try { process.kill(-task.pid, signal); } catch { try { process.kill(task.pid, signal); } catch { /* gone */ } }
  }
  return { id: task.id, killed: true, signal };
}

export function bashForget(id) {
  const all = readJson(tasksFile(), []);
  const next = all.filter((t) => t.id !== id);
  writeJson(tasksFile(), next);
  return { deleted: all.length - next.length };
}

// --- diagnostics -------------------------------------------------------------
export function desktopDiagnostics(path = process.cwd(), options = {}) {
  const cwd = resolve(path);
  const started = Date.now();
  const checks = [];
  const run = (label, cmd, args) => {
    const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: options.timeoutMs || 60000, maxBuffer: 10 * 1024 * 1024 });
    checks.push({ label, command: [cmd, ...args].join(' '), exitCode: r.status, ok: r.status === 0, output: ((r.stdout || '') + (r.stderr || '')).trim().slice(0, 4000), error: r.error?.message });
  };
  if (existsSync(join(cwd, 'package.json'))) {
    const pkg = readJson(join(cwd, 'package.json'), {});
    if (pkg.scripts?.typecheck) run('typecheck', 'npm', ['run', '--silent', 'typecheck']);
    if (pkg.scripts?.lint) run('lint', 'npm', ['run', '--silent', 'lint']);
    if (!pkg.scripts?.typecheck && existsSync(join(cwd, 'tsconfig.json'))) run('tsc', 'npx', ['--no-install', 'tsc', '--noEmit']);
    if (!pkg.scripts?.lint && existsSync(join(cwd, 'eslint.config.js'))) run('eslint', 'npx', ['--no-install', 'eslint', '.']);
  }
  if (existsSync(join(cwd, 'pyproject.toml')) || existsSync(join(cwd, 'setup.py'))) {
    run('compileall', IS_WIN ? 'python' : 'python3', ['-m', 'compileall', '-q', '.']);
    const ruff = spawnSync('ruff', ['--version'], { encoding: 'utf8', windowsHide: true });
    if (ruff.status === 0) run('ruff', 'ruff', ['check', '.']);
  }
  if (existsSync(join(cwd, 'go.mod'))) run('go vet', 'go', ['vet', './...']);
  if (existsSync(join(cwd, 'Cargo.toml'))) run('cargo check', 'cargo', ['check']);
  return { cwd, elapsedMs: Date.now() - started, checks, ok: checks.every((c) => c.ok), ran: checks.length };
}

// --- code index / symbol tools ----------------------------------------------
const CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.py', '.go', '.rs', '.rb', '.java', '.kt', '.swift', '.c', '.h', '.cpp', '.hpp', '.cs', '.php', '.sh', '.sql', '.vue', '.svelte', '.json', '.yaml', '.yml', '.md']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.cache', 'vendor', 'target', '.venv', 'venv', '__pycache__', 'coverage']);

function* walkCode(root, limit = 5000) {
  let count = 0;
  const stack = [root];
  while (stack.length && count < limit) {
    const dir = stack.pop();
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) stack.push(full);
      } else if (entry.isFile()) {
        const ext = extname(entry.name).toLowerCase();
        if (!CODE_EXT.has(ext) && ext !== '') continue;
        try { if (statSync(full).size > 512 * 1024) continue; } catch { continue; }
        yield full;
        count++;
        if (count >= limit) return;
      }
    }
  }
}

const relOf = (root, file) => file.slice(root.length + 1).replace(/\\/g, '/');
function readLines(path) {
  try { return readFileSync(path, 'utf8').split('\n'); } catch { return []; }
}

export function desktopSearchCode(query, options = {}) {
  const { cwd = process.cwd(), limit = 30, path = null } = options;
  const root = resolve(path || cwd);
  const terms = String(query).toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) throw new Error('a query is required');
  const results = [];
  for (const file of walkCode(root)) {
    const rel = relOf(root, file);
    const lines = readLines(file);
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i];
      const lower = text.toLowerCase();
      let hits = 0;
      for (const t of terms) if (lower.includes(t)) hits++;
      if (!hits) continue;
      const wordBonus = terms.every((t) => lower.includes(t)) ? 2 : 0;
      const symbolBonus = / (function|class|const|let|var|def|fn|struct|interface|type|export)\b/.test(text) ? 1 : 0;
      results.push({ file, relativePath: rel, line: i + 1, text: text.trim().slice(0, 240), score: hits * 2 + wordBonus + symbolBonus });
    }
  }
  results.sort((a, b) => b.score - a.score || a.relativePath.localeCompare(b.relativePath) || a.line - b.line);
  return { query, root, matches: results.slice(0, limit), total: results.length };
}

export function desktopSearchLiteral(literal, options = {}) {
  const { cwd = process.cwd(), limit = 50, path = null } = options;
  const root = resolve(path || cwd);
  const out = [];
  for (const file of walkCode(root)) {
    const lines = readLines(file);
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes(literal)) out.push({ file, relativePath: relOf(root, file), line: i + 1, text: lines[i].trim().slice(0, 240) });
      if (out.length >= limit) return { literal, root, matches: out, total: out.length, truncated: true };
    }
  }
  return { literal, root, matches: out, total: out.length };
}

const DECL_PATTERNS = [
  /(?:^|\s)(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
  /(?:^|\s)(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
  /(?:^|\s)(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/,
  /(?:^|\s)(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/,
  /(?:^|\s)def\s+([A-Za-z_][\w]*)/,
  /(?:^|\s)class\s+([A-Za-z_][\w]*)\s*[:(]/,
  /(?:^|\s)func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)/,
  /(?:^|\s)fn\s+([A-Za-z_][\w]*)/,
  /(?:^|\s)(?:pub\s+)?(?:struct|trait|enum)\s+([A-Za-z_][\w]*)/,
  /(?:^|\s)(?:public|private|protected|static|final|abstract|\s)*[\w<>\[\],.?]+\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/,
];

export function findSymbol(name, options = {}) {
  const { cwd = process.cwd(), limit = 50 } = options;
  const root = resolve(cwd);
  const defs = [];
  for (const file of walkCode(root)) {
    const lines = readLines(file);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.includes(name)) continue;
      for (const re of DECL_PATTERNS) {
        const m = re.exec(line);
        if (m && m[1] === name) {
          defs.push({ file, relativePath: relOf(root, file), line: i + 1, text: line.trim().slice(0, 240), kind: /function|def |func |fn /.test(line) ? 'function' : /class|struct|interface|trait|enum|type /.test(line) ? 'type' : 'variable' });
          break;
        }
      }
      if (defs.length >= limit) break;
    }
  }
  return { symbol: name, root, definitions: defs };
}

export function findReferences(name, options = {}) {
  const { cwd = process.cwd(), limit = 100, excludeDefinition = false } = options;
  const root = resolve(cwd);
  const re = new RegExp('\\b' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b');
  const refs = [];
  for (const file of walkCode(root)) {
    const lines = readLines(file);
    for (let i = 0; i < lines.length; i++) {
      if (!re.test(lines[i])) continue;
      const isDef = DECL_PATTERNS.some((p) => { const m = p.exec(lines[i]); return m && m[1] === name; });
      if (excludeDefinition && isDef) continue;
      refs.push({ file, relativePath: relOf(root, file), line: i + 1, text: lines[i].trim().slice(0, 240), definition: isDef });
      if (refs.length >= limit) return { symbol: name, root, references: refs, total: refs.length, truncated: true };
    }
  }
  return { symbol: name, root, references: refs, total: refs.length };
}

export function impactOf(name, options = {}) {
  const { cwd = process.cwd(), limit = 100 } = options;
  const root = resolve(cwd);
  const defs = findSymbol(name, { cwd: root, limit }).definitions;
  const refs = findReferences(name, { cwd: root, limit, excludeDefinition: true }).references;
  const byFile = new Map();
  for (const r of refs) {
    if (!byFile.has(r.relativePath)) byFile.set(r.relativePath, []);
    byFile.get(r.relativePath).push(r.line);
  }
  const importers = [];
  for (const file of walkCode(root)) {
    const rel = relOf(root, file);
    const lines = readLines(file).slice(0, 80);
    for (const d of defs) {
      const target = d.relativePath.replace(/\.[^.]+$/, '');
      if (lines.some((l) => /(?:import|require|from)\b/.test(l) && l.includes(target.split('/').pop()))) {
        if (!importers.includes(rel)) importers.push(rel);
        break;
      }
    }
  }
  return { symbol: name, root, definitions: defs, impactedFiles: [...byFile.entries()].map(([file, lines]) => ({ file, lines })), importers, totalReferences: refs.length };
}

export function fileOutline(path) {
  const full = resolve(path);
  const lines = readLines(full);
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if ((m = /^(#{1,6})\s+(.+)/.exec(line))) entries.push({ kind: 'heading', line: i + 1, name: m[2].trim(), depth: m[1].length });
    else if ((m = /^\s*(?:import|from|require)\b/.test(line))) entries.push({ kind: 'import', line: i + 1, name: line.trim().slice(0, 160) });
    else {
      for (const re of DECL_PATTERNS) {
        if ((m = re.exec(line))) {
          const kind = /function|def |func |fn /.test(line) ? 'function' : /class|struct|interface|trait|enum|type /.test(line) ? 'class' : 'variable';
          entries.push({ kind, line: i + 1, name: m[1] });
          break;
        }
      }
    }
  }
  return { path: full, lines: lines.length, entries };
}

// --- Spotlight / Apple stores ------------------------------------------------
function mdfind(query, dir) {
  const args = dir ? ['-onlyin', dir, query] : [query];
  try {
    return execFileSync('mdfind', args, { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }).split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

export function desktopSearch(query, options = {}) {
  const { store = 'files', limit = 20 } = options;
  const q = String(query || '').trim();
  if (!q) throw new Error('a query is required');
  const safe = q.replace(/"/g, '');
  let hits = [];
  if (store === 'files') {
    if (process.platform === 'darwin') {
      hits = mdfind('kMDItemFSName == "*' + safe + '*"cd || kMDItemTextContent == "*' + safe + '*"cd', homedir());
    } else {
      // No Spotlight: walk the home folder for names containing the query (bounded).
      hits = desktopSearchFiles(q, { dir: homedir(), limit: Math.max(Number(limit), 20) });
    }
  } else if (store === 'mail') {
    const dir = join(homedir(), 'Library/Mail');
    hits = process.platform === 'darwin' ? mdfind('kMDItemTextContent == "*' + safe + '*"cd', dir) : [];
  } else if (store === 'messages') {
    const db = join(homedir(), 'Library/Messages/chat.db');
    if (existsSync(db)) {
      const r = spawnSync('sqlite3', ['-json', db, "SELECT m.ROWID as id, datetime(m.date/1000000000 + 978307200, 'unixepoch') as date, m.text, h.id as sender FROM message m JOIN handle h ON h.ROWID = m.handle_id WHERE m.text LIKE '%" + safe.replace(/'/g, "''") + "%' ORDER BY m.date DESC LIMIT " + Number(limit)], { encoding: 'utf8' });
      try { hits = JSON.parse(r.stdout || '[]'); } catch { hits = []; }
    }
  } else if (store === 'contacts' || store === 'calendar' || store === 'notes' || store === 'reminders') {
    if (process.platform === 'darwin') {
      hits = mdfind('kMDItemTextContent == "*' + safe + '*"cd', join(homedir(), 'Library/Group Containers'));
      if (store === 'notes') hits = mdfind('kMDItemTextContent == "*' + safe + '*"cd', join(homedir(), 'Library/Group Containers/group.com.apple.notes'));
    }
  } else {
    throw new Error('unknown store "' + store + '" (files, mail, messages, notes, contacts, calendar, reminders)');
  }
  return { store, query: q, count: hits.length, hits: hits.slice(0, Number(limit)) };
}

function desktopSearchFiles(query, { dir = homedir(), limit = 20 } = {}) {
  const needle = String(query).toLowerCase();
  const skip = new Set(['node_modules', '.git', '.cache', 'AppData', 'Library', 'dist', 'build', '$RECYCLE.BIN', 'System Volume Information']);
  const out = [];
  const stack = [dir];
  let visited = 0;
  while (stack.length && out.length < limit && visited < 20000) {
    const cur = stack.pop();
    let entries;
    try { entries = readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      visited++;
      const full = join(cur, entry.name);
      if (entry.name.toLowerCase().includes(needle)) { out.push(full); if (out.length >= limit) break; }
      if (entry.isDirectory() && !skip.has(entry.name) && !entry.name.startsWith('.')) stack.push(full);
      if (visited >= 20000 || out.length >= limit) break;
    }
  }
  return out;
}

export function desktopSearchTools(query = '', toolsList = []) {
  const q = String(query || '').toLowerCase();
  const local = toolsList.filter((t) => !q || t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q) || t.category.toLowerCase().includes(q));
  return {
    query: q,
    local: local.map((t) => ({ name: t.name, status: t.status, category: t.category, command: t.command || null })),
    mcp: [],
    note: 'Local sbt registry only. MCP servers are only visible to the live Superbot session.',
  };
}
