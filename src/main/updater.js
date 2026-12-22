'use strict';
/**
 * Updates for the installed app (electron-updater, "generic" provider: plain files on exyle.ai).
 *
 * Where it looks: the address electron-builder writes into the installed app (electron-builder.yml, publish:
 * https://exyle.ai/updates/desktop/<os>/<arch>), or EXYLE_UPDATE_URL. It asks about 10 s after start, every
 * 30 minutes, and when the window comes back into use or the computer wakes (at most every 10 minutes); only in an
 * installed app (or when EXYLE_UPDATE_URL is set), and never in a self-test unless the test sets
 * EXYLE_UPDATE_TEST=1. EXYLE_UPDATES=off turns it off.
 *
 * What a person sees: the version pill in the title bar turns into "Update Exyle now". Nothing opens over their work
 * That mark does not interrupt anyone: the window "Exyle X.Y.Z is ready
 * to install" opens only when they press "Check for updates" in Settings, and while it installs after their click.
 * Where the app can replace itself the new version is already downloading in the background (fetchQuietly); Update
 * now installs it as soon as it is in, silently, and starts the app again by itself; quitting installs it too.
 * Just before that restart the window's work is written down (keepForRestart): the task it showed, unsent text and
 * the tasks that were running; the next start opens that task again and tells the running ones to go on
 * (renderer/app.js resumeAfterUpdate, takeResume here). A failed check or download is written to updater.log and
 * shown as one quiet line; there is no retry loop (the next scheduled check is the retry).
 *
 * Where installing is not possible yet the same window offers the download page instead ("manual"): macOS until the
 * app is signed and notarized (Squirrel.Mac refuses unsigned updates), and the Linux .deb (only the AppImage replaces
 * itself; electron-updater would install a .deb through an administrator password prompt, which is not tried here).
 */
const fs = require('node:fs');
const path = require('node:path');

const FIRST_CHECK_MS = 10_000;
const EVERY_MS = 30 * 60 * 1000;
/** Coming back to the window or waking the computer checks too, at most this often. */
const NUDGE_MS = 10 * 60 * 1000;
/** What an update restart left for the next start (keepForRestart): used once, and not when older than this. */
const RESUME_FILE = 'resume-after-update.json';
const RESUME_MS = 2 * 60 * 60 * 1000;
/** At start, how long the app waits for the server's answer before opening as usual (launchCheck). */
const LAUNCH_WAIT_MS = 3500;
const DOWNLOAD_PAGE = 'https://exyle.ai/download';
/** Set to true once the macOS build is signed with a Developer ID and notarized. */
const MAC_SIGNED = false;

/** 'auto' where the app can replace itself, 'manual' where it can only point to the download page. */
function installMode(platform, env = process.env) {
  if (platform === 'win32') return 'auto';
  if (platform === 'darwin') return MAC_SIGNED ? 'auto' : 'manual';
  if (platform === 'linux') return env.APPIMAGE ? 'auto' : 'manual';
  return 'manual';
}

/** Whether this run checks for updates at all. */
function updatesOn({ isPackaged, env = process.env, test = '' }) {
  if (String(env.EXYLE_UPDATES || '').toLowerCase() === 'off') return false;
  if (test && env.EXYLE_UPDATE_TEST !== '1') return false;
  return Boolean(isPackaged || env.EXYLE_UPDATE_URL);
}

/** One short line for a person; the full error goes to the log. */
function shortError(e) {
  const msg = String((e && e.message) || e || 'Unknown error');
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|net::ERR_/i.test(msg)) return 'Exyle could not reach the update server.';
  if (/sha512 checksum mismatch|checksum/i.test(msg)) return 'The downloaded update was damaged. It will be tried again later.';
  if (/HttpError: 404|status code 404|404/.test(msg)) return 'No update information was found on the server.';
  if (/signature|code sign/i.test(msg)) return 'This update could not be verified.';
  return 'The update did not work this time. Exyle will try again later.';
}

