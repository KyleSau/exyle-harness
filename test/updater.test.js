'use strict';
/** The updater's steps with a pretend electron-updater: ask, Later, download with progress, install and restart, errors. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Updater, setupUpdater, installMode, updatesOn, shortError, takeResume, cleanSnapshot, FIRST_CHECK_MS, EVERY_MS, NUDGE_MS, RESUME_MS, LAUNCH_WAIT_MS, DOWNLOAD_PAGE } = require('../src/main/updater');
const DAY_MS = 24 * 60 * 60 * 1000;

/** Behaves like electron-updater's autoUpdater: the server's answer is set by the test. */
class FakeAutoUpdater extends EventEmitter {
  constructor() {
    super();
    this.latest = null; // a version string the "server" offers, or null
    this.failCheck = null;
    this.failDownload = null;
    this.installs = [];
    this.feed = null;
    this.downloads = 0;
  }
  setFeedURL(o) {
    this.feed = o;
  }
  async checkForUpdates() {
    this.emit('checking-for-update');
    if (this.failCheck) {
      this.emit('error', this.failCheck);
      throw this.failCheck;
    }
    if (this.latest) {
      const info = { version: this.latest };
      this.emit('update-available', info);
      return { updateInfo: info };
    }
    this.emit('update-not-available', { version: '0.1.0' });
    return { updateInfo: { version: '0.1.0' } };
  }
  async downloadUpdate() {
    this.downloads++;
    for (const percent of [12.4, 55, 99.6]) this.emit('download-progress', { percent, transferred: percent, total: 100 });
    if (this.failDownload) {
      this.emit('error', this.failDownload);
      throw this.failDownload;
    }
    this.emit('update-downloaded', { version: this.latest });
    return ['file'];
  }
  quitAndInstall(isSilent, isForceRunAfter) {
    this.installs.push({ isSilent, isForceRunAfter });
  }
}

function make(opts = {}) {
  const fake = new FakeAutoUpdater();
  const sent = [];
  const opened = [];
  let clock = 1_000_000;
  const timers = { set: [], setTimeout: (fn, ms) => (timers.set.push(['timeout', ms, fn]), { unref() {} }), setInterval: (fn, ms) => (timers.set.push(['interval', ms, fn]), { unref() {} }), clearTimeout() {}, clearInterval() {} };
  const u = new Updater({
    autoUpdater: fake,
    currentVersion: '0.1.0',
    platform: 'win32',
    env: {},
    send: (s) => sent.push(s),
    openExternal: (url) => opened.push(url),
    now: () => clock,
    timers,
    ...opts,
  });
  return { u, fake, sent, opened, timers, tick: (ms) => (clock += ms) };
}

test('it checks 10 s after start, then every 30 minutes; quitting installs what was downloaded', () => {
  const { u, fake, timers } = make();
  assert.equal(fake.autoDownload, false, 'downloads are started by the updater itself (fetchQuietly), never by electron-updater');
  assert.equal(fake.autoInstallOnAppQuit, true);
  u.start();
  assert.deepEqual(timers.set.map(([k, ms]) => [k, ms]), [['timeout', FIRST_CHECK_MS], ['interval', EVERY_MS]]);
  assert.equal(FIRST_CHECK_MS, 10_000);
  assert.equal(EVERY_MS, 30 * 60_000);
});

test('coming back to the window or waking checks again, at most every 10 minutes', async () => {
  const { u, fake, tick } = make();
  let checks = 0;
  fake.on('checking-for-update', () => checks++);
  await u.nudge();
  assert.equal(checks, 1);
  tick(NUDGE_MS - 1);
  await u.nudge();
  assert.equal(checks, 1, 'too soon after the last check');
  tick(1);
  await u.nudge();
  assert.equal(checks, 2);
  fake.latest = '0.2.0';
  tick(NUDGE_MS);
  assert.equal((await u.nudge()).status, 'ready', 'a version found on a nudge is downloaded too');
});

