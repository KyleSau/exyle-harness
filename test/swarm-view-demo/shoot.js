'use strict';
/*
 * Electron main script: renders the Swarm viewer demo off-screen and saves PNGs. Never shows a window: every
 * BrowserWindow is show:false with offscreen rendering, in its own temp profile. Started by run-shots.js.
 *
 *   SWV_JOBS  JSON [{ scene, theme, w, h, file, wait?, still?, live?, frames?, every?, script? }]
 *   SWV_DATA  a new temp folder for the profile (made by the launcher)
 */
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const data = process.env.SWV_DATA;
if (!data || !fs.existsSync(data)) {
  console.error('SWV_DATA must name an existing temp folder');
  process.exit(2);
}
app.setPath('userData', path.join(data, 'profile'));
app.setPath('crashDumps', path.join(data, 'crash'));
app.disableHardwareAcceleration();

const jobs = JSON.parse(process.env.SWV_JOBS || '[]');
const page = path.join(__dirname, 'index.html');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(wc, expr, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await wc.executeJavaScript(expr).catch(() => false)) return true;
    await sleep(60);
  }
  return false;
}

app.whenReady().then(async () => {
  let failures = 0;
  const wins = new Map();
  for (const job of jobs) {
    const key = `${job.w}x${job.h}`;
    let win = wins.get(key);
    if (!win) {
      win = new BrowserWindow({
        show: false, width: job.w, height: job.h, useContentSize: true, paintWhenInitiallyHidden: true,
        webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, backgroundThrottling: false, spellcheck: false },
      });
      win.webContents.setFrameRate(30);
      win.webContents.on('console-message', (e, level, message) => {
        const lvl = typeof e === 'object' && e && 'level' in e ? e.level : level;
        const msg = typeof e === 'object' && e && 'message' in e ? e.message : message;
        if (lvl === 'error' || lvl === 'warning' || lvl >= 2) console.log(`[page ${lvl}] ${msg}`);
      });
      win.webContents.on('render-process-gone', (_e, d) => console.log('[renderer gone]', JSON.stringify(d)));
      wins.set(key, win);
    }
    const query = { scene: job.scene, theme: job.theme };
    if (job.view) query.view = job.view;
    if (job.still) query.still = '1';
    if (job.live) query.live = '1';
    try {
      await win.loadFile(page, { query });
      if (!(await until(win.webContents, 'window.__demoReady === true'))) throw new Error('the demo did not get ready');
      const vis = await win.webContents.executeJavaScript('document.visibilityState');
      if (vis !== 'visible') console.log(`[note] visibilityState is ${vis}`);
      if (job.script) await win.webContents.executeJavaScript(job.script);
      await sleep(job.wait || 1100);
      const frames = job.frames || 1;
      for (let i = 0; i < frames; i++) {
        const img = await win.webContents.capturePage();
        const file = frames > 1 ? job.file.replace(/\.png$/, `-${String(i + 1).padStart(2, '0')}.png`) : job.file;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, img.toPNG());
        if (i < frames - 1) await sleep(job.every || 250);
      }
      let failed = 0;
      if (job.probe) {
        const said = await win.webContents.executeJavaScript(job.probe);
        console.log(`[probe ${job.scene}] ${said}`);
        // A probe that answers { fail: [...] } fails the job when the list is not empty.
        try {
          const r = JSON.parse(said);
          failed = r && Array.isArray(r.fail) ? r.fail.length : 0;
        } catch {}
      }
      if (failed) {
        failures++;
        console.log(`FAIL ${path.basename(job.file)}: ${failed} check(s) failed`);
      } else console.log(`ok ${path.basename(job.file)}`);
    } catch (e) {
      failures++;
      console.log(`FAIL ${path.basename(job.file)}: ${e.message}`);
    }
  }
  for (const w of wins.values()) w.destroy();
  app.exit(failures ? 1 : 0);
});