class Updater {
  /**
   * @param {object} o
   * @param {object} o.autoUpdater electron-updater's autoUpdater (or a fake with the same events and methods)
   * @param {string} o.currentVersion app.getVersion()
   * @param {string} [o.platform]
   * @param {object} [o.env]
   * @param {(state:object)=>void} [o.send] sends the state to the window ('update:state')
   * @param {(url:string)=>void} [o.openExternal]
   * @param {string} [o.logFile]
   * @param {()=>number} [o.now]
   * @param {object} [o.timers] { setTimeout, setInterval, clearTimeout, clearInterval }
   * @param {string} [o.resumeFile] where keepForRestart writes the window's work just before an update restart
   */
  constructor({ autoUpdater, currentVersion, platform = process.platform, env = process.env, send = () => {}, openExternal = () => {}, logFile = '', now = Date.now, timers = globalThis, resumeFile = '' }) {
    this.u = autoUpdater;
    this.env = env;
    this.sendOut = send;
    this.openExternal = openExternal;
    this.logFile = logFile;
    this.now = now;
    this.timers = timers;
    this.mode = installMode(platform, env);
    this.busySessions = new Set();
    this.resumeFile = resumeFile;
    this.snapshot = null; // the window's work as it last told it (remember)
    this.wantInstall = false;
    this.listeners = new Set(); // the launch screen (launch-update.js) follows the state here too
    this.state = { status: 'idle', current: currentVersion, version: '', percent: 0, prompt: false, busy: false, error: '', quiet: false, mode: this.mode, checkedAt: 0 };

    const u = this.u;
    u.autoDownload = false;
    u.autoInstallOnAppQuit = true;
    u.allowDowngrade = false;
    u.logger = { info: (m) => this.log('info', m), warn: (m) => this.log('warn', m), error: (m) => this.log('error', m), debug: () => {} };
    if (env.EXYLE_UPDATE_URL) {
      u.setFeedURL({ provider: 'generic', url: env.EXYLE_UPDATE_URL });
      u.forceDevUpdateConfig = true; // an unpacked app (a test) checks too, against the address given
    }

    // While a downloaded version waits (rechecking), the pill keeps saying "Restart to update": only a newer version
    // than the one waiting changes anything.
    u.on('checking-for-update', () => {
      if (!this.rechecking) this.set({ status: 'checking', error: '', quiet: false });
    });
    u.on('update-not-available', () => {
      if (!this.rechecking) this.set({ status: 'none', checkedAt: this.now(), prompt: false });
    });
    u.on('update-available', (info) => {
      const version = String((info && info.version) || '');
      if (this.rechecking && version === this.state.version) return this.set({ checkedAt: this.now() });
      // Found by the schedule: only the pill says so. Found by "Check for updates": the window opens.
      this.set({ status: 'available', version, checkedAt: this.now(), prompt: Boolean(this.manualCheck), error: '' });
      this.fetchQuietly();
    });
    u.on('download-progress', (p) => this.set({ status: 'downloading', percent: Math.max(0, Math.min(100, Math.round((p && p.percent) || 0))) }));
    u.on('update-downloaded', (info) => {
      this.set({ status: 'ready', percent: 100, version: String((info && info.version) || this.state.version) });
      if (this.wantInstall) this.install();
    });
    u.on('error', (e) => (this.rechecking ? this.log('warn', e) : this.fail(e)));
  }

  log(level, message) {
    if (!this.logFile) return;
    try {
      const line = `${new Date(this.now()).toISOString()} ${level} ${String(message && message.stack ? message.stack : message).slice(0, 2000)}\n`;
      // Kept small: started again past 256 kB.
      let size = 0;
      try {
        size = fs.statSync(this.logFile).size;
      } catch {}
      if (size > 256 * 1024) fs.writeFileSync(this.logFile, line);
      else fs.appendFileSync(this.logFile, line);
    } catch {}
  }

  set(patch) {
    Object.assign(this.state, patch, { busy: this.busySessions.size > 0 });
    try {
      this.sendOut(this.public());
    } catch {}
    for (const fn of this.listeners) {
      try {
        fn(this.public());
      } catch {}
    }
  }

