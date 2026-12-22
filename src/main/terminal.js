'use strict';
/**
 * Terminals in the window (renderer/terminal.js), on the agent engine's own pseudo-terminals. OpenCode serves them
 * at /pty (bun-pty inside); this bridge is the only part of the app that talks to those routes, and the window reaches
 * it only through the term:* calls below (the window's general engine calls cannot name /pty: index.js ALLOWED).
 * The routes, as OpenCode 1.19.6 has them:
 *
 *   GET    /pty/shells        the shells on this computer: [{ path, name, acceptable }]
 *   GET    /pty               the running terminals: [{ id, title, command, args, cwd, status, pid }]
 *   POST   /pty               { command, args, cwd, title, env } opens one (80 by 24) and answers with it
 *   PUT    /pty/:id           { size: { rows, cols } } resizes it
 *   DELETE /pty/:id           ends it
 *   GET    /pty/:id/connect   a WebSocket: text frames are what the shell prints (first what it printed before the
 *                            socket opened, then a binary frame 0x00 + {"cursor":n} that marks where that ends);
 *                            whatever is sent on it is typed into the shell
 *
 * The shells are the engine's own child processes, so they end when it stops: when it restarts for another folder,
 * when the person signs out and when the app quits. The window is told, and a tab can start a new shell in its folder.
 *
 * The engine keeps things in its environment for itself (its private folders, its password, the model forwarder's
 * key, AGENT=1). A terminal is the person's own shell, so those are put back to what this app was started with.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const places = require('./places');
const { ISOLATE, NO_FETCH, engineMemory } = require('./engine');

const MAX_TERMINALS = 12;
const FLUSH_MS = 12; // output is sent to the window in batches, at most this long after it came
const FLUSH_BYTES = 256 * 1024; // or as soon as this much is waiting
const MAX_INPUT = 1024 * 1024; // one write from the window (the window sends a long paste in pieces)
const MAX_QUEUED = 64 * 1024; // typed before the socket was open
const CONNECT_MS = 8000;
const PTY_ID = /^pty_[\w-]{1,100}$/;
const SHELL_NAME = /^[\w.+-]{1,40}$/;
const LOCAL_ONLY = 'Terminals are local. Switch to This computer to open one.';
const NOT_HERE = 'A terminal opens in the project folder or the chats folder.';

const LABELS = { powershell: 'PowerShell', pwsh: 'PowerShell 7', cmd: 'Command Prompt', bash: 'Bash', zsh: 'Zsh', fish: 'Fish', sh: 'sh', nu: 'Nushell' };
const labelOf = (name) => LABELS[name] || name;
/** PowerShell without its banner; the engine itself adds -l for shells that take it (bash, zsh). */
const argsFor = (name) => (name === 'powershell' || name === 'pwsh' ? ['-NoLogo'] : []);

/** Names the engine's environment holds for the engine alone: engine.js sets most, the engine adds AGENT, OPENCODE... */
const ENGINE_OWN = [
  'EXYLE_KEY', 'AGENT', 'OPENCODE', 'OPENCODE_PID', 'OPENCODE_CONFIG', 'OPENCODE_SERVER_PASSWORD', 'OPENCODE_SERVER_USERNAME',
  'OPENCODE_PRINT_LOGS', 'OPENCODE_LOG_LEVEL', ...Object.keys(ISOLATE), ...Object.keys(NO_FETCH),
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
];

/**
 * What a terminal's environment gets on top of the engine's: each of those names back to this app's own value, or
 * blank (the engine can only add values; blank counts as unset for all of them). The model key is always blank.
 * The person's other OPENCODE_* settings come back too: the engine was started without any (engine.js engineEnv).
 */
function shellEnv(own = process.env) {
  const env = {};
  // Restore JavaScriptCore's default (zero means automatic) in the user's
  // terminal. PTY environments merge with the engine's and cannot unset keys.
  if (engineMemory(own).BUN_JSC_forceRAMSize) env.BUN_JSC_forceRAMSize = '0';
  const engines = new Set(ENGINE_OWN.map((n) => n.toUpperCase()));
  for (const [name, value] of Object.entries(own)) {
    if (/^OPENCODE_/i.test(name) && !engines.has(name.toUpperCase()) && value != null) env[name] = String(value);
  }
  for (const name of ENGINE_OWN) env[name] = name === 'EXYLE_KEY' || own[name] == null ? '' : String(own[name]);
  return env;
}