test('no update: the state says so and nothing is shown', async () => {
  const { u, sent } = make();
  const s = await u.check();
  assert.equal(s.status, 'none');
  assert.equal(s.prompt, false);
  assert.ok(sent.some((x) => x.status === 'checking'));
});

test('update available -> downloaded in the background -> only the pill says so -> Update now -> install with its progress window, then the app starts again', async () => {
  const { u, fake, sent } = make();
  fake.latest = '0.2.0';
  const s = await u.check();
  assert.ok(sent.some((x) => x.status === 'available' && x.version === '0.2.0'));
  assert.ok(sent.every((x) => x.prompt === false), 'nothing opens over the person\'s work: the window never asks by itself');
  assert.equal(fake.downloads, 1, 'downloaded without waiting for a click');
  assert.equal(s.status, 'ready');
  assert.equal(s.prompt, false);
  const progress = sent.filter((x) => x.status === 'downloading').map((x) => x.percent);
  assert.deepEqual(progress, [12, 55, 100]);
  assert.equal(fake.installs.length, 0, 'nothing is installed before the person says yes or quits');
  await u.download();
  assert.equal(fake.downloads, 1, 'not downloaded twice');
  assert.deepEqual(fake.installs, [{ isSilent: false, isForceRunAfter: true }]);
  assert.equal(u.public().status, 'installing');
});

test('Update now while the background download runs installs as soon as it is in', async () => {
  const { u, fake } = make();
  let finish;
  fake.downloadUpdate = function () {
    this.downloads++;
    this.emit('download-progress', { percent: 40 });
    return new Promise((resolve) => { finish = () => { this.emit('update-downloaded', { version: this.latest }); resolve(['file']); }; });
  };
  fake.latest = '0.2.0';
  await u.check();
  await new Promise((r) => setImmediate(r));
  assert.equal(u.public().status, 'downloading');
  await u.download();
  assert.equal(fake.installs.length, 0);
  finish();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(fake.installs, [{ isSilent: false, isForceRunAfter: true }]);
});

test('Update now during a background download that then fails shows the failure', async () => {
  const { u, fake } = make();
  let breakIt;
  fake.downloadUpdate = function () {
    this.downloads++;
    this.emit('download-progress', { percent: 30 });
    return new Promise((resolve, reject) => {
      breakIt = () => {
        const e = new Error('net::ERR_CONNECTION_RESET');
        this.emit('error', e);
        reject(e);
      };
    });
  };
  fake.latest = '0.2.0';
  await u.check(); // the window is not asking: only the pill's Update now
  await new Promise((r) => setImmediate(r));
  assert.equal(u.public().status, 'downloading');
  assert.equal(u.public().prompt, false);
  await u.download();
  breakIt();
  await new Promise((r) => setImmediate(r));
  assert.equal(u.public().status, 'error');
  assert.equal(u.public().quiet, false, 'the person pressed Update now, so the failure is shown');
  assert.equal(fake.installs.length, 0);
});

test('a failed background download stays quiet and the next check tries again', async () => {
  const { u, fake, tick } = make();
  fake.latest = '0.2.0';
  fake.failDownload = new Error('net::ERR_CONNECTION_RESET');
  const s = await u.check(); // found by the schedule: nobody is waiting on this download
  await new Promise((r) => setImmediate(r));
  assert.equal(u.public().status, 'error');
  assert.equal(u.public().quiet, true);
  fake.failDownload = null;
  tick(EVERY_MS);
  await u.check();
  await new Promise((r) => setImmediate(r));
  assert.equal(u.public().status, 'ready');
  assert.ok(s);
});

