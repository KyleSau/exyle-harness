'use strict';
/**
 * Runs the OpenCode agent engine as a private child process and talks to it over HTTP.
 *
 * Isolation: the engine gets its own config, data, state and cache folders (under the app's data folder), and a random
 * port plus a random password, so other programs on the PC can't drive it. It listens on 127.0.0.1 only. The real
 * model key stays in this process; the engine receives a disposable key for a loopback model forwarder so its bash tool
 * cannot read the real credential from its environment.
 *
 * What the engine would otherwise pick up by itself is switched off (ISOLATE below): the settings file of the folder
 * it works in, which could allow every command, start programs as tool servers and add instructions; and the person's
 * own skills and notes for other agents in their home folder, whose names and descriptions it would send to the model
 * with every task. The switches do not stop plugin files in a folder, so a folder that has any is not opened until the
 * person has said yes (folder-check.js). Settings for another copy of the engine that sit in this app's environment
 * are not passed on (engineEnv below).
 *
 * What the engine would otherwise fetch by itself is switched off too (NO_FETCH and withoutPackageFetch below): a
 * list of models from its makers' server, a newer copy of itself, helper programs for programming languages, and a
 * package for people who write their own plugins. The app names its one model itself and uses none of the rest.
 * The one program it does need, for searching files, comes with an installed app (searchDir below); left alone the
 * engine downloads it on any computer that has none.
 */
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { engineConfig, INSTRUCTIONS } = require('./engine-config');
const { folderSettings, untrusted, folderNotes } = require('./folder-check');
const { ModelProxy, ModelGate } = require('./model-proxy');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ISOLATE = {
  OPENCODE_DISABLE_PROJECT_CONFIG: '1', // a folder's opencode.json: permissions, tool servers, instructions
  OPENCODE_DISABLE_CLAUDE_CODE: '1', // ~/.claude: its notes and skills
  OPENCODE_DISABLE_EXTERNAL_SKILLS: '1', // skills kept for other agents, in the home folder or the working folder
};

/**
 * Left alone, the engine asks its makers' server (models.opencode.ai) for a list of models when it starts and every
 * hour after, looks for a newer copy of itself, and can download helper programs for programming languages. The
 * app's one model is named in the settings the app writes, and the engine it ships is the one it was tested with.
 */
const NO_FETCH = {
  OPENCODE_DISABLE_MODELS_FETCH: '1',
  OPENCODE_DISABLE_AUTOUPDATE: '1',
  OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
};

// OpenCode 1.19.6 embeds Bun. Give JavaScriptCore a smaller RAM estimate for
// garbage collection instead of sizing its heap for the whole PC. This is a
// scheduling hint, not a memory limit. Keep a caller's explicit tuning intact.
function engineMemory(env = process.env, platform = process.platform) {
  if (platform !== 'win32' || Object.keys(env).some(k => /^BUN_JSC_forceRAMSize$/i.test(k))) return {};
  return { BUN_JSC_forceRAMSize: String(512 * 1024 ** 2) };
}

/**
 * Keep the engine from fetching packages. Left alone, every start makes sure a package for people who write their
 * own engine plugins (@opencode-ai/plugin: about 60 MB with what it needs) is installed in the engine's settings
 * folder, and downloads it from the npm registry when it is not; the first task in a folder that has a plugin waits
 * for that download to end. Nothing in the app uses the package. The engine takes it as installed when there is a
 * node_modules folder and a lock file that names it, so the app puts those two there, empty.
 * `configDir` is the folder the engine is given as its settings home (XDG_CONFIG_HOME).
 */
function withoutPackageFetch(configDir) {
  const dir = path.join(configDir, 'opencode');
  const lock = path.join(dir, 'package-lock.json');
  if (fs.existsSync(lock)) return; // already settled, by this app or by an engine that ran here before
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  const dependencies = { '@opencode-ai/plugin': '*' };
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies }, null, 2));
  fs.writeFileSync(lock, JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies } } }, null, 2));
}

/**
 * The folder of the search program an installed app carries (ripgrep, put beside the engine by
 * tools/prepare-search.js), or null when there is none, as in a source folder. The engine looks for `rg` on its
 * search path and, finding none, downloads one from GitHub when the first task starts: on a computer without a
 * ripgrep of its own, that is every customer's first task. With this folder first on the path nothing is fetched,
 * and every customer runs the version the installer was checked with.
 */
