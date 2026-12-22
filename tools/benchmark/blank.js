'use strict';
// Matching empty Chromium window. A reference for base runtime cost, not potential savings.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
app.setPath('userData', process.env.EXYLE_DATA_DIR);
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1320, height: 860, titleBarStyle: 'hidden', titleBarOverlay: { height: 52 },
    x: -32000, y: -32000, focusable: false, skipTaskbar: true, show: false,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.removeMenu();
  win.once('ready-to-show', () => win.showInactive());
  await win.loadURL('data:text/html,<html><body></body></html>');
  const marks = { loaded: Date.now() };
  const info = await win.webContents.executeJavaScript('({ userAgent: navigator.userAgent, viewport: [innerWidth,innerHeight] })');
  await sleep(2500);
  marks.idle = Date.now();
  await sleep(6000);
  marks.idleEnd = Date.now();
  fs.writeFileSync(path.join(process.env.EXYLE_SELFTEST_OUT, 'result.json'), JSON.stringify({ ok: true, marks, info }));
  app.exit(0);
});
