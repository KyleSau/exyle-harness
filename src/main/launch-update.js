'use strict';
/**
 * The launch screen.
 *
 * When the app starts and updater.launchCheck() finds a newer version, this window opens instead of the main one:
 * the logo animates, "Exyle is updating", a progress bar, Quit. The update downloads, installs silently and the app
 * opens again by itself (quitAndInstall with --force-run). If the download fails, or makes no progress for a while,
 * the screen offers "Try again" and "Open Exyle" (this version), so nobody is ever locked out.
 */
const path = require('node:path');

/** No download progress for this long: offer to open this version instead. */
const STALL_MS = 45_000;

/**
 * @param {object} o
 * @param {typeof import('electron').BrowserWindow} o.BrowserWindow
 * @param {object} o.ipcMain
 * @param {object} o.app
 * @param {import('./updater').Updater} o.updater
 * @param {object} o.chrome windowChrome() for this platform
 * @param {boolean} o.quiet started at sign-in: show without taking focus
 * @param {() => void} o.onContinue opens the main window (this version) and starts the engine
 * @returns {import('electron').BrowserWindow}
 */
function showLaunchUpdate({ BrowserWindow, ipcMain, app, updater, chrome = {}, quiet = false, onContinue, timers = globalThis }) {
  const win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 520,
    minHeight: 420,
    backgroundColor: '#0b0c14',
    title: 'Exyle',
    icon: path.join(__dirname, '..', '..', 'build', 'icon.png'),
    ...chrome,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'launch-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.removeMenu();
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  let done = false;
  let lastPercent = -1;
  let lastMove = Date.now();
  const push = (s) => {
    if (s.percent !== lastPercent) {
      lastPercent = s.percent;
      lastMove = Date.now();
    }
    const stalled = s.status === 'downloading' && Date.now() - lastMove > STALL_MS;
    if (!win.isDestroyed()) win.webContents.send('launch:state', { ...s, stalled });
  };
  const stop = updater.onState(push);
  // A stall shows even when no event arrives.
  const tick = timers.setInterval(() => push(updater.public()), 5000);

  const finish = () => {
    if (done) return;
    done = true;
    stop();
    timers.clearInterval(tick);
    for (const ch of ['launch:get', 'launch:retry', 'launch:continue', 'launch:quit']) ipcMain.removeHandler(ch);
  };

  ipcMain.handle('launch:get', () => ({ ...updater.public(), stalled: false }));
  ipcMain.handle('launch:retry', async () => {
    lastMove = Date.now();
    if (updater.public().status === 'error') await updater.check({ manual: true });
    return updater.installOnLaunch();
  });
  ipcMain.handle('launch:continue', () => {
    finish();
    onContinue(); // the main window opens before this one closes, so the app does not quit in between
    if (!win.isDestroyed()) win.close();
    return true;
  });
  ipcMain.handle('launch:quit', () => {
    finish();
    app.quit();
    return true;
  });
  win.on('closed', () => {
    if (!done) {
      // Closed with the window's X while updating: same as Quit. A finished download still installs on quit.
      finish();
      app.quit();
    }
  });

  win.loadFile(path.join(__dirname, '..', 'renderer', 'launch-update.html'));
  win.once('ready-to-show', () => (quiet ? win.showInactive() : win.show()));
  updater.installOnLaunch().catch(() => {});
  return win;
}

module.exports = { showLaunchUpdate, STALL_MS };