function searchDir({ resources = process.resourcesPath, platform = process.platform } = {}) {
  if (!resources) return null;
  const dir = path.join(resources, 'engine', 'bin');
  return fs.existsSync(path.join(dir, platform === 'win32' ? 'rg.exe' : 'rg')) ? dir : null;
}

/**
 * `env` with `dir` first on its search path. Windows may hold the variable under more than one spelling (Path,
 * PATH) and takes the first in sorting order; that one is kept, and the others are dropped.
 */
function withSearchFirst(env, dir, platform = process.platform) {
  if (!dir) return env;
  const win = platform === 'win32';
  const names = Object.keys(env)
    .filter((k) => (win ? k.toUpperCase() === 'PATH' : k === 'PATH'))
    .sort();
  const out = { ...env };
  for (const name of names) delete out[name];
  const current = names.length ? env[names[0]] : '';
  out[names[0] || 'PATH'] = current ? `${dir}${win ? ';' : ':'}${current}` : dir;
  return out;
}

/**
 * The environment the engine runs in: this app's, without anything set for another copy of the engine, then the app's
 * own values. Someone who also uses OpenCode may have OPENCODE_PERMISSION, OPENCODE_CONFIG_DIR and the like set; left
 * in, those would decide what this engine may do without asking. Names are matched without case, as Windows does.
 */
function engineEnv(own, base = process.env) {
  const env = {};
  for (const [name, value] of Object.entries(base)) {
    if (!/^OPENCODE_/i.test(name) && name !== 'ELECTRON_RUN_AS_NODE') env[name] = value;
  }
  return { ...env, ...own };
}

// A start may take this long before it is called failed, and one check of the engine waits at most this long for its
// answer. Without the second limit an engine that listens and does not answer holds a single check for minutes: on
// Linux the engine takes a request sent while it is still starting and never answers it, and answers the next at once.
// So the first check waits one second, the next two, and so on up to the limit, which leaves a slow computer room.
const START_LIMIT_MS = 60000;
const CHECK_LIMIT_MS = 5000;

/**
 * The engine program. An installed app carries exactly one, beside the app (resources/engine, put there by
 * tools/prepare-engine.js before the installer is built). From a source folder it is the one npm installed; its
 * installer names that file opencode.exe on every system.
 */
function engineBinary({ resources = process.resourcesPath, platform = process.platform } = {}) {
  if (resources) {
    const packed = path.join(resources, 'engine', platform === 'win32' ? 'opencode.exe' : 'opencode');
    if (fs.existsSync(packed)) return packed;
  }
  const bin = path.join(path.dirname(require.resolve('opencode-ai/package.json')), 'bin');
  const name = ['opencode.exe', 'opencode'].find((n) => fs.existsSync(path.join(bin, n))) || 'opencode.exe';
  // A program cannot be started from inside the app's archive; unpacked files sit next to it.
  return path.join(bin, name).replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/**
 * Is the engine started under this process id still running? Away from Windows that means it or anything it
 * started: the engine is started as the head of its own group of processes, and the question is put to the group.
 */
function running(pid) {
  if (!Number.isInteger(pid) || pid <= 4) return false;
  const there = (target) => {
    try {
      process.kill(target, 0);
      return true;
    } catch (e) {
      return e.code === 'EPERM';
    }
  };
  return process.platform === 'win32' ? there(pid) : there(-pid) || there(pid);
}

/**
 * Stop the engine and everything it started, and come back only once they are gone. Away from Windows they are asked
 * to stop first and, if any of them is still there after `graceMs`, ended outright: an engine that is in the middle
 * of something (a download, say) can take a request to stop and not act on it for a long time.
 */
async function killTree(pid, { graceMs = 3000 } = {}) {
  if (!Number.isInteger(pid) || pid <= 4) return;
  if (process.platform === 'win32') {
    await new Promise((resolve) => execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve()));
    return;
  }
  const signal = (sig) => {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, sig);
        return true;
      } catch {}
    }
    return false;
  };
  if (!signal('SIGTERM')) return;
  const end = Date.now() + graceMs;
  while (running(pid) && Date.now() < end) await sleep(50);
  if (!running(pid)) return;
  signal('SIGKILL');
  const gone = Date.now() + 2000;
  while (running(pid) && Date.now() < gone) await sleep(50);
}

class Engine extends EventEmitter {
  /** @param {{ dataDir: string }} opts dataDir is where the engine's own folders live */
  constructor({ dataDir }) {
    super();
    this.dataDir = dataDir;
    this.child = null;
    this.port = 0;
    this.password = '';
    this.status = 'stopped'; // stopped | starting | ready | crashed
    this.lastError = '';
    this.eventsAbort = null;
    this.modelProxy = null;
    // Model calls in flight and per minute, across engine restarts (model-proxy.js; swarm.js marks and stops agents).
    this.gate = new ModelGate();
    this.log = [];
    this.waiting = []; // files in or above the folder that the person has not said yes to (status 'needs-trust')
  }

