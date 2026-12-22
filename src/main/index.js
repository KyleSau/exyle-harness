'use strict';
/**
 * exyle desktop: Electron main process. Owns the window, the settings, and the agent engine, and passes the engine's
 * events to the window. The window never talks to the engine or the gateway directly; it goes through IPC here.
 */
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, clipboard, protocol, globalShortcut, Notification } = require('electron');
const { Engine } = require('./engine');
const docFiles = require('./doc-files');
const { Settings } = require('./settings');
const { sysinfo } = require('./sysinfo');
const { Checkpoints } = require('./checkpoints');
const { BrowserSignIn } = require('./signin');
const places = require('./places');
const { registerScheme, registerMediaIpc } = require('./media-ipc');
const { registerDictation, PRIVILEGE: DICTATION_SCHEME } = require('./dictation');
const { RemoteLink } = require('./remote-link');
const { checkRemoteParts } = require('./remote-parts');
const { RemoteControl } = require('./remote-control');
const { createLinked } = require('./linked');
const { setupUpdater } = require('./updater');
const { showLaunchUpdate } = require('./launch-update');
const { ErrorCounts } = require('./error-counts');
const skills = require('./skills');
const connectorsLib = require('./connectors');
const { registerExtras } = require('./desk-extras');
const { findElsewhere } = require('./connector-import');
const { registerSwarm } = require('./swarm-ipc');

const TEST = process.env.EXYLE_SELFTEST || '';
if (process.env.EXYLE_DATA_DIR) app.setPath('userData', path.resolve(process.env.EXYLE_DATA_DIR));
if (!TEST && !app.requestSingleInstanceLock()) app.quit();
// Before ready: exyle-media:// (media-ipc.js: pictures, video, the voice character) and exyle-dictation:// (dictation.js).
registerScheme(protocol, [DICTATION_SCHEME]);

// Engine events neither the window nor linked phones need. The terminal's pty.* events carry shell metadata (command, folder,
// process id) that main/terminal.js reads itself; they stay on this computer.
const QUIET = new Set(['plugin.added', 'catalog.updated', 'reference.updated', 'integration.updated', 'server.heartbeat', 'file.watcher.updated', 'pty.created', 'pty.updated', 'pty.exited', 'pty.deleted']);

let win = null;
let extras = null; // notices and the Quick Ask key (desk-extras.js)
let launchWin = null; // the launch screen while an update installs at start (launch-update.js)
let settings = null;
let engine = null;
let engineError = '';
let checkpoints = null;
let link = null; // remote control (remote-link.js)
let linkKey = '';
let control = null; // driving another computer of the account (remote-control.js); control.target while one is picked
const onOther = () => Boolean(control && control.target);
let errorCounts = null; // "Send error counts to exyle" (error-counts.js), off unless the person turns it on
let linked = null; // tasks on the person's own Claude Code / Codex accounts (linked/)
let swarm = null; // Swarm mode (swarm.js, swarm-ipc.js): one task split across several agents
let dictation = null; // speech into the message box, on this computer (dictation.js)

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/** The open project folder, or '' when only chats are open (places.js). */
const project = () => places.projectOf(settings);
const chatsDir = () => places.chatsDir(app.getPath('userData'));
/** Where a call from the window works: the chats folder for a chat, the open project for the rest. */
const dirFor = (where) => (places.whereOf(where) === 'chat' ? chatsDir() : project() || chatsDir());

/**
 * The models exyle lists by name (GET /v1/models: the entries with input_modalities), read again at every engine
 * start and kept in settings, so a start without the gateway still has the last list. Only what the menu and the
 * engine need is kept.
 */
async function loadCatalog() {
  try {
    const data = await Promise.race([gateway('GET', '/models'), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 8000))]);
    const num = (x) => (Number.isFinite(x) ? x : undefined);
    const list = (Array.isArray(data && data.data) ? data.data : [])
      .filter((m) => m && typeof m.id === 'string' && /^[\w.:\/@+-]{1,120}$/.test(m.id) && Array.isArray(m.input_modalities))
      // Exyle Fusion is off for now, whatever the gateway lists.
      .filter((m) => m.fusion !== true && m.id !== 'exyle-fusion')
      .slice(0, 50)
      .map((m) => ({
        id: m.id,
        name: String(m.name || m.id).slice(0, 80),
        images: m.input_modalities.includes('image'),
        needsPlan: m.needs_plan === true,
        plan: ['free', 'plus', 'pro'].includes(m.plan) ? m.plan : m.needs_plan === true ? 'pro' : 'free',
        score: Number.isFinite(m.intelligence_index) ? m.intelligence_index : undefined,
        price: m.price ? { input: num(m.price.input), cached_input: num(m.price.cached_input), output: num(m.price.output) } : undefined,
      }));
    settings.setCatalog(list);
    fs.rmSync(path.join(app.getPath('userData'), 'model-list-error.txt'), { force: true });
  } catch (e) {
    // The gateway does not know the key (removed, or from another server): sign in again instead of failing every task.
    if (e && e.status === 401) settings.set({ apiKey: '' });
    // Why the list could not be read, for support (the message only; no key is in it).
    try { fs.writeFileSync(path.join(app.getPath('userData'), 'model-list-error.txt'), `${new Date().toISOString()} ${e && e.message}\n`); } catch {}
  }
  return settings.catalog();
}