test('where nothing downloads by itself: the schedule never opens the window, "Check for updates" does, Later closes it', async () => {
  const { u, fake, tick } = make({ platform: 'darwin' });
  fake.latest = '0.2.0';
  assert.equal((await u.check()).prompt, false, 'found by the schedule: only the pill says so');
  assert.equal((await u.check({ manual: true })).prompt, true, '"Check for updates" opens the window');
  assert.equal(u.later().prompt, false);
  tick(DAY_MS + 1);
  assert.equal((await u.check()).prompt, false, 'a day later still nothing opens by itself');
  fake.latest = '0.3.0';
  assert.equal((await u.check()).prompt, false, 'nor for a newer version');
  assert.equal(fake.installs.length, 0);
});

test('a downloaded update waits in the pill: the schedule never opens the window, a manual check does, quitting still installs', async () => {
  const { u, fake, tick } = make();
  fake.latest = '0.2.0';
  await u.check();
  assert.equal(u.public().status, 'ready');
  assert.equal(u.public().prompt, false);
  tick(EVERY_MS);
  assert.equal((await u.check()).prompt, false);
  assert.equal((await u.check({ manual: true })).prompt, true, '"Check for updates" opens it');
  assert.equal(u.later().prompt, false);
  tick(DAY_MS + 1);
  assert.equal((await u.check()).prompt, false, 'a day later still nothing opens by itself');
  assert.equal(fake.autoInstallOnAppQuit, true);
  assert.equal(fake.installs.length, 0);
});

test('a failed scheduled check is quiet; a failed download is shown and installs nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-upd-'));
  const logFile = path.join(dir, 'updater.log');
  const { u, fake } = make({ logFile });
  fake.failCheck = new Error('getaddrinfo ENOTFOUND exyle.ai');
  const s = await u.check();
  assert.equal(s.status, 'error');
  assert.equal(s.quiet, true, 'nobody asked: no note');
  assert.equal(s.error, 'Exyle could not reach the update server.');
  assert.match(fs.readFileSync(logFile, 'utf8'), /ENOTFOUND/);

  fake.failCheck = null;
  fake.latest = '0.2.0';
  fake.failDownload = new Error('sha512 checksum mismatch, expected abc');
  await u.check({ manual: true }); // the person pressed "Check for updates", so the download's failure is shown
  await new Promise((r) => setImmediate(r));
  const d = u.public();
  assert.equal(d.status, 'error');
  assert.equal(d.quiet, false, 'the person is waiting: shown');
  assert.match(d.error, /damaged/);
  assert.equal(fake.installs.length, 0);
  assert.equal(u.dismiss().status, 'idle');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a check while a download runs changes nothing; install before the download is refused', async () => {
  const { u, fake } = make();
  fake.downloadUpdate = function () { this.downloads++; return new Promise(() => {}); }; // never finishes
  fake.latest = '0.2.0';
  await u.check();
  assert.equal(u.install(), false);
  u.state.status = 'downloading';
  const before = fake.listenerCount('update-available');
  assert.equal((await u.check()).status, 'downloading');
  assert.equal(fake.listenerCount('update-available'), before);
});

test('a running agent task is shown in the window', async () => {
  const { u, fake } = make();
  fake.latest = '0.2.0';
  await u.check();
  u.noteEngineEvent({ type: 'session.status', properties: { sessionID: 'ses_1', status: { type: 'busy' } } });
  assert.equal(u.public().busy, true);
  u.noteEngineEvent({ type: 'session.idle', properties: { sessionID: 'ses_1' } });
  assert.equal(u.public().busy, false);
  u.noteEngineEvent({ type: 'message.updated', properties: {} });
  assert.equal(u.public().busy, false);
});