  /** Follow every state change; returns the function that stops following. */
  onState(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /**
   * At start, before the main window opens: ask the server, waiting at most `waitMs`. True when a
   * newer version was found and this app can replace itself, so the launch screen takes over, downloads it, installs
   * it and the app opens again by itself. False otherwise (no update, offline, slow server, or manual mode): the app
   * opens as usual and the normal schedule carries on. Nothing is waiting to be lost at this point: no task runs yet.
   */
  async launchCheck(waitMs = LAUNCH_WAIT_MS) {
    if (this.mode !== 'auto') return false;
    let timer;
    const late = new Promise((r) => {
      timer = this.timers.setTimeout(() => r('late'), waitMs);
    });
    const answer = await Promise.race([this.check().then(() => 'answered'), late]);
    this.timers.clearTimeout(timer);
    if (answer !== 'answered') return false;
    return ['available', 'downloading', 'ready'].includes(this.state.status) && Boolean(this.state.version);
  }

  /** The launch screen's start: download (if not already under way) and install as soon as it is in. */
  installOnLaunch() {
    this.set({ prompt: false });
    return this.download();
  }

  public() {
    // asked: Update now was pressed and the install follows the download (the pill shows progress only then).
    return { ...this.state, asked: Boolean(this.wantInstall) };
  }

  fail(e) {
    this.log('error', e);
    const asked = this.wantInstall; // read before it is cleared: Update now was pressed and the person is waiting
    this.wantInstall = false;
    // A failed scheduled check stays quiet (no note); a failure the person is waiting on is shown.
    // A download nobody asked for (fetchQuietly) that fails stays quiet too; the next check tries again.
    const seen = this.manualCheck || asked || this.state.prompt || (!this.background && ['downloading', 'ready', 'installing'].includes(this.state.status));
    this.set({ status: 'error', error: shortError(e), quiet: !seen });
  }

  /**
   * Where the app can replace itself, a new version is downloaded as soon as it is found, without asking: the window
   * then offers "Restart to update", and quitting installs it anyway (autoInstallOnAppQuit). So nobody stays on an
   * old build for long. Where it cannot (manual mode) nothing is downloaded.
   */
  fetchQuietly() {
    if (this.mode !== 'auto' || this.state.status !== 'available' || this.background) return;
    this.background = true;
    Promise.resolve()
      .then(() => this.u.downloadUpdate())
      .catch((e) => {
        if (this.state.status !== 'error') this.fail(e);
      })
      .finally(() => {
        this.background = false;
        if (this.state.status === 'available') this.fetchQuietly(); // a newer version was found meanwhile
      });
  }

  /** The window came back into use or the computer woke up: check, unless a check ran in the last 10 minutes. */
  nudge() {
    if (this.now() - (this.lastTry || 0) < NUDGE_MS) return Promise.resolve(this.public());
    return this.check();
  }

  /** Begin the schedule: one check shortly after start, then every 30 minutes. */
  start() {
    // nudge, not check: when the launch check has just asked, the first scheduled one does not ask again.
    this.first = this.timers.setTimeout(() => this.nudge(), FIRST_CHECK_MS);
    this.every = this.timers.setInterval(() => this.check(), EVERY_MS);
    if (this.first && this.first.unref) this.first.unref();
    if (this.every && this.every.unref) this.every.unref();
  }

  stop() {
    if (this.first) this.timers.clearTimeout(this.first);
    if (this.every) this.timers.clearInterval(this.every);
  }

  /** Ask the server. `manual`: the person pressed "Check for updates", so what is found opens the window. */
  async check({ manual = false } = {}) {
    if (this.state.status === 'ready') {
      // Downloaded and waiting in the pill: "Check for updates" opens the window. Quitting installs it anyway.
      if (manual && !this.state.prompt) this.set({ prompt: true });
      // Still ask the server: a version published after this one was downloaded replaces it, so the person goes
      // straight to the latest instead of installing each release in turn.
      if (this.wantInstall || this.rechecking) return this.public();
      this.lastTry = this.now();
      this.manualCheck = manual;
      this.rechecking = true;
      try {
        await this.u.checkForUpdates();
      } catch (e) {
        this.log('warn', e);
      } finally {
        this.rechecking = false;
        this.manualCheck = false;
      }
      return this.public();
    }
    if (['downloading', 'installing'].includes(this.state.status)) return this.public();
    this.lastTry = this.now();
    this.manualCheck = manual;
    try {
      const r = await this.u.checkForUpdates();
      // null: the updater is not active (an unpacked app without EXYLE_UPDATE_URL).
      if (!r && this.state.status === 'checking') this.set({ status: 'none' });
    } catch (e) {
      if (this.state.status !== 'error') this.fail(e);
    } finally {
      this.manualCheck = false;
    }
    return this.public();
  }

  /** "Update now": download, then install and restart as soon as it is complete. Manual mode opens the download page. */
  async download() {
    if (this.mode !== 'auto') {
      this.openExternal(DOWNLOAD_PAGE);
      this.set({ prompt: false });
      return this.public();
    }
    if (this.state.status === 'ready') {
      this.install();
      return this.public();
    }
    if (this.state.status === 'downloading') {
      this.wantInstall = true; // already on its way (fetchQuietly): install as soon as it is in
      this.set({});
      return this.public();
    }
    if (this.state.status !== 'available') return this.public();
    this.wantInstall = true;
    this.set({ status: 'downloading', percent: 0, error: '' });
    try {
      await this.u.downloadUpdate();
    } catch (e) {
      if (this.state.status !== 'error') this.fail(e);
    }
    return this.public();
  }

  /**
   * Installs and starts the app again (Windows: the NSIS installer with --force-run). Not silent: the installer's own
   * small progress window shows while it works. Silent, the app just vanished for 30 to 100 seconds before it came back
   * by itself, and that read as a crash.
   * Installing on quit (autoInstallOnAppQuit) stays silent.
   */
  install() {
    if (this.state.status !== 'ready') return false;
    this.wantInstall = false;
    this.set({ status: 'installing', prompt: true });
    this.log('info', `installing ${this.state.version}`);
    this.keepForRestart();
    try {
      this.u.quitAndInstall(false, true);
      return true;
    } catch (e) {
      this.dropRestart();
      this.fail(e);
      return false;
    }
  }

  /** The window's work as it is now (renderer/app.js updateSnapshot): kept in memory for keepForRestart. */
  remember(snapshot) {
    this.snapshot = cleanSnapshot(snapshot);
  }

  /**
   * Written just before the restart that installs: the window's work (remember) and the tasks the engine said were
   * running. The next start reads it once (takeResume). Never in the way of the install: a failure is only logged.
   */
  keepForRestart() {
    if (!this.resumeFile) return;
    const data = { at: this.now(), from: this.state.current, to: this.state.version, busy: [...this.busySessions].slice(0, 200), snapshot: this.snapshot };
    try {
      fs.writeFileSync(this.resumeFile, JSON.stringify(data));
    } catch (e) {
      this.log('warn', `the work could not be kept for after the update: ${e && e.message}`);
    }
  }

  dropRestart() {
    try {
      if (this.resumeFile) fs.rmSync(this.resumeFile, { force: true });
    } catch {}
  }

  /** "Later": the window closes; the pill keeps saying there is an update. */
  later() {
    this.set({ prompt: false });
    return this.public();
  }

  /** The window closed a note. */
  dismiss() {
    if (this.state.status === 'error') this.set({ status: 'idle', error: '' });
    return this.public();
  }

  /** Engine events: whether an agent task is running (installing restarts the engine). */
  noteEngineEvent(ev) {
    if (!ev || !ev.properties) return;
    const id = ev.properties.sessionID;
    if (!id) return;
    const before = this.busySessions.size;
    if (ev.type === 'session.status') {
      const type = ev.properties.status && ev.properties.status.type;
      if (type === 'busy' || type === 'retry') this.busySessions.add(id);
      else this.busySessions.delete(id);
    } else if (ev.type === 'session.idle' || ev.type === 'session.deleted') {
      this.busySessions.delete(id);
    } else return;
    // The pill's hint and the window say whether running tasks will be picked up again: sent when that changes.
    const pending = this.state.prompt || ['available', 'downloading', 'ready'].includes(this.state.status);
    if ((before > 0) !== (this.busySessions.size > 0) && pending) this.set({});
    else this.state.busy = this.busySessions.size > 0;
  }
}

const SID = /^ses_[A-Za-z0-9_-]{1,100}$/;
const DRAFT_MAX = 200_000; // characters of unsent text kept per task
/** Only what resumeAfterUpdate uses, in the shapes it expects: anything else from the window is dropped. */
function cleanSnapshot(s) {
  if (!s || typeof s !== 'object') return null;
  const id = (x) => (typeof x === 'string' && SID.test(x) ? x : '');
  const busy = (Array.isArray(s.busy) ? s.busy : []).map(id).filter(Boolean).slice(0, 200);
  const drafts = [];
  for (const d of Array.isArray(s.drafts) ? s.drafts.slice(0, 50) : []) {
    if (!Array.isArray(d) || !d[1] || typeof d[1] !== 'object') continue;
    const key = d[0] === null || d[0] === '' ? null : id(d[0]);
    if (key === '') continue;
    const text = typeof d[1].text === 'string' ? d[1].text.slice(0, DRAFT_MAX) : '';
    const files = (Array.isArray(d[1].files) ? d[1].files : [])
      .filter((f) => f && typeof f.path === 'string' && f.path.length < 4096)
      .slice(0, 50)
      .map((f) => ({
        path: f.path,
        name: String(f.name || '').slice(0, 300),
        size: Number(f.size) || 0,
        // A PDF or Office document goes as its text, kept in userData/extracted (main/index.js files:pick).
        ...(typeof f.textPath === 'string' && f.textPath.length < 4096 ? { textPath: f.textPath } : {}),
      }));
    if (text || files.length) drafts.push([key, { text, files }]);
  }
  return { computer: typeof s.computer === 'string' ? s.computer.slice(0, 200) : '', current: id(s.current), busy, drafts };
}

/**
 * What the last update restart left (Updater.keepForRestart), for the window to pick up: read once, the file is
 * removed as it is read. Nothing when there is none or it is older than 2 hours (the restart did not follow it).
 */
function takeResume(file, now = Date.now()) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try {
    fs.rmSync(file, { force: true });
  } catch {}
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const at = Number(data && data.at);
  if (!data || typeof data !== 'object' || !(at <= now + 60_000) || !(now - at < RESUME_MS)) return null;
  return { at, from: String(data.from || ''), to: String(data.to || ''), busy: (Array.isArray(data.busy) ? data.busy : []).filter((x) => typeof x === 'string' && SID.test(x)), snapshot: cleanSnapshot(data.snapshot) };
}