/**
 * The shell a new terminal runs: the one asked for by name, else PowerShell on Windows (PowerShell 7 where it is
 * installed) and the person's own shell ($SHELL) elsewhere. `shells` is the engine's GET /pty/shells.
 */
function pickShell(shells, { platform = process.platform, env = process.env, want } = {}) {
  const list = (Array.isArray(shells) ? shells : []).filter((s) => s && typeof s.path === 'string' && s.path && typeof s.name === 'string' && SHELL_NAME.test(s.name));
  if (want) return list.find((s) => s.name === want) || null;
  const usable = list.filter((s) => s.acceptable !== false);
  const named = (...names) => names.map((n) => usable.find((s) => s.name === n)).find(Boolean) || null;
  if (platform === 'win32') return named('pwsh', 'powershell') || usable[0] || list[0] || { name: 'powershell', path: 'powershell.exe' };
  const mine = env.SHELL ? usable.find((s) => s.path === env.SHELL) || usable.find((s) => s.name === path.basename(env.SHELL)) : null;
  return mine || named('zsh', 'bash') || usable[0] || list[0] || { name: env.SHELL ? path.basename(env.SHELL) : 'sh', path: env.SHELL || '/bin/sh' };
}

/** The Windows build number ("10.0.26300" -> 26300), which the window's terminal uses to read ConPTY output right. */
function windowsBuild(release = os.release()) {
  const n = Number(String(release).split('.')[2]);
  return Number.isInteger(n) ? n : 0;
}

const fileThere = (p) => {
  try {
    fs.lstatSync(p); // lstat: Windows Terminal's wt.exe is an app alias, which stat cannot follow
    return true;
  } catch {
    return false;
  }
};
const isDir = (p) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/**
 * How "Open in system terminal" opens the system's own terminal app in `dir`: Windows Terminal where it is
 * installed, else PowerShell in a window of its own; Terminal on macOS; the system's chosen terminal on Linux. The
 * folder goes in as the starting folder (on macOS as an argument), never inside a command line.
 * Every program is named by its full path: cmd and its `start` look in the current folder first, which is the project
 * here, so a wt.exe or powershell.exe put there (by a model or a downloaded repo) would run instead.
 * Returns { app, command, args, cwd, argv0?, verbatim? }, or null when there is none. With verbatim, args[0] is the
 * whole command line, quoted here (spawn's windowsVerbatimArguments).
 */
function systemTerminal(dir, { platform = process.platform, env = process.env, exists = fileThere } = {}) {
  if (platform === 'win32') {
    const win = path.win32;
    const full = (...names) => names.find((p) => typeof p === 'string' && win.isAbsolute(p)) || '';
    const root = full(env.SystemRoot, env.SYSTEMROOT, env.windir) || 'C:\\Windows';
    const comspec = full(env.ComSpec, env.COMSPEC) || win.join(root, 'System32', 'cmd.exe');
    const local = full(env.LOCALAPPDATA);
    const wt = local ? win.join(local, 'Microsoft', 'WindowsApps', 'wt.exe') : '';
    // `start` gives the program a window of its own; "" is the window title it wants first. The program is in quotes,
    // so no character in its path (an & in a user name, say) can end the command.
    const line = (program, args) => `/d /c start "" "${program}" ${args}`;
    const plan = (app, program, args) => ({ app, command: comspec, args: [line(program, args)], cwd: dir, argv0: 'cmd', verbatim: true });
    if (wt && exists(wt)) return plan('Windows Terminal', wt, '-d .');
    return plan('PowerShell', win.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), '-NoExit -NoLogo');
  }
  if (platform === 'darwin') return { app: 'Terminal', command: '/usr/bin/open', args: ['-a', 'Terminal', dir], cwd: dir };
  // Only the search path's full folders count: a '.' or other relative entry would be the project folder.
  const dirs = String(env.PATH || '').split(':').filter((d) => path.posix.isAbsolute(d));
  for (const name of ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xfce4-terminal', 'xterm']) {
    const found = dirs.map((d) => path.posix.join(d, name)).find((p) => exists(p));
    if (found) return { app: name, command: found, args: [], cwd: dir };
  }
  return null;
}