  get baseURL() {
    return `http://127.0.0.1:${this.port}`;
  }

  authHeader() {
    return `Basic ${Buffer.from(`opencode:${this.password}`).toString('base64')}`;
  }

  setStatus(status, error = '') {
    this.status = status;
    this.lastError = error;
    this.emit('status', { status, error, waiting: this.waiting });
  }

  writeInstructions(configPath) {
    const p = path.join(path.dirname(configPath), 'exyle-instructions.md');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, INSTRUCTIONS);
    return p;
  }

  /**
   * Start (or restart) the engine for a workspace folder. `trusted` is the list of settings files and folders the
   * person has said yes to; if the folder brings any others, nothing is started and the status is 'needs-trust'.
   */
  async start({ workspace, chatsDir = '', gatewayURL, apiKey, control, showBrowser = false, trusted = [], catalog = [], skillPaths = [], skillsOff = [], connectorList = [], describePictures = true }) {
    await this.stop();
    this.waiting = untrusted(folderSettings(workspace), trusted);
    if (this.waiting.length) {
      this.setStatus('needs-trust');
      return;
    }
    this.setStatus('starting');
    const dirs = {};
    for (const k of ['config', 'data', 'state', 'cache']) {
      dirs[k] = path.join(this.dataDir, k);
      fs.mkdirSync(dirs[k], { recursive: true });
    }
    const configPath = path.join(dirs.config, 'exyle-engine.json');
    withoutPackageFetch(dirs.config);
    this.modelProxy = new ModelProxy({ gate: this.gate });
    let model;
    try {
      model = await this.modelProxy.start({ gatewayURL, apiKey });
    } catch (error) {
      await this.modelProxy.stop();
      this.modelProxy = null;
      throw error;
    }
    fs.writeFileSync(configPath, JSON.stringify(engineConfig({ gatewayURL: model.gatewayURL, control, dataDir: this.dataDir, workspace, showBrowser, instructionsPath: this.writeInstructions(configPath), notesPath: folderNotes(workspace), catalog, skillPaths, skillsOff, connectorList, describePictures }), null, 2));
    // The app's own skills (main/skills.js): the engine reads this folder by itself.
    fs.mkdirSync(path.join(dirs.config, 'opencode', 'skills'), { recursive: true });

    this.port = await freePort();
    this.password = crypto.randomBytes(24).toString('base64url');
    const env = withSearchFirst(
      engineEnv({
        EXYLE_KEY: model.apiKey,
        OPENCODE_CONFIG: configPath,
        OPENCODE_SERVER_PASSWORD: this.password,
        ...NO_FETCH,
        ...ISOLATE,
        ...engineMemory(),
        XDG_CONFIG_HOME: dirs.config,
        XDG_DATA_HOME: dirs.data,
        XDG_STATE_HOME: dirs.state,
        XDG_CACHE_HOME: dirs.cache,
      }),
      searchDir(),
    );

    fs.mkdirSync(workspace, { recursive: true });
    const args = ['serve', '--port', String(this.port), '--hostname', '127.0.0.1'];
    // For finding out why an engine does not start: its own log, in full, on its output (kept in this.log).
    if (process.env.EXYLE_ENGINE_DEBUG === '1') args.push('--print-logs', '--log-level', 'DEBUG');
    // For finding out where an engine's time goes: its log file in full (EXYLE_ENGINE_LOG=DEBUG).
    else if (/^(DEBUG|INFO|WARN|ERROR)$/.test(process.env.EXYLE_ENGINE_LOG || '')) args.push('--log-level', process.env.EXYLE_ENGINE_LOG);
    this.log = [];
    const child = spawn(engineBinary(), args, {
      cwd: workspace,
      env,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    this.workspace = workspace;
    // Plain chats (places.js) run in the app's own chats folder; the engine follows that folder's events too.
    this.chatsDir = chatsDir && path.resolve(chatsDir) !== path.resolve(workspace) ? chatsDir : '';
    if (this.chatsDir) fs.mkdirSync(this.chatsDir, { recursive: true });
    const keep = (d) => {
      this.log.push(String(d));
      if (this.log.length > 200) this.log.splice(0, this.log.length - 200);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('exit', (code) => {
      if (this.child !== child) return;
      this.child = null;
      this.stopEvents();
      if (this.status !== 'stopped') this.setStatus('crashed', `The agent engine stopped (code ${code}).`);
    });
    child.on('error', (e) => this.setStatus('crashed', e.message));

    const deadline = Date.now() + START_LIMIT_MS;
    let seen = 'it was not listening';
    for (let n = 1; this.child && Date.now() < deadline; n += 1) {
      try {
        // OpenCode builds the full OpenAPI schema on /doc. The health endpoint also
        // answers before a workspace is opened and returns just the status and version.
        const r = await fetch(`${this.baseURL}/global/health`, { headers: { authorization: this.authHeader() }, signal: AbortSignal.timeout(Math.min(n * 1000, CHECK_LIMIT_MS)) });
        const health = await r.json();
        if (r.ok && health?.healthy === true) {
          this.setStatus('ready');
          this.followEvents();
          return;
        }
        seen = `the health check answered ${r.status} without reporting healthy`;
      } catch (e) {
        seen = e && e.name === 'TimeoutError' ? 'it was listening and did not answer' : 'it was not listening';
      }
      await sleep(200);
    }
    const why = this.child ? `did not start in ${START_LIMIT_MS / 1000} seconds: ${seen}` : 'stopped while it was starting';
    const tail = this.log.join('').slice(-800);
    await this.stop();
    this.setStatus('crashed', `The agent engine ${why}.${tail ? `\n${tail}` : ''}`);
    throw new Error(this.lastError);
  }

  async stop() {
    this.stopEvents();
    const child = this.child;
    this.child = null;
    if (this.status !== 'stopped') this.setStatus('stopped');
    if (child && child.pid) {
      await killTree(child.pid);
      // Its output is not read any more. Left open, it would keep this program from ever finishing if something the
      // engine started outside its own group still held the other end.
      for (const stream of [child.stdout, child.stderr]) if (stream) stream.destroy();
    }
    const proxy = this.modelProxy;
    this.modelProxy = null;
    if (proxy) await proxy.stop();
  }

  get pid() {
    return this.child ? this.child.pid : null;
  }

  /** Call the engine's HTTP API. `query.directory` scopes a call to the workspace. */
  async request(method, urlPath, body, query = {}) {
    if (this.status !== 'ready') throw new Error('The agent engine is not running.');
    const url = new URL(this.baseURL + urlPath);
    const q = { directory: this.workspace, ...query };
    for (const [k, v] of Object.entries(q)) if (v != null) url.searchParams.set(k, v);
    const res = await fetch(url, {
      method,
      headers: { authorization: this.authHeader(), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const msg = (data && data.data && data.data.message) || (data && data.message) || text || `HTTP ${res.status}`;
      throw new Error(`Engine ${method} ${urlPath}: ${String(msg).slice(0, 300)}`);
    }
    return data;
  }

  /**
   * Follow the engine's event streams and re-emit each event, with where it came from ('project' for the folder the
   * engine was started in, 'chat' for the chats folder); reconnects while the engine is up.
   */
  followEvents() {
    this.stopEvents();
    const ctrl = new AbortController();
    this.eventsAbort = ctrl;
    this.followDir(ctrl, this.workspace, this.chatsDir ? 'project' : 'chat');
    if (this.chatsDir) this.followDir(ctrl, this.chatsDir, 'chat');
  }

  followDir(ctrl, dir, where) {
    (async () => {
      while (!ctrl.signal.aborted && this.status === 'ready') {
        try {
          const url = new URL(`${this.baseURL}/event`);
          url.searchParams.set('directory', dir);
          const res = await fetch(url, { headers: { authorization: this.authHeader() }, signal: ctrl.signal });
          const dec = new TextDecoder();
          let buf = '';
          for await (const chunk of res.body) {
            buf += dec.decode(chunk, { stream: true });
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, i).trim();
              buf = buf.slice(i + 1);
              if (!line.startsWith('data:')) continue;
              try {
                this.emit('event', JSON.parse(line.slice(5)), where);
              } catch {}
            }
          }
        } catch {
          if (ctrl.signal.aborted) return;
        }
        await sleep(500);
      }
    })();
  }

  stopEvents() {
    if (this.eventsAbort) this.eventsAbort.abort();
    this.eventsAbort = null;
  }
}

module.exports = { Engine, engineBinary, engineEnv, engineMemory, freePort, killTree, running, withoutPackageFetch, searchDir, withSearchFirst, ISOLATE, NO_FETCH };