/** Remote control follows the setting and the sign-in: on with a key, off without; a new key or address relinks. */
function syncRemote() {
  if (!link) return;
  const key = settings.apiKey();
  if (!settings.get('remote') || !key) {
    linkKey = '';
    return link.stop();
  }
  const now = `${key}|${settings.get('gatewayURL')}`;
  if (link.state().on && now === linkKey) return;
  linkKey = now;
  link.stop();
  link.start();
}

/** What a phone sees of this computer besides the engine: its name, the Model menu, the mode, the folder. */
function remoteState() {
  const ws = project();
  return {
    name: os.hostname(), platform: process.platform, version: app.getVersion(),
    engine: settings.apiKey() ? engine.status : 'needs-key',
    // The open project, if any; chats always exist (where: 'chat').
    workspace: ws ? { name: path.basename(ws), path: ws } : null,
    control: settings.get('control'), model: settings.get('model'), agent: settings.get('agent'),
    catalog: settings.catalog(),
  };
}

async function startEngine() {
  syncRemote();
  const hadKey = Boolean(settings.apiKey());
  const catalog = hadKey ? await loadCatalog() : settings.catalog();
  const apiKey = settings.apiKey();
  if (!apiKey) {
    await engine.stop();
    engineError = hadKey ? 'exyle did not accept the saved sign-in (it was removed or has expired). Sign in again.' : '';
    send('engine:status', { status: 'needs-key', error: engineError });
    return;
  }
  try {
    engineError = '';
    await engine.start({
      workspace: places.engineWorkspace(settings, app.getPath('userData')),
      chatsDir: chatsDir(),
      gatewayURL: settings.get('gatewayURL'),
      apiKey,
      control: settings.get('control'),
      showBrowser: !!settings.get('showBrowser'),
      trusted: settings.trusted(),
      catalog,
      skillPaths: skills.pathsInUse(project(), settings.get('skillFolders')),
      skillsOff: settings.get('skillsOff'),
      connectorList: settings.get('connectors'),
      describePictures: settings.get('describePictures') !== false,
    });
  } catch (e) {
    engineError = e.message;
  }
}