/** { cols, rows } when both are whole numbers a terminal can have, null when neither is given; throws otherwise. */
function sizeOf(cols, rows) {
  if (cols === undefined && rows === undefined) return null;
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || cols > 1000 || rows < 1 || rows > 500) throw new Error('Not a terminal size.');
  return { cols, rows };
}

class TerminalBridge {
  /**
   * engine: the Engine (engine.js); folder(): where a new terminal opens (the open project, else the chats folder);
   * onOther(): true while the window drives another computer; test: a self-test, which never opens a system window.
   * The rest is for tests: platform, env (this app's own), WebSocket, spawn, exists, flushMs, release.
   */
  constructor({ engine, folder, onOther = () => false, test = false, platform = process.platform, env = process.env, WebSocket: WS = globalThis.WebSocket, spawn: spawnFn = spawn, exists = fileThere, flushMs = FLUSH_MS, release = os.release() }) {
    this.engine = engine;
    this.folder = folder;
    this.onOther = onOther;
    this.test = Boolean(test);
    this.platform = platform;
    this.env = env;
    this.WS = WS;
    this.spawnFn = spawnFn;
    this.exists = exists;
    this.flushMs = flushMs;
    this.build = platform === 'win32' ? windowsBuild(release) : 0;
    this.terms = new Map(); // pty id -> { id, cwd, shell, ws, state: opening | live | ended, ... }
    this.folders = []; // the folders terminals opened in this run: a tab may start a new shell in its own folder
    this.shellList = null; // GET /pty/shells, read once per engine start
    this.pending = new Map(); // pty id -> output not yet sent to the window
    this.pendingBytes = 0;
    this.timer = null;
    this.owner = null; // the window's web contents
    this.generation = 0; // one more each time the engine stops: its terminals are gone
    engine.on('status', (s) => this.engineStatus(s && s.status));
    engine.on('event', (ev) => this.engineEvent(ev));
  }

  /** The engine stopped (a restart, signing out, quitting) or failed: its shells went with it. */
  engineStatus(status) {
    if (status === 'ready') return;
    this.shellList = null;
    this.generation += 1;
    for (const t of [...this.terms.values()]) this.end(t, 'engine');
  }

  /** The engine says a shell ended, and with what code (the socket closes without saying). */
  engineEvent(ev) {
    if (!ev || ev.type !== 'pty.exited') return;
    const p = ev.properties || {};
    const t = typeof p.id === 'string' ? this.terms.get(p.id) : null;
    if (t && Number.isInteger(p.exitCode)) t.exitCode = p.exitCode;
  }

  bind(sender) {
    if (!sender || this.owner === sender) return;
    this.owner = sender;
    if (typeof sender.once === 'function') {
      sender.once('destroyed', () => {
        if (this.owner !== sender) return;
        this.owner = null;
        this.closeAll();
      });
    }
  }

  send(channel, payload) {
    const o = this.owner;
    if (o && !(typeof o.isDestroyed === 'function' && o.isDestroyed())) o.send(channel, payload);
  }

  async loadShells() {
    if (this.shellList) return this.shellList;
    const g = this.generation;
    const got = await this.engine.request('GET', '/pty/shells');
    const list = Array.isArray(got) ? got : [];
    if (g === this.generation) this.shellList = list;
    return list;
  }

  /** For the window: this system, and the shells it can open ({ name, label }). */
  async shells() {
    const out = { platform: this.platform, build: this.build, shells: [] };
    if (this.onOther() || this.engine.status !== 'ready') return out;
    const seen = new Set();
    for (const s of await this.loadShells().catch(() => [])) {
      if (!s || typeof s.name !== 'string' || !SHELL_NAME.test(s.name) || typeof s.path !== 'string' || seen.has(s.name)) continue;
      seen.add(s.name);
      out.shells.push({ name: s.name, label: labelOf(s.name) });
    }
    return out;
  }

  /** The folder a terminal opens in: the current one, or one a terminal opened in before (a tab starting again). */
  where(cwd) {
    if (cwd === undefined || cwd === null || cwd === '') {
      const dir = this.folder();
      if (!dir || !isDir(dir)) throw new Error('That folder is not there any more.');
      return dir;
    }
    if (typeof cwd !== 'string' || cwd.length > 4096 || !path.isAbsolute(cwd)) throw new Error(NOT_HERE);
    const known = [this.folder(), ...this.folders].find((f) => f && places.sameDir(f, cwd));
    if (!known) throw new Error(NOT_HERE);
    if (!isDir(known)) throw new Error('That folder is not there any more.');
    return known;
  }

