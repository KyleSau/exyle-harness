// Local file and desktop helpers that mirror Superbot's desktop_* and file tools.
import { execFileSync, execSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

export function desktopRead(path, { offset = 0, limit = 4000 } = {}) {
  const text = readFileSync(path, 'utf8');
  const lines = text.split('\n');
  return { path, lines: lines.length, content: lines.slice(offset, offset + limit).join('\n') };
}

export function desktopWrite(path, content) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(path, content);
  return { path, bytes: Buffer.byteLength(content) };
}

export function desktopEdit(path, oldString, newString, { all = false } = {}) {
  const text = readFileSync(path, 'utf8');
  const parts = text.split(oldString);
  const count = parts.length - 1;
  if (count === 0) throw new Error('old string not found in ' + path);
  if (count > 1 && !all) throw new Error('old string matched ' + count + ' times in ' + path + ' (pass --all)');
  writeFileSync(path, all ? parts.join(newString) : text.replace(oldString, () => newString));
  return { path, replacements: all ? count : 1 };
}

export function desktopBash(command, { cwd = process.cwd(), timeoutMs = 120000 } = {}) {
  return execSync(command, { cwd, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024 });
}

function globToRegex(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        out += '.*';
        i += 1;
        if (pattern[i + 1] === '/') i += 1;
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += '\\' + ch;
    } else {
      out += ch;
    }
  }
  return new RegExp('^' + out + '$');
}

export function desktopGlob(pattern, { cwd = process.cwd(), limit = 200 } = {}) {
  // An absolute pattern (POSIX /x or Windows C:\x) is searched from its root; a relative one from cwd.
  const absMatch = /^([A-Za-z]:[\\/]|[\\/])/.exec(pattern);
  const absolute = Boolean(absMatch);
  let root, relPattern;
  if (absolute) {
    root = resolve(absMatch[1]).replace(/[\\/]+$/, '') || absMatch[1];
    relPattern = pattern.slice(absMatch[1].length).replace(/\\/g, '/');
    if (!root || root === '.' ) root = absMatch[1];
  } else {
    root = resolve(cwd);
    relPattern = pattern.replace(/^\.\//, '');
  }
  relPattern = relPattern.replace(/\\/g, '/').replace(/^\/+/, '');
  const re = globToRegex(relPattern);
  const skip = new Set(['node_modules', '.git', '.next', 'dist', 'build', '.cache']);
  const results = [];
  const walk = (dir, rel) => {
    if (results.length >= limit) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      const relPath = rel ? rel + '/' + entry.name : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (re.test(relPath) || re.test(relPath + '/')) results.push(full);
        walk(full, relPath);
      } else {
        if (re.test(relPath) || re.test(entry.name)) results.push(full);
      }
      if (results.length >= limit) return;
    }
  };
  walk(root, '');
  return results;
}

const GREP_SKIP = new Set(['node_modules', '.git', '.next', 'dist', 'build', '.cache']);

function grepFile(target, re, literal, pattern, out, limit, base) {
  let text;
  try {
    const st = statSync(target);
    if (st.size > 2 * 1024 * 1024 || !st.isFile()) return;
    text = readFileSync(target, 'utf8');
  } catch {
    return;
  }
  if (text.includes('\u0000')) return; // binary
  const lines = text.split('\n');
  for (let i = 0; i < lines.length && out.length < limit; i++) {
    const line = lines[i];
    if (literal ? line.includes(pattern) : re.test(line)) {
      out.push(base ? { file: target, line: i + 1, text: line.replace(/\r$/, '') } : { line: i + 1, text: line.replace(/\r$/, '') });
    }
  }
}

function grepDir(dir, re, literal, pattern, out, limit) {
  if (out.length >= limit) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= limit) break;
    if (entry.isDirectory()) {
      if (!GREP_SKIP.has(entry.name)) grepDir(join(dir, entry.name), re, literal, pattern, out, limit);
    } else if (entry.isFile()) {
      grepFile(join(dir, entry.name), re, literal, pattern, out, limit, true);
    }
  }
}

export function desktopGrep(pattern, { path = process.cwd(), literal = false, limit = 100 } = {}) {
  const target = resolve(path);
  const re = literal ? null : new RegExp(pattern);
  const out = [];
  if (statSync(target).isDirectory()) {
    grepDir(target, re, literal, pattern, out, limit);
    return out;
  }
  grepFile(target, re, literal, pattern, out, limit, false);
  return out;
}

export function fileSearch(name, { dir = homedir(), limit = 100 } = {}) {
  if (process.platform === 'darwin') {
    try {
      const out = execFileSync('mdfind', ['-onlyin', dir, '-name', name], { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
      const found = out.split('\n').filter(Boolean).slice(0, limit);
      // Spotlight knows only folders it has indexed (new and temporary ones often are not): walk the folder then.
      if (found.length) return found;
    } catch {
      // fall through to the plain walk
    }
  }
  return desktopGlob('**/*' + name + '*', { cwd: dir, limit }).slice(0, limit);
}

/** A program on PATH, or '' (Linux and other Unix systems). */
export function onPath(name) {
  for (const d of String(process.env.PATH || '').split(delimiter)) {
    if (d && existsSync(join(d, name))) return join(d, name);
  }
  return '';
}

export function showInFiles(path) {
  if (process.platform === 'darwin') execFileSync('open', ['-R', path]);
  else if (process.platform === 'win32') {
    try { execFileSync('explorer.exe', ['/select,', resolve(path)]); } catch { /* explorer returns non-zero */ }
  } else {
    // Linux: the desktop's own file manager opens the folder the file is in (it cannot select the file itself).
    const opener = onPath('xdg-open');
    if (!opener) return { path, revealed: false, note: 'No file manager opener (xdg-open) on this system.' };
    const p = spawn(opener, [dirname(resolve(path))], { detached: true, stdio: 'ignore' });
    p.on('error', () => {});
    p.unref();
  }
  return { path, revealed: true };
}

function storePath(file) {
  return join(process.env.SUPERBOT_TOOLS_STATE || join(homedir(), '.superbot-tools'), file);
}

export function todoRead() {
  const p = storePath('todos.json');
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : [];
}

export function todoWrite(todos) {
  const list = todos.map((t, i) => (typeof t === 'string' ? { id: i + 1, text: t, done: false } : t));
  const p = storePath('todos.json');
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(list, null, 2));
  return list;
}

export function memoryRead() {
  const p = storePath('memory.json');
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : [];
}

export function memoryWrite(entries) {
  const p = storePath('memory.json');
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(entries, null, 2));
  return entries;
}