/** Gateway calls (balance, settings) use the same key as the engine. */
async function gateway(method, urlPath, body) {
  const base = String(settings.get('gatewayURL')).replace(/\/$/, '');
  const res = await fetch(base + urlPath, {
    method,
    headers: { authorization: `Bearer ${settings.apiKey()}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error((data && data.error && data.error.message) || `Gateway answered ${res.status}`), { status: res.status });
  return data;
}

/** The engine routes the window may call. Anything else is refused. */
const ALLOWED = [
  /^GET \/session$/,
  /^POST \/session$/,
  /^(GET|DELETE|PATCH) \/session\/ses_[\w-]+$/,
  /^(GET|POST) \/session\/ses_[\w-]+\/message$/,
  /^POST \/session\/ses_[\w-]+\/(prompt_async|abort|revert|unrevert)$/,
  // As in OpenCode: the agents (the mode menu) and slash commands (a folder's own, skills).
  /^GET \/agent$/,
  /^GET \/command$/,
  /^POST \/session\/ses_[\w-]+\/command$/,
  /^GET \/session\/status$/,
  /^GET \/permission$/,
  /^POST \/permission\/per_[\w-]+\/reply$/,
];

/** The window's view of this computer, or of the other computer picked in the switcher (its folder, its agent). */
function viewState() {
  if (onOther()) {
    const info = control.info || {};
    const ws = info.workspace && typeof info.workspace.path === 'string' ? info.workspace.path : '';
    return {
      settings: { ...settings.public(), workspace: ws, projects: [], remoteTarget: { id: control.target.id, name: control.target.name, control: info.control } },
      engine: { status: info.engine === 'ready' ? 'ready' : 'starting', error: '', waiting: [] },
    };
  }
  return {
    settings: { ...settings.public(), workspace: project() },
    engine: { status: settings.apiKey() ? engine.status : 'needs-key', error: engineError || engine.lastError, waiting: engine.waiting },
  };
}

/** Back to this computer: the window hears this engine again. */
function controlThisComputer(notice) {
  if (control) control.close();
  const v = viewState();
  send('remote:target', { target: null, notice: notice || '' });
  send('engine:status', v.engine);
}

const notHere = () => {
  if (onOther()) throw new Error(`Folders belong to the computer they are on. Switch to This computer to change folders here.`);
};

function registerIpc() {
  ipcMain.handle('state:get', () => ({
    ...viewState(),
    version: app.getVersion(),
    platform: process.platform,
    test: TEST ? { attach: process.env.EXYLE_TEST_ATTACH || '', script: process.env.EXYLE_TEST_SCRIPT || '' } : null,
  }));

  // Self-test only: save a screenshot now.
  ipcMain.handle('test:shot', async (_e, name) => {
    if (!TEST) throw new Error('Not in a self-test.');
    const out = process.env.EXYLE_SELFTEST_OUT || path.join(process.cwd(), 'selftest-out');
    fs.mkdirSync(out, { recursive: true });
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(out, `${String(name).replace(/[^\w-]/g, '')}.png`), img.toPNG());
    return true;
  });

  // A self-test never touches the system clipboard: what it copies is kept here for test:clipboard to read.
  let testClipboard = '';
  ipcMain.handle('clipboard:write', (_e, text) => {
    const value = String(text || '').slice(0, 2000000);
    if (TEST) testClipboard = value;
    else clipboard.writeText(value);
    return true;
  });

  ipcMain.handle('test:clipboard', () => {
    if (!TEST) throw new Error('Not in a self-test.');
    return testClipboard;
  });

  ipcMain.handle('settings:set', async (_e, patch) => {
    const changingControl = patch?.control !== undefined && patch.control !== settings.get('control');
    if (changingControl) {
      if (onOther()) throw new Error('Change permissions on the computer running the task.');
      // The window may have missed a status event, for example while it was watching another computer.
      if (engine.status === 'ready') {
        const scopes = project() ? ['chat', 'project'] : ['chat'];
        await Promise.all(scopes.map(async (where) => {
          const [status, pending] = await Promise.all([
            engineCall('GET', '/session/status', undefined, where),
            engineCall('GET', '/permission', undefined, where),
          ]);
          if (pending?.length || Object.values(status || {}).some((s) => ['busy', 'retry'].includes(s?.type))) {
            throw new Error('Finish or stop all tasks before changing permissions.');
          }
        }));
      }
    }
    // What the engine was started with: a change restarts it. The model and mode chosen in the window go with each task.
    const started = () => JSON.stringify([settings.get('gatewayURL'), settings.apiKey(), settings.get('control'), settings.get('workspace'), settings.get('showBrowser')]);
    const before = started();
    // The server and the key are not the window's to set: exyle.ai only, and the key comes from browser sign-in.
    // Nor the list of projects: a folder gets on it only through the folder picker (workspace:pick).
    // Skills change only through the skills calls below, which restart the engine themselves.
    const { gatewayURL: _url, apiKey: _key, projects: _projects, places: _places, skillsOff: _off, skillFolders: _sf, connectors: _conn, describePictures: _dp, ...mine } = patch || {};
    if ('quickAsk' in mine && extras) {
      const problem = extras.applyQuickAsk(mine.quickAsk);
      if (problem) throw new Error(`Quick Ask: ${problem}`);
    }
    settings.set(mine);
    if ('startAtLogin' in mine) applyLoginItem();
    syncRemote();
    const after = started();
    if (before !== after) await startEngine();
    if (changingControl) link.event({ type: 'exyle.control', properties: { control: settings.get('control') } });
    return viewState().settings;
  });

  ipcMain.handle('workspace:pick', async () => {
    notHere();
    const r = await dialog.showOpenDialog(win, { title: 'Choose the folder exyle works in', properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    settings.set({ workspace: r.filePaths[0], projects: places.remember(settings.get('projects'), r.filePaths[0]) });
    await startEngine();
    return r.filePaths[0];
  });

  // A project opened before (the sidebar's list), or none: '' closes the project and leaves the chats.
  ipcMain.handle('workspace:switch', async (_e, dir) => {
    notHere();
    const known = (settings.get('projects') || []).find((p) => places.sameDir(p, dir));
    if (dir && !known) throw new Error('Open that folder with Open folder first.');
    if (dir && !fs.existsSync(known)) {
      settings.set({ projects: (settings.get('projects') || []).filter((p) => p !== known) });
      throw new Error('That folder is not there any more.');
    }
    if (places.sameDir(project(), known || '') || (!dir && !project())) return project();
    settings.set(dir ? { workspace: known, projects: places.remember(settings.get('projects'), known) } : { workspace: '' });
    await startEngine();
    return project();
  });

  ipcMain.handle('workspace:open', () => (notHere(), shell.openPath(project() || chatsDir())));

  // The window's engine calls go to the computer picked in the switcher: this one, or another through exyle.ai.
  ipcMain.handle('engine:request', (_e, { method, path: p, body, where }) => (onOther() ? control.call(method, p, body, where) : engineCall(method, p, body, where)));
  ipcMain.handle('remote:state', () => (link ? link.state() : { on: false }));

  // The computer switcher. The list leaves this computer out; picking null comes back to it.
  ipcMain.handle('remote:devices', async () => {
    if (!settings.apiKey()) return { devices: [], error: '' };
    try {
      return { devices: await control.devices(), error: '' };
    } catch (e) {
      return { devices: [], error: e.message, code: e.code || '' };
    }
  });
  ipcMain.handle('remote:select', async (_e, id) => {
    if (!id) {
      controlThisComputer();
      return { target: null };
    }
    const dev = (await control.devices()).find((d) => d.id === id);
    if (!dev) throw new Error('That computer is not online. Open Exyle on it and keep remote control on.');
    await control.select(dev);
    return { target: control.target, ...viewState() };
  });
}

/**
 * One engine request from the window or from a phone (remote control): the same allow-list, the same checkpoints.
 * where: 'chat' for a plain chat (the app's chats folder), anything else the open project (places.js).
 */
async function engineCall(method, p, body, where) {
  const restore = method === 'POST' && p.match(/^\/session\/(ses_[\w-]+)\/(revert|unrevert)$/);
  if (restore && where === 'chat') {
    const info = await engineCall('GET', '/session/' + restore[1], undefined, 'chat');
    if (!places.sameDir(info?.directory, chatsDir())) throw new Error('Restore project changes from the project task.');
  }
  if (restore && where !== 'chat') {
    if (!body?.previewToken || (restore[2] === 'revert' && !body.messageID)) throw new Error('Preview the folder changes on the computer with the project first.');
    return checkpointRequest(restore[1], restore[2] === 'revert' ? body.messageID : null, body.previewToken);
  }
  // A task on a linked account (ids ses_lk / per_lk): the same routes, answered by linked/tasks.js.
  if (linked && linked.owns(method, p, body)) {
    if (where === 'project' && !project()) throw new Error('Open a folder first.');
    return linked.call(method, p, body, dirFor(where));
  }
  let r = await exyleCall(method, p, body, where);
  // A swarm agent's open approvals are the swarm's to answer (swarm-ipc.js): not listed to the window or phones.
  if (method === 'GET' && p === '/permission' && swarm) r = swarm.shown(r);
  return linked ? linked.merge(method, p, r, dirFor(where)) : r;
}

async function exyleCall(method, p, body, where) {
  {
    if (!ALLOWED.some((re) => re.test(`${method} ${p}`))) throw new Error(`Not allowed: ${method} ${p}`);
    if (where === 'project' && !project()) throw new Error('Open a folder first.');
    const ws = dirFor(where);
    const q = { directory: ws };
    // A skill that is off (skills.js) is neither listed as a command nor run as one.
    if (method === 'GET' && p === '/command') return ((await engine.request(method, p, body, q)) || []).filter((c) => !(c && c.source === 'skill' && skills.isOff(c.name, settings.get('skillsOff'))));
    if (method === 'POST' && /\/command$/.test(p) && body && skills.isOff(String(body.command), settings.get('skillsOff'))) throw new Error('That skill is off. Turn it on in /skills first.');
    // The engine lists sessions of every folder outside git together: only this place's are shown.
    if (method === 'GET' && p === '/session') return places.sessionsIn(await engine.request(method, p, body, q), ws);
    // A plain chat: nothing on the computer changes, so there is nothing to keep checkpoints of.
    if (ws === chatsDir()) return engine.request(method, p, body, q);
    const m = method === 'POST' && p.match(/^\/session\/(ses_[\w-]+)\/(prompt_async|command|abort)$/);
    if (!m) return engine.request(method, p, body);
    const [, sid, action] = m;
    if (action === 'abort') {
      checkpoints.cancelTurn(sid);
      return engine.request(method, p, body);
    }
    if (!(await checkpoints.prepareTurn(ws, sid))) return { cancelled: true };
    if (action === 'prompt_async') return engine.request(method, p, body);
    // A command answers only when the whole turn is over, which can be longer than a request may wait: it runs on,
    // and the window follows it through the engine's events like any task. A failure arrives as one of them.
    engine.request(method, p, body).catch((e) => send('engine:event', { type: 'session.error', properties: { sessionID: sid, error: { data: { message: e.message } } } }));
    return { started: true };
  }
}

// Both paths resolve the exact same task and user turn in main. The renderer cannot supply file paths.
async function checkpointRequest(sid, messageID, token) {
  const ws = project();
  if (!ws || onOther() || typeof sid !== 'string' || !/^ses_[\w-]+$/.test(sid) ||
      (messageID !== null && (typeof messageID !== 'string' || !/^msg_[\w-]+$/.test(messageID)))) {
    throw new Error('Open this task on the computer with the project.');
  }
  const current = () => !onOther() && project() === ws;
  const base = '/session/' + sid;
  const info = await engineCall('GET', base, undefined, 'project');
  if (!places.sameDir(info?.directory, ws)) throw new Error('This task belongs to another folder.');
  const local = linked && linked.owns('GET', base);
  if (local ? linked.tasks.task(sid).busy : ['busy', 'retry'].includes((await engine.request('GET', '/session/status'))?.[sid]?.type)) {
    throw new Error('Wait for this task to finish before restoring files.');
  }
  let created = null;
  if (messageID !== null) {
    const msgs = await engineCall('GET', base + '/message', undefined, 'project');
    created = msgs.find(m => m.info.id === messageID && m.info.role === 'user')?.info.time.created;
    if (!Number.isFinite(created)) throw new Error('That turn is no longer available.');
  }
  if (!current()) throw new Error('The project changed. Preview again.');
  if (!token) return checkpoints.preview(local ? info.directory : ws, sid, messageID, created);
  if (local) return linked.tasks.restore(sid, messageID, token, current);
  const update = () => messageID === null
    ? engine.request('POST', base + '/unrevert', {}, { directory: ws })
    : engine.request('POST', base + '/revert', { messageID }, { directory: ws });
  return checkpoints.restore(ws, sid, messageID, created, token, update, current);
}

function registerIpcRest() {
  ipcMain.handle('checkpoints:preview', (_e, sid, messageID) => checkpointRequest(sid, messageID));

  // Files each turn changed, from the checkpoints. turns = [{id, created}] (the task's own messages, in order).
  ipcMain.handle('checkpoints:changes', async (_e, sid, turns) => {
    if (!/^ses_[\w-]+$/.test(String(sid)) || !Array.isArray(turns) || onOther()) return {};
    if (!project()) return {};
    return checkpoints.changes(project(), sid, turns.slice(0, 1000).map((t) => ({ id: String(t.id), created: Number(t.created) || 0 })));
  });

  ipcMain.handle('engine:restart', () => startEngine());

  // Skills (skills.js): the /skills panel. Every change restarts the engine, which reads skills when it starts.
  const engineDir = () => path.join(app.getPath('userData'), 'engine');
  const skillsNow = () => skills.list({ engineDataDir: engineDir(), workspace: project(), used: settings.get('skillFolders'), off: settings.get('skillsOff') });
  const skillsChanged = async () => {
    await startEngine();
    return skillsNow();
  };
  const where = () => ({ workspace: project(), used: settings.get('skillFolders') });
  // Settings > Connectors (connectors.js): the person's own MCP servers. Each change restarts the engine, which starts
  // the ones that are on; nothing else in the window can change the list (settings:set leaves it out).
  // The window gets the names of a connector's own settings (env, headers), never their values.
  const named = ({ env, headers, ...c }) => ({ ...c, settings: Object.keys(env || headers || {}) });
  const connectorsView = () => ({
    list: connectorsLib.clean(settings.get('connectors')).map(named),
    describePictures: settings.get('describePictures') !== false,
    canDescribe: Boolean(connectorsLib.describeModelOf(settings.catalog())),
    presets: connectorsLib.PRESETS,
  });
  const connectorsChanged = async (patch) => {
    settings.set(patch);
    await startEngine();
    return connectorsView();
  };
  ipcMain.handle('connectors:list', () => connectorsView());
  ipcMain.handle('connectors:add', (_e, o = {}) => {
    const preset = o.preset ? connectorsLib.PRESETS[String(o.preset)] : null;
    if (o.preset && !preset) throw new Error('Unknown connector.');
    const list = connectorsLib.clean(settings.get('connectors'));
    const typed = o.command == null ? undefined : String(o.command); // the window types text; lists come from imports below
    const c = connectorsLib.make(preset ? { name: preset.name, command: preset.command } : { name: o.name, command: typed, url: o.url }, list);
    return connectorsChanged({ connectors: [...list, c] });
  });
  // "Find in my other apps" (connector-import.js): what was found stays here, the window gets names and programs.
  let found = [];
  ipcMain.handle('connectors:find', () => {
    found = findElsewhere({ home: (TEST && process.env.EXYLE_TEST_HOME) || os.homedir(), appData: (TEST && process.env.EXYLE_TEST_APPDATA) || process.env.APPDATA, platform: process.platform });
    return found.map((f) => ({ key: f.key, app: f.app, name: f.name, what: f.url ? new URL(f.url).host : [path.basename(f.command[0]), ...f.command.slice(1)].join(' ').slice(0, 120), settings: Object.keys(f.url ? f.headers : f.env), off: f.off }));
  });
  ipcMain.handle('connectors:import', (_e, key) => {
    const f = found.find((x) => x.key === key);
    if (!f) throw new Error('Look again: that one was not found.');
    const list = connectorsLib.clean(settings.get('connectors'));
    const c = connectorsLib.make(f.url ? { name: f.name, url: f.url, headers: f.headers } : { name: f.name, command: f.command, env: f.env }, list);
    return connectorsChanged({ connectors: [...list, c] });
  });
  ipcMain.handle('connectors:setOn', (_e, id, on) => {
    const list = connectorsLib.clean(settings.get('connectors'));
    if (!list.some((c) => c.id === id)) throw new Error('No such connector.');
    return connectorsChanged({ connectors: list.map((c) => (c.id === id ? { ...c, on: Boolean(on) } : c)) });
  });
  ipcMain.handle('connectors:remove', (_e, id) => connectorsChanged({ connectors: connectorsLib.clean(settings.get('connectors')).filter((c) => c.id !== id) }));
  ipcMain.handle('connectors:describe', (_e, on) => connectorsChanged({ describePictures: Boolean(on) }));

  ipcMain.handle('skills:list', () => skillsNow());
  ipcMain.handle('skills:create', async (_e, s) => {
    skills.create(engineDir(), s, where());
    return skillsChanged();
  });
  ipcMain.handle('skills:import', async () => {
    const r = TEST && process.env.EXYLE_TEST_SKILL_DIR
      ? { canceled: false, filePaths: [process.env.EXYLE_TEST_SKILL_DIR] }
      : await dialog.showOpenDialog(win, { title: 'Choose a skill folder (the one with SKILL.md in it)', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    const added = skills.importFolder(engineDir(), r.filePaths[0], where());
    return { added, ...(await skillsChanged()) };
  });
  ipcMain.handle('skills:remove', async (_e, name) => {
    skills.remove(engineDir(), String(name));
    settings.set({ skillsOff: (settings.get('skillsOff') || []).filter((n) => n !== name) });
    return skillsChanged();
  });
  ipcMain.handle('skills:setOn', async (_e, name, on) => {
    if (!/^[\w.:-]{1,100}$/.test(String(name))) throw new Error('No such skill.');
    const off = (settings.get('skillsOff') || []).filter((n) => n !== name);
    settings.set({ skillsOff: on ? off : [...off, String(name)] });
    return skillsChanged();
  });
  // The open project's skill folders: the window names none itself, what is used is what this process found.
  ipcMain.handle('skills:useFolder', async (_e, on) => {
    const found = skills.folderSkillDirs(project());
    const rest = (settings.get('skillFolders') || []).filter((d) => !found.some((f) => path.resolve(f).toLowerCase() === path.resolve(d).toLowerCase()));
    settings.set({ skillFolders: on ? [...rest, ...found] : rest });
    return skillsChanged();
  });

  // The person said yes to the settings files found in or above the working folder. The window names none itself:
  // what is trusted is what this process found.
  ipcMain.handle('folder:trust', async () => {
    if (engine.status !== 'needs-trust' || !engine.waiting.length) return false;
    settings.trust(engine.waiting);
    await startEngine();
    return true;
  });

  ipcMain.handle('gateway:me', () => gateway('GET', '/me'));
  ipcMain.handle('gateway:setOpen', (_e, on) => gateway('PATCH', '/me', { allow_open: !!on }));

  ipcMain.handle('sys:info', () => sysinfo({ appMetrics: app.getAppMetrics(), enginePid: engine.pid }));

  // The Daylight theme has a light title bar: the window buttons the system draws on it turn dark.
  ipcMain.on('window:light-chrome', (event, light) => {
    if (process.platform === 'win32' && event.sender === win?.webContents) {
      win.setTitleBarOverlay({ symbolColor: light === true ? '#232828' : '#eff4f2' });
    }
  });

  ipcMain.handle('auth:start', () => startBrowserSignIn());
  // Too late to cancel once the browser has come back and the key is being made: that sign-in finishes.
  ipcMain.handle('auth:cancel', () => {
    if (signIn && signIn.cancel()) signIn = null;
  });
  ipcMain.handle('auth:signout', async () => {
    if (onOther()) controlThisComputer();
    settings.set({ apiKey: '' });
    await startEngine();
  });

  // A picture pasted into the message box: saved under the app's data folder, then attached like a picked file.
  const PASTE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
  ipcMain.handle('files:paste', (_e, { bytes, mime } = {}) => {
    const ext = PASTE_TYPES[String(mime)];
    if (!ext || !(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 20 * 1024 * 1024) throw new Error('Only PNG, JPEG, GIF or WebP pictures up to 20 MB can be pasted.');
    const dir = path.join(app.getPath('userData'), 'pasted');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
    const name = `pasted-${stamp}-${Math.random().toString(36).slice(2, 6)}.${ext}`;
    const file = path.join(dir, name);
    fs.writeFileSync(file, Buffer.from(bytes));
    return { path: file, name, size: bytes.length, mime: String(mime) };
  });

  ipcMain.handle('files:pick', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Attach files', properties: ['openFile', 'multiSelections'] });
    if (r.canceled) return [];
    // A PDF or Office document is read here (doc-files.js): its text, in a .txt file, goes in its place.
    return Promise.all(r.filePaths.map(async (p) => {
      let size = 0;
      try {
        size = fs.statSync(p).size;
      } catch {}
      const out = { path: p, name: path.basename(p), size };
      if (!docFiles.isDocument(out.name)) return out;
      return { ...out, ...(await docFiles.documentText(p, { outDir: path.join(app.getPath('userData'), 'extracted') })) };
    }));
  });
}

// ---------- sign in through the browser ----------
// The app waits on this computer, opens the website's /connect page in the person's browser, and takes the answer the
// browser brings back to it (signin.js has the how and the why). The key it gets is made for this device and can be
// revoked on the account page.
let signIn = null;

async function startBrowserSignIn(serverURL) {
  const api = String(serverURL || settings.get('gatewayURL')).trim().replace(/\/+$/, '');
  let base;
  try {
    if (!/^https?:\/\//i.test(api)) throw new Error('not a web address');
    base = new URL(api.replace(/\/v1$/, ''));
  } catch {
    throw new Error('The server address must start with https://');
  }
  if (signIn) {
    if (!signIn.cancel()) throw new Error('A sign-in is just finishing. Give it a moment.');
    signIn = null;
  }
  const mine = new BrowserSignIn({ base: base.origin + base.pathname, hostname: os.hostname() });
  signIn = mine;
  let url;
  try {
    url = await mine.start();
  } catch (e) {
    if (signIn === mine) signIn = null;
    throw e;
  }
  if (signIn !== mine) {
    mine.cancel(); // cancelled, or started again, while the server was being asked
    throw new Error('Sign-in was cancelled.');
  }
  // Only ever open a page of the server the person named.
  if (new URL(url).origin !== base.origin) {
    mine.cancel();
    signIn = null;
    throw new Error('The sign-in address does not belong to that server.');
  }
  if (TEST) fs.writeFileSync(path.join(process.env.EXYLE_SELFTEST_OUT || '.', 'signin.json'), JSON.stringify({ url }));
  else shell.openExternal(url);
  mine.wait().then(
    async ({ key }) => {
      // The website has made a key, so this sign-in stands, whatever was pressed in the last instant.
      if (signIn && signIn !== mine) signIn.cancel();
      signIn = null;
      settings.set({ gatewayURL: `${mine.base}/v1`, apiKey: key }); // whether or not the address was typed with /v1
      send('auth:done', { ok: true });
      // The person is looking at a browser tab that says "go back to Exyle": come to them.
      if (!TEST && win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
      await startEngine();
    },
    (e) => {
      if (signIn !== mine) return; // cancelled here, or replaced by a newer try: nothing to report
      signIn = null;
      send('auth:done', { ok: false, error: String((e && e.message) || e) });
    },
  ).catch((e) => send('auth:done', { ok: false, error: `Signed in, but the key could not be kept: ${String((e && e.message) || e)}` }));
  return { url, host: base.host };
}

/**
 * Our own title bar, with the system's window buttons drawn on top of it where the system can do that: at the
 * right on Windows, at the left on macOS. Linux keeps its own window frame, so its buttons are always there.
 */
function windowChrome(platform = process.platform) {
  if (platform === 'win32') return { titleBarStyle: 'hidden', titleBarOverlay: { color: '#00000000', symbolColor: '#eff4f2', height: 52 } };
  if (platform === 'darwin') return { titleBarStyle: 'hidden', trafficLightPosition: { x: 14, y: 19 } };
  return {};
}

/** Started by the computer at sign-in (the login item below): open minimized, without taking focus. */
const AT_LOGIN = process.argv.includes('--at-login');

/**
 * "Start Exyle when you sign in" (settings.startAtLogin, on unless switched off). Windows and macOS, installed app only, never in a self-test. The
 * same args go with on and off: Windows finds the entry it wrote by them.
 */
function applyLoginItem() {
  if (TEST || !app.isPackaged || !['win32', 'darwin'].includes(process.platform)) return;
  try {
    app.setLoginItemSettings({ openAtLogin: settings.get('startAtLogin') !== false, args: ['--at-login'] });
  } catch (e) {
    console.log(`[login item] ${e && e.message}`);
  }
}

function createWindow() {
  // The Linux runner has its own Xvfb display. An off-screen window there stops painting and
  // becomes hidden before the installed-app test opens the visibility-aware system monitor.
  const virtualDisplay = TEST && process.platform === 'linux' && process.env.GITHUB_ACTIONS === 'true';
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#080a0b',
    title: 'Exyle',
    icon: path.join(__dirname, '..', '..', 'build', 'icon.png'),
    ...windowChrome(),
    show: false,
    // Keep tests on a user's desktop off-screen.
    ...(TEST ? { x: virtualDisplay ? 0 : -32000, y: virtualDisplay ? 0 : -32000, focusable: false, skipTaskbar: true } : {}),
    webPreferences: {
      ...(virtualDisplay ? { backgroundThrottling: false } : {}),
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.removeMenu();
  // The hidden dictation window must never keep the app running once this one is gone.
  win.on('closed', () => dictation && dictation.close());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.once('ready-to-show', () => {
    if (TEST) win.showInactive();
    else if (AT_LOGIN) win.minimize(); // on the taskbar, not in front of whatever the person opened first
    else win.show();
  });
  if (TEST) runSelfTest();
}

/**
 * Gives the page exactly this size, for a self-test's picture. With our hidden title bar, Windows hands the page
 * more than setContentSize was asked for (16 by 8 pixels more on Windows 11), so ask, look at what the page got,
 * and ask once more, less the difference.
 */
async function sizeContent([width, height]) {
  win.setContentSize(width, height);
  await new Promise((r) => setTimeout(r, 150));
  const [w, h] = await win.webContents.executeJavaScript('[window.innerWidth, window.innerHeight]', true);
  if (w !== width || h !== height) win.setContentSize(2 * width - w, 2 * height - h);
}

/**
 * Self-test: EXYLE_SELFTEST names a script run in the window after load. It must resolve to a result object;
 * screenshots it asks for (window.__shots) are saved next to EXYLE_SELFTEST_OUT, then the app quits.
 */
function runSelfTest() {
  const out = process.env.EXYLE_SELFTEST_OUT || path.join(process.cwd(), 'selftest-out');
  fs.mkdirSync(out, { recursive: true });
  win.webContents.once('did-finish-load', async () => {
    let result;
    try {
      const code = fs.readFileSync(TEST, 'utf8');
      result = await win.webContents.executeJavaScript(code, true);
    } catch (e) {
      result = { ok: false, error: String(e && e.message ? e.message : e) };
    }
    for (const shot of (result && result.shots) || []) {
      try {
        if (shot.size) await sizeContent(shot.size);
        await new Promise((r) => setTimeout(r, 300));
        if (shot.script) {
          const r = await win.webContents.executeJavaScript(shot.script, true);
          if (r !== undefined) (result.steps ||= {})[shot.name] = r;
          if (r && r.ok === false) result.ok = false;
        }
        await new Promise((r) => setTimeout(r, shot.wait || 400));
        const img = await win.webContents.capturePage();
        fs.writeFileSync(path.join(out, `${shot.name}.png`), img.toPNG());
      } catch (e) {
        result.shotError = String(e.message || e);
      }
    }
    if (result) delete result.shots;
    fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(result, null, 2));
    await Promise.all([engine.stop(), linked && linked.close()]);
    app.exit(result && result.ok ? 0 : 1);
  });
}

app.whenReady().then(async () => {
  // Windows shows notices only for an app with this id (the installer's shortcut carries the same, appId). Test and
  // development runs get their own id: Electron makes a Start menu shortcut for an id that has none the first time it
  // shows a notice, and one made by a test run (named "Electron", pointing at node_modules) took over the installed
  // app's taskbar icon.
  if (process.platform === 'win32') app.setAppUserModelId(app.isPackaged && !TEST && !process.env.EXYLE_TEST_MODE ? 'ai.exyle.desktop' : 'ai.exyle.desktop.test');
  settings = new Settings({ dir: app.getPath('userData'), safeStorage });
  places.adoptOldDefault(settings, app.getPath('documents'));
  engine = new Engine({ dataDir: path.join(app.getPath('userData'), 'engine') });
  checkpoints = new Checkpoints({ dataDir: app.getPath('userData') });
  engine.on('status', (s) => !onOther() && send('engine:status', s));
  link = new RemoteLink({
    base: () => settings.get('gatewayURL'), key: () => settings.apiKey(), device: settings.deviceId(),
    name: os.hostname(), platform: process.platform,
    // A request from a phone or another computer carries only what the phone page and the app send: text, files sent
    // along with it (never a path here), and no field that loosens approvals (remote-parts.js).
    call: (method, p, body, where) => {
      checkRemoteParts(method, p, body);
      // A remote Stop must cancel the window's timer too, even between Loop rounds.
      const stop = method === 'POST' && p.match(/^\/session\/(ses_[\w-]+)\/abort$/);
      if (stop && !onOther()) send('engine:event', { type: 'exyle.stop', properties: { sessionID: stop[1] } });
      return method === 'GET' && p === '/exyle/state' ? remoteState() : engineCall(method, p, body, places.whereOf(where));
    },
    log: (line) => console.log(line),
  });
  link.on('state', (s) => send('remote:state', s));
  control = new RemoteControl({ base: () => settings.get('gatewayURL'), key: () => settings.apiKey(), self: settings.deviceId(), log: (line) => console.log(line) });
  control.on('event', (ev) => {
    if (!onOther()) return;
    if (ev?.type === 'exyle.control' && control.info && ['ask', 'always', 'off'].includes(ev.properties?.control)) control.info.control = ev.properties.control;
    send('engine:event', ev);
  });
  control.on('status', (s) => onOther() && send('engine:status', s));
  control.on('lost', ({ message }) => controlThisComputer(message));
  linked = createLinked({ app, ipcMain, shell, settings, send, link, chatsDir, checkpoints, test: Boolean(TEST) });
  swarm = registerSwarm({ app, ipcMain, engine, settings, send, checkpoints, gateway, dirFor, project, chatsDir, onOther });
  engine.on('event', (ev, where) => {
    // A swarm's own agents: their approvals are answered by the swarm, their live text is not drawn.
    if (QUIET.has(ev.type) || swarm.hides(ev)) return;
    if (!onOther()) send('engine:event', { ...ev, where });
    link.event({ ...ev, where });
  });
  errorCounts = new ErrorCounts({
    enabled: () => settings.get('errorCounts') === true && Boolean(settings.apiKey()),
    post: (body) => gateway('POST', '/events', body),
    version: app.getVersion(),
    platform: process.platform,
  });
  engine.on('event', (ev) => errorCounts.note(ev));
  registerIpc();
  registerIpcRest();
  extras = registerExtras({ app, ipcMain, globalShortcut, Notification, settings, send, getWin: () => win, icon: path.join(__dirname, '..', '..', 'build', 'icon.png'), test: Boolean(TEST) });
  require('./terminal').registerTerminal({ app, ipcMain, engine, folder: () => project() || chatsDir(), onOther, test: Boolean(TEST) });
  const media = registerMediaIpc({ ipcMain, protocol, app, dialog, shell, settings, send, getWin: () => win, test: Boolean(TEST) });
  // A deleted chat takes what was said in its calls with it, an exyle chat or a linked account's (voice-log.js).
  media.voiceLog.watch(engine, linked && linked.tasks);
  // Dictation: speech into the message box, turned into text on this computer (dictation.js).
  dictation = registerDictation({ ipcMain, protocol, app, BrowserWindow, send, getWin: () => win, test: Boolean(TEST) });
  // Updates: off in self-tests unless EXYLE_UPDATE_TEST=1 (src/main/updater.js).
  const updater = setupUpdater({ app, ipcMain, shell, send, test: TEST });
  if (updater) engine.on('event', (ev) => updater.noteEngineEvent(ev));
  applyLoginItem();
  const open = () => {
    createWindow();
    extras.applyQuickAsk();
    startEngine();
  };
  // A newer version waiting on the server: the launch screen installs it first and the app opens again by itself.
  if (updater && (await updater.launchCheck().catch(() => false))) {
    launchWin = showLaunchUpdate({ BrowserWindow, ipcMain, app, updater, chrome: windowChrome(), quiet: AT_LOGIN, onContinue: open });
    launchWin.on('closed', () => (launchWin = null));
  } else open();
});

app.on('second-instance', () => {
  if (!win && launchWin && !launchWin.isDestroyed()) {
    if (launchWin.isMinimized()) launchWin.restore();
    launchWin.show();
    launchWin.focus();
  }
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

let quitting = false;
app.on('before-quit', (e) => {
  if (signIn && signIn.cancel()) signIn = null; // stop listening for a browser that will not come back now
  if (link) link.stop();
  if (dictation) dictation.close();
  if (quitting || !engine) return;
  e.preventDefault();
  quitting = true;
  Promise.all([engine.stop(), linked && linked.close()]).finally(() => app.exit(0));
});
app.on('window-all-closed', () => app.quit());