test('Update now keeps the window\'s work and the running tasks for after the restart; the next start reads it once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-resume-'));
  const resumeFile = path.join(dir, 'resume-after-update.json');
  const { u, fake } = make({ resumeFile });
  fake.latest = '0.2.0';
  await u.check();
  const drafts = [['ses_open1', { text: 'half a thought', files: [{ path: 'C:\\x\\a.txt', name: 'a.txt', size: 3 }] }], [null, { text: 'new task text', files: [] }]];
  u.remember({ computer: '', current: 'ses_open1', busy: ['ses_open1', 'ses_lkabc123'], drafts });
  u.noteEngineEvent({ type: 'session.status', properties: { sessionID: 'ses_engine2', status: { type: 'busy' } } });
  assert.equal(fs.existsSync(resumeFile), false, 'nothing is written before the restart');
  await u.download(); // downloaded already: installs and restarts
  assert.deepEqual(fake.installs, [{ isSilent: false, isForceRunAfter: true }]);
  const kept = JSON.parse(fs.readFileSync(resumeFile, 'utf8'));
  assert.deepEqual([kept.from, kept.to, kept.busy, kept.snapshot.current], ['0.1.0', '0.2.0', ['ses_engine2'], 'ses_open1']);
  const r = takeResume(resumeFile, kept.at + 5000);
  assert.deepEqual(r.busy, ['ses_engine2']);
  assert.deepEqual(r.snapshot, { computer: '', current: 'ses_open1', busy: ['ses_open1', 'ses_lkabc123'], drafts });
  assert.equal(fs.existsSync(resumeFile), false, 'read once');
  assert.equal(takeResume(resumeFile), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('what an update restart left is ignored when old or damaged; an install that fails leaves nothing behind', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-resume-'));
  const file = path.join(dir, 'r.json');
  fs.writeFileSync(file, JSON.stringify({ at: 1000, busy: ['ses_a'], snapshot: null }));
  assert.equal(takeResume(file, 1000 + RESUME_MS + 1), null, 'older than 2 hours: the restart did not follow it');
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(file, '{not json');
  assert.equal(takeResume(file, 2000), null);
  assert.equal(fs.existsSync(file), false, 'a damaged one is removed too');
  fs.writeFileSync(file, JSON.stringify({ at: 5000, busy: ['ses_a', 'not a task', 7], snapshot: { current: '../x', busy: 'ses_b', drafts: [[{}, { text: 'x' }], ['ses_c', { text: '' }]] } }));
  assert.deepEqual(takeResume(file, 6000), { at: 5000, from: '', to: '', busy: ['ses_a'], snapshot: { computer: '', current: '', busy: [], drafts: [] } });

  const { u, fake } = make({ resumeFile: file });
  fake.latest = '0.2.0';
  fake.quitAndInstall = () => {
    throw new Error('the installer could not start');
  };
  await u.check();
  u.remember({ current: 'ses_a' });
  await u.download();
  assert.equal(u.public().status, 'error');
  assert.equal(fs.existsSync(file), false, 'no restart followed: nothing is picked up later');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the window\'s work is cut down to what the next start uses', () => {
  assert.equal(cleanSnapshot('x'), null);
  const s = cleanSnapshot({ computer: 'pc1', current: 'ses_ok', busy: ['ses_ok', 'bad id'], drafts: [['ses_ok', { text: 'a'.repeat(300_000), files: [{ path: 5 }, { path: 'C:\\f.png', name: 'f.png', size: '9' }] }]], extra: 'dropped' });
  assert.deepEqual(Object.keys(s), ['computer', 'current', 'busy', 'drafts']);
  assert.deepEqual(s.busy, ['ses_ok']);
  assert.equal(s.drafts[0][1].text.length, 200_000);
  assert.deepEqual(s.drafts[0][1].files, [{ path: 'C:\\f.png', name: 'f.png', size: 9 }]);
  // A document keeps the file with its text (what is sent for it); nothing else of an attachment is kept.
  const doc = cleanSnapshot({ drafts: [[null, { text: '', files: [{ path: 'C:\\a.pdf', name: 'a.pdf', size: 5, textPath: 'C:\\x\\extracted\\1-a.pdf.txt', bytes: 'dropped' }] }]] });
  assert.deepEqual(doc.drafts, [[null, { text: '', files: [{ path: 'C:\\a.pdf', name: 'a.pdf', size: 5, textPath: 'C:\\x\\extracted\\1-a.pdf.txt' }] }]]);
});

test('macOS (unsigned) and the .deb only point to the download page; Windows and the AppImage install', async () => {
  assert.equal(installMode('win32', {}), 'auto');
  assert.equal(installMode('darwin', {}), 'manual');
  assert.equal(installMode('linux', { APPIMAGE: '/home/a/Exyle.AppImage' }), 'auto');
  assert.equal(installMode('linux', {}), 'manual');
  const { u, fake, opened } = make({ platform: 'darwin' });
  fake.latest = '0.2.0';
  await u.check();
  await u.download();
  assert.deepEqual(opened, [DOWNLOAD_PAGE]);
  assert.equal(fake.downloads, 0);
  assert.equal(fake.installs.length, 0);
});

test('on only in an installed app or with EXYLE_UPDATE_URL; never in a self-test unless it asks; EXYLE_UPDATES=off', () => {
  assert.equal(updatesOn({ isPackaged: true, env: {} }), true);
  assert.equal(updatesOn({ isPackaged: false, env: {} }), false);
  assert.equal(updatesOn({ isPackaged: false, env: { EXYLE_UPDATE_URL: 'http://127.0.0.1:1/u' } }), true);
  assert.equal(updatesOn({ isPackaged: true, env: {}, test: 'selftest.js' }), false);
  assert.equal(updatesOn({ isPackaged: true, env: { EXYLE_UPDATE_TEST: '1' }, test: 'selftest.js' }), true);
  assert.equal(updatesOn({ isPackaged: true, env: { EXYLE_UPDATES: 'off' } }), false);
  const { fake } = make({ env: { EXYLE_UPDATE_URL: 'http://127.0.0.1:9/updates/desktop/win/x64' } });
  assert.deepEqual(fake.feed, { provider: 'generic', url: 'http://127.0.0.1:9/updates/desktop/win/x64' });
  assert.equal(fake.forceDevUpdateConfig, true);
});

test('setupUpdater: IPC answers either way; off means no updater and a plain state', async () => {
  const handlers = new Map();
  const ipcMain = { handle: (name, fn) => handlers.set(name, fn) };
  const app = { isPackaged: false, getVersion: () => '0.1.0', getPath: () => os.tmpdir() };
  const r = setupUpdater({ app, ipcMain, shell: {}, send: () => {}, env: {} });
  assert.equal(r, null);
  for (const n of ['update:get', 'update:check', 'update:download', 'update:install', 'update:later', 'update:dismiss']) assert.ok(handlers.has(n), n);
  assert.equal((await handlers.get('update:check')()).status, 'off');

  handlers.clear();
  const fake = new FakeAutoUpdater();
  fake.latest = '0.2.0';
  const states = [];
  const on = setupUpdater({ app: { ...app, isPackaged: true }, ipcMain, shell: {}, send: (ch, s) => states.push([ch, s.status]), env: {}, autoUpdater: fake });
  on.stop();
  // Downloaded at once only where the app can replace itself (Windows, the AppImage, macOS once signed); elsewhere the
  // update is found and the window points to the download page.
  const found = installMode(process.platform, {}) === 'auto' ? 'ready' : 'available';
  assert.equal((await handlers.get('update:check')()).status, found, 'found, and downloaded where the app can replace itself');
  assert.ok(states.every(([ch]) => ch === 'update:state'));
});

test('short errors for people', () => {
  assert.match(shortError(new Error('net::ERR_INTERNET_DISCONNECTED')), /could not reach/);
  assert.match(shortError(new Error('HttpError: 404 Not Found')), /No update information/);
  assert.match(shortError(new Error('Code signature at URL did not pass validation')), /verified/);
  assert.match(shortError('boom'), /try again later/);
});

test('a version published after one was downloaded replaces it: the person goes straight to the latest', async () => {
  const { u, fake, sent } = make();
  fake.latest = '0.1.6';
  assert.equal((await u.check()).status, 'ready');
  assert.equal(u.public().version, '0.1.6');
  fake.latest = '0.1.7'; // published while 0.1.6 waits in the pill
  await u.check();
  await new Promise((r) => setImmediate(r)); // the quiet download finishes a tick later
  const s = u.public();
  assert.equal(s.status, 'ready');
  assert.equal(s.version, '0.1.7', 'the newer one is downloaded in place of the waiting one');
  assert.equal(fake.downloads, 2);
  assert.equal(s.prompt, false, 'found by the schedule: still only the pill');
  await u.download();
  assert.equal(fake.installs.length, 1, 'Update now installs 0.1.7');
  assert.ok(!sent.some((x) => x.status === 'none'), 'never flips to "up to date" on the way');
});

test('rechecking while a download waits: no newer version, or a failed check, keeps "Restart to update"', async () => {
  const { u, fake, sent } = make();
  fake.latest = '0.1.6';
  await u.check();
  const before = sent.length;
  assert.equal((await u.check()).status, 'ready', 'the same version again changes nothing');
  assert.equal(fake.downloads, 1, 'not downloaded twice');
  assert.ok(sent.slice(before).every((x) => x.status === 'ready'), 'the pill never shows "checking" over the waiting update');
  fake.failCheck = new Error('offline');
  const s = await u.check();
  assert.equal(s.status, 'ready');
  assert.equal(s.error, '');
  fake.failCheck = null;
  const m = await u.check({ manual: true });
  assert.equal(m.status, 'ready');
  assert.equal(m.prompt, true, '"Check for updates" still opens the window on the waiting version');
});

test('at start a waiting update takes over: launchCheck says so, installOnLaunch downloads and installs it', async () => {
  const { u, fake, sent } = make();
  const seen = [];
  const stop = u.onState((s) => seen.push(s.status));
  fake.latest = '0.2.0';
  assert.equal(await u.launchCheck(), true);
  await u.installOnLaunch();
  assert.deepEqual(fake.installs, [{ isSilent: false, isForceRunAfter: true }], 'installed with the installer\'s own progress window, and the app opens again by itself');
  assert.equal(fake.downloads, 1, 'not downloaded twice');
  assert.ok(seen.includes('downloading') && seen.includes('installing'), 'the launch screen follows the state');
  stop();
  const before = seen.length;
  u.set({});
  assert.equal(seen.length, before, 'a stopped listener hears nothing more');
});

test('at start with nothing new, offline, or a slow server, the app opens as usual', async () => {
  {
    const { u } = make();
    assert.equal(await u.launchCheck(), false, 'no update');
  }
  {
    const { u, fake } = make();
    fake.failCheck = new Error('net::ERR_INTERNET_DISCONNECTED');
    assert.equal(await u.launchCheck(), false, 'offline');
    assert.equal(u.public().quiet, true, 'and no note about it');
  }
  {
    const { u, fake, timers } = make();
    fake.checkForUpdates = () => new Promise(() => {}); // never answers
    const p = u.launchCheck();
    const t = timers.set.find(([k, ms]) => k === 'timeout' && ms === LAUNCH_WAIT_MS);
    assert.ok(t, `waits at most ${LAUNCH_WAIT_MS} ms`);
    t[2]();
    assert.equal(await p, false, 'slow server');
  }
  {
    const { u, fake } = make({ platform: 'darwin' });
    fake.latest = '0.2.0';
    assert.equal(await u.launchCheck(), false, 'where the app cannot replace itself (unsigned macOS) it opens as usual');
  }
});

test('after the launch check the first scheduled check does not ask again', async () => {
  const { u, fake, timers } = make();
  let checks = 0;
  fake.on('checking-for-update', () => checks++);
  await u.launchCheck();
  u.start();
  const first = timers.set.find(([k, ms]) => k === 'timeout' && ms === FIRST_CHECK_MS);
  await first[2]();
  assert.equal(checks, 1);
});