  remember(dir) {
    if (!this.folders.some((f) => places.sameDir(f, dir))) this.folders.push(dir);
    if (this.folders.length > 50) this.folders.shift();
  }

  /**
   * A new terminal for the window `sender`. opts: { shell (a name from shells()), cwd (see where()), cols, rows }.
   * Answers { id, shell, label, cwd, folder } once the shell is open and connected.
   */
  async create(sender, opts) {
    if (this.onOther()) throw new Error(LOCAL_ONLY);
    const o = opts && typeof opts === 'object' ? opts : {};
    const size = sizeOf(o.cols, o.rows);
    if (o.shell !== undefined && (typeof o.shell !== 'string' || !SHELL_NAME.test(o.shell))) throw new Error('That shell is not on this computer.');
    const cwd = this.where(o.cwd);
    if (this.engine.status !== 'ready') throw new Error('Terminals start once the agent engine is running.');
    if (this.terms.size >= MAX_TERMINALS) throw new Error(`At most ${MAX_TERMINALS} terminals can be open at once.`);
    const g = this.generation;
    const sh = pickShell(await this.loadShells().catch(() => []), { platform: this.platform, env: this.env, want: o.shell });
    if (!sh) throw new Error('That shell is not on this computer.');
    this.bind(sender);
    const folder = path.basename(cwd) || cwd;
    const info = await this.engine.request('POST', '/pty', { command: sh.path, args: argsFor(sh.name), cwd, title: `${labelOf(sh.name)} in ${folder}`, env: shellEnv(this.env) });
    if (!info || typeof info.id !== 'string' || !PTY_ID.test(info.id)) throw new Error('The agent engine did not open a terminal.');
    if (g !== this.generation) throw new Error('The agent engine restarted. Try again.');
    const t = { id: info.id, cwd, shell: sh.name, ws: null, queue: [], queued: 0, cursor: 0, state: 'opening', size: null, want: null, resizing: false, exitCode: null, announced: false, generation: g, reconnectedAt: 0 };
    this.terms.set(t.id, t);
    this.remember(cwd);
    try {
      if (size) {
        await this.engine.request('PUT', `/pty/${t.id}`, { size });
        t.size = size;
      }
      await this.connect(t);
    } catch (e) {
      this.end(t, 'failed');
      if (this.engine.status === 'ready') this.engine.request('DELETE', `/pty/${t.id}`).catch(() => null);
      throw new Error(`The terminal did not start: ${e.message}`);
    }
    t.announced = true;
    return { id: t.id, shell: sh.name, label: labelOf(sh.name), cwd, folder };
  }

  /** Opens (or opens again) the socket of terminal t; resolves once it is open. */
  connect(t) {
    return new Promise((resolve, reject) => {
      const q = new URLSearchParams({ directory: this.engine.workspace || '' });
      if (t.cursor) q.set('cursor', String(t.cursor)); // again: only what came after what the window has
      let ws;
      try {
        ws = new this.WS(`${String(this.engine.baseURL).replace(/^http/, 'ws')}/pty/${t.id}/connect?${q}`, { headers: { authorization: this.engine.authHeader() } });
      } catch (e) {
        reject(e);
        return;
      }
      ws.binaryType = 'arraybuffer';
      t.ws = ws;
      let open = false;
      const timer = setTimeout(() => {
        if (open) return;
        try {
          ws.close();
        } catch {}
        reject(new Error('it did not connect'));
      }, CONNECT_MS);
      ws.onopen = () => {
        open = true;
        clearTimeout(timer);
        if (t.state === 'ended' || t.ws !== ws) {
          try {
            ws.close();
          } catch {}
          reject(new Error('it ended'));
          return;
        }
        t.state = 'live';
        for (const d of t.queue.splice(0)) ws.send(d);
        t.queued = 0;
        resolve();
      };
      ws.onmessage = (m) => {
        if (t.ws === ws) this.received(t, m.data);
      };
      ws.onerror = () => {};
      ws.onclose = () => {
        clearTimeout(timer);
        if (!open) reject(new Error('it did not connect'));
        else this.socketClosed(t, ws);
      };
    });
  }