/**
 * Wires the updater into the app: IPC for the window and the schedule. Returns the Updater, or null when updates are
 * off in this run (the IPC still answers, so the Settings line shows the version and "not available here").
 */
function setupUpdater({ app, ipcMain, shell, send, test = '', env = process.env, autoUpdater = null }) {
  const on = updatesOn({ isPackaged: app.isPackaged, env, test });
  const resumeFile = () => path.join(app.getPath('userData'), RESUME_FILE);
  let updater = null;
  if (on) {
    try {
      const u = autoUpdater || require('electron-updater').autoUpdater;
      updater = new Updater({
        autoUpdater: u,
        currentVersion: app.getVersion(),
        env,
        send: (s) => send('update:state', s),
        openExternal: (url) => shell.openExternal(url),
        logFile: path.join(app.getPath('userData'), 'updater.log'),
        resumeFile: resumeFile(),
      });
      updater.start();
      const nudge = () => updater && updater.nudge().catch(() => {});
      if (typeof app.on === 'function') app.on('browser-window-focus', nudge);
      try {
        const { powerMonitor } = require('electron');
        if (powerMonitor && typeof powerMonitor.on === 'function') powerMonitor.on('resume', nudge);
      } catch {}
    } catch (e) {
      updater = null;
      try {
        fs.appendFileSync(path.join(app.getPath('userData'), 'updater.log'), `${new Date().toISOString()} error updater not started: ${e && e.message}\n`);
      } catch {}
    }
  }
  const off = () => ({ status: 'off', current: app.getVersion(), version: '', percent: 0, prompt: false, busy: false, error: '', quiet: true, mode: 'off' });
  ipcMain.handle('update:get', () => (updater ? updater.public() : off()));
  ipcMain.handle('update:check', () => (updater ? updater.check({ manual: true }) : off()));
  ipcMain.handle('update:download', () => (updater ? updater.download() : off()));
  ipcMain.handle('update:install', () => (updater ? (updater.install(), updater.public()) : off()));
  ipcMain.handle('update:later', () => (updater ? updater.later() : off()));
  ipcMain.handle('update:dismiss', () => (updater ? updater.dismiss() : off()));
  // The window's work, kept for an update restart, and what the last one left (answered with updates off too: an
  // update installed by quitting runs the new version, which may have updates off in a test).
  ipcMain.handle('update:remember', (_e, snapshot) => {
    if (updater) updater.remember(snapshot);
    return true;
  });
  ipcMain.handle('update:resume', () => {
    try {
      return takeResume(resumeFile());
    } catch {
      return null;
    }
  });
  return updater;
}

module.exports = { Updater, setupUpdater, installMode, updatesOn, shortError, takeResume, cleanSnapshot, FIRST_CHECK_MS, EVERY_MS, NUDGE_MS, RESUME_MS, RESUME_FILE, LAUNCH_WAIT_MS, DOWNLOAD_PAGE };