  received(t, data) {
    if (t.state === 'ended') return;
    if (typeof data === 'string') {
      t.cursor += data.length;
      this.push(t.id, data);
      return;
    }
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
    if (!bytes || !bytes.length) return;
    if (bytes[0] === 0) {
      // Where the output it replayed ends; a socket opened again starts after it.
      try {
        const meta = JSON.parse(Buffer.from(bytes.subarray(1)).toString('utf8'));
        if (Number.isSafeInteger(meta.cursor) && meta.cursor >= 0) t.cursor = meta.cursor;
      } catch {}
      return;
    }
    const text = Buffer.from(bytes).toString('utf8');
    t.cursor += text.length;
    this.push(t.id, text);
  }

  push(id, data) {
    this.pending.set(id, (this.pending.get(id) || '') + data);
    this.pendingBytes += data.length;
    if (this.pendingBytes >= FLUSH_BYTES) this.flush();
    else if (!this.timer) this.timer = setTimeout(() => this.flush(), this.flushMs);
  }

  /** Everything waiting, in one message to the window: [{ id, data }]. */
  flush() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.pending.size) return;
    const batch = [...this.pending].map(([id, data]) => ({ id, data }));
    this.pending.clear();
    this.pendingBytes = 0;
    this.send('term:data', batch);
  }

  /** The socket closed and nobody here closed it: the shell ended, or (rarely) only the socket did. */
  async socketClosed(t, ws) {
    if (t.ws !== ws || t.state === 'ended') return;
    if (this.engine.status !== 'ready' || t.generation !== this.generation) return this.end(t, 'engine');
    let running = false;
    try {
      const p = await this.engine.request('GET', `/pty/${t.id}`);
      running = Boolean(p && p.status === 'running');
    } catch {}
    if (t.ws !== ws || t.state === 'ended') return undefined;
    if (running && Date.now() - t.reconnectedAt > 5000) {
      t.reconnectedAt = Date.now();
      t.state = 'opening';
      try {
        await this.connect(t);
        return undefined;
      } catch {}
    }
    return this.end(t, 'exit');
  }

  /** Terminal t is over. reason: exit | engine | closed | failed; the window hears of exit and engine. */
  end(t, reason) {
    if (t.state === 'ended') return;
    t.state = 'ended';
    if (this.terms.get(t.id) === t) this.terms.delete(t.id);
    const ws = t.ws;
    t.ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {}
    }
    if (this.pending.has(t.id)) this.flush(); // what it printed last arrives before the news that it ended
    if (t.announced && (reason === 'exit' || reason === 'engine')) this.send('term:exit', { id: t.id, reason, code: reason === 'exit' ? t.exitCode : null });
  }

  live(id) {
    const t = typeof id === 'string' && PTY_ID.test(id) ? this.terms.get(id) : null;
    return t && t.state !== 'ended' ? t : null;
  }

  /** Typed (or pasted) into terminal id. */
  write(id, data) {
    const t = this.live(id);
    if (!t || typeof data !== 'string' || !data || data.length > MAX_INPUT) return false;
    if (t.state === 'live' && t.ws && t.ws.readyState === 1) {
      t.ws.send(data);
      return true;
    }
    if (t.queued + data.length > MAX_QUEUED) return false;
    t.queue.push(data);
    t.queued += data.length;
    return true;
  }

  /** The window's terminal changed size; only the newest size is sent when they come quickly. */
  resize(id, cols, rows) {
    const t = this.live(id);
    let size = null;
    try {
      size = sizeOf(cols, rows);
    } catch {}
    if (!t || !size) return false;
    t.want = size;
    if (!t.resizing) this.applySize(t);
    return true;
  }

  async applySize(t) {
    t.resizing = true;
    while (t.want && t.state !== 'ended') {
      const s = t.want;
      t.want = null;
      if (t.size && t.size.cols === s.cols && t.size.rows === s.rows) continue;
      try {
        await this.engine.request('PUT', `/pty/${t.id}`, { size: s });
        t.size = s;
      } catch {}
    }
    t.resizing = false;
  }

  /** The window closed terminal id: the shell is ended. */
  async close(id) {
    const t = typeof id === 'string' && PTY_ID.test(id) ? this.terms.get(id) : null;
    if (!t) return false;
    this.end(t, 'closed');
    if (this.engine.status === 'ready') await this.engine.request('DELETE', `/pty/${t.id}`).catch(() => null);
    return true;
  }

  /** Every terminal ends (quitting, or the window went away). */
  closeAll() {
    const all = [...this.terms.values()];
    for (const t of all) {
      this.end(t, 'closed');
      if (this.engine.status === 'ready') this.engine.request('DELETE', `/pty/${t.id}`).catch(() => null);
    }
    return all.length;
  }

  /** The engine's running terminals (GET /pty), and which of them are the window's. */
  async list() {
    if (this.engine.status !== 'ready') return [];
    const all = await this.engine.request('GET', '/pty').catch(() => []);
    return (Array.isArray(all) ? all : [])
      .filter((p) => p && typeof p.id === 'string')
      .map((p) => ({ id: p.id, title: String(p.title || ''), cwd: String(p.cwd || ''), status: String(p.status || ''), mine: this.terms.has(p.id) }));
  }

  /** Ctrl+Shift+V or a right-click in a terminal: the window pastes what is on the clipboard, as Ctrl+V would. */
  paste(sender) {
    if (!sender || sender !== this.owner || (typeof sender.isDestroyed === 'function' && sender.isDestroyed()) || typeof sender.paste !== 'function') return false;
    sender.paste();
    return true;
  }

  /** "Open in system terminal": the system's terminal app in that folder, only ever on the person's click. */
  openSystem(cwd) {
    if (this.onOther()) throw new Error(LOCAL_ONLY);
    const dir = this.where(cwd);
    const plan = systemTerminal(dir, { platform: this.platform, env: this.env, exists: this.exists });
    if (!plan) throw new Error('No terminal app was found on this computer.');
    // A self-test never opens anything on the desktop: it gets what would have been started.
    if (this.test) return { app: plan.app, test: true, plan };
    const how = { cwd: plan.cwd, detached: true, stdio: 'ignore', ...(plan.verbatim ? { windowsVerbatimArguments: true } : {}), ...(plan.argv0 ? { argv0: plan.argv0 } : {}) };
    const child = this.spawnFn(plan.command, plan.args, how);
    if (child && typeof child.on === 'function') child.on('error', () => {});
    if (child && typeof child.unref === 'function') child.unref();
    return { app: plan.app };
  }
}

/**
 * Whether an IPC call came from this app's own page: the top frame of a window showing one of the app's files
 * (index.js loads renderer/index.html and lets it go nowhere else). A frame inside it, or a page from anywhere else,
 * can neither open a shell nor type into one.
 */
function fromApp(e) {
  const f = e && e.sender ? e.senderFrame : null;
  return Boolean(f && !f.parent && /^file:/i.test(String(f.url || '')));
}

/**
 * Installs the term:* IPC calls (preload.js window.exyle.term). Takes what TerminalBridge takes, plus app and ipcMain.
 */
function registerTerminal({ app, ipcMain, ...opts }) {
  const bridge = new TerminalBridge(opts);
  const allowed = (fn) => (e, ...args) => {
    if (!fromApp(e)) throw new Error('Terminals open only from the app itself.');
    return fn(e, ...args);
  };
  const owner = (e) => fromApp(e) && e.sender === bridge.owner; // the window the terminals belong to
  ipcMain.handle('term:shells', allowed(() => bridge.shells()));
  ipcMain.handle('term:create', allowed((e, o) => bridge.create(e.sender, o)));
  ipcMain.on('term:write', (e, id, data) => owner(e) && bridge.write(id, data));
  ipcMain.on('term:resize', (e, id, cols, rows) => owner(e) && bridge.resize(id, cols, rows));
  ipcMain.handle('term:close', allowed((e, id) => owner(e) && bridge.close(id)));
  ipcMain.handle('term:list', allowed(() => bridge.list()));
  ipcMain.handle('term:paste', allowed((e) => bridge.paste(e.sender)));
  ipcMain.handle('term:open-system', allowed((_e, cwd) => bridge.openSystem(cwd)));
  if (app) app.on('before-quit', () => bridge.closeAll());
  return bridge;
}

module.exports = { registerTerminal, TerminalBridge, fromApp, pickShell, shellEnv, systemTerminal, argsFor, labelOf, windowsBuild, MAX_TERMINALS, FLUSH_BYTES, MAX_INPUT };
