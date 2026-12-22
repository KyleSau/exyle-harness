// Open pages in the computer's own Chrome or Edge, headless, and return the page as its scripts left it.
//
// One browser is started on first use, shared by every page, and closed after a short idle time. Each page gets its
// own context, so no cookies pass between them. The browser is driven over a pipe (no open port), and it closes by
// itself when this process ends, because the pipe closes. No dependencies.

import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PREFIX = 'exyle-reader-';
const IDLE_MS = 30000;
const MAX_PAGES = 3; // pages open at once
// Pictures, films and fonts add nothing to the text and are most of a page's weight.
const NOT_NEEDED = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'mp4', 'webm', 'mov', 'm3u8', 'mp3', 'woff', 'woff2', 'ttf', 'otf']
  .flatMap((x) => [`*.${x}`, `*.${x}?*`]);

let shared = null;

function removeFolder(dir, tries = 1) {
  for (let i = 0; i < tries; i++) {
    try { rmSync(dir, { recursive: true, force: true }); return; } catch { /* Windows: Chrome still holds a file */ }
    if (i + 1 < tries) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); } catch { /* go on */ } }
  }
}

/** Remove profile folders that a killed process left behind more than a day ago. */
function sweep() {
  try {
    for (const name of readdirSync(tmpdir())) {
      if (!name.startsWith(PREFIX)) continue;
      const dir = join(tmpdir(), name);
      try { if (Date.now() - statSync(dir).mtimeMs > 86400000) removeFolder(dir); } catch { /* gone already */ }
    }
  } catch { /* no temp folder to look in */ }
}

class Browser {
  constructor(chromePath, extraArgs) {
    this.chromePath = chromePath;
    this.open = 0;
    this.queue = [];
    this.pending = new Map();
    this.sessions = new Map();
    this.nextId = 1;
    this.closed = false;
    sweep();
    this.profile = mkdtempSync(join(tmpdir(), PREFIX));
    this.child = spawn(chromePath, [
      '--headless=new', '--remote-debugging-pipe', '--user-data-dir=' + this.profile, '--no-first-run', '--no-default-browser-check',
      '--disable-gpu', '--disable-extensions', '--disable-sync', '--disable-background-networking', '--disable-component-update',
      '--disable-default-apps', '--mute-audio', '--hide-scrollbars', '--window-size=1366,1800', ...extraArgs, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true });
    const [, , , input, output] = this.child.stdio;
    this.input = input;
    let parts = [];
    output.on('data', (chunk) => {
      let from = 0;
      for (let at = chunk.indexOf(0); at >= 0; at = chunk.indexOf(0, from)) {
        parts.push(chunk.subarray(from, at));
        const text = Buffer.concat(parts).toString('utf8');
        parts = [];
        from = at + 1;
        try { this.receive(JSON.parse(text)); } catch { /* not a message */ }
      }
      if (from < chunk.length) parts.push(chunk.subarray(from));
    });
    const gone = (why) => this.end(new Error('the browser closed' + (why ? ': ' + why : '')));
    this.child.on('error', (e) => gone(e.message));
    this.child.on('exit', (code) => gone(code ? 'code ' + code : ''));
    input.on('error', () => gone('pipe'));
    output.on('error', () => gone('pipe'));
    // Nothing here keeps the process alive: a page being read holds its own timer.
    this.child.unref();
    input.unref?.();
    output.unref?.();
    this.onExit = () => { try { this.child.kill('SIGKILL'); } catch { /* ended */ } removeFolder(this.profile, 15); };
    process.once('exit', this.onExit);
  }

  receive(message) {
    if (message.id) {
      const waiting = this.pending.get(message.id);
      if (!waiting) return;
      this.pending.delete(message.id);
      if (message.error) waiting.reject(new Error(message.error.message));
      else waiting.resolve(message.result);
    } else if (message.sessionId) {
      this.sessions.get(message.sessionId)?.(message.method, message.params);
    }
  }

  send(method, params = {}, sessionId) {
    if (this.closed) return Promise.reject(new Error('the browser closed'));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.input.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    });
  }

  end(error) {
    if (this.closed) return;
    this.closed = true;
    if (shared === this) shared = null;
    clearTimeout(this.idle);
    for (const w of this.pending.values()) w.reject(error);
    this.pending.clear();
    process.removeListener('exit', this.onExit);
    const clean = (left) => { removeFolder(this.profile); try { statSync(this.profile); if (left) setTimeout(clean, 500, left - 1).unref(); } catch { /* removed */ } };
    clean(10);
  }

  async close() {
    if (this.closed) return;
    const exited = new Promise((r) => { this.child.once('exit', r); });
    const timer = setTimeout(() => { try { this.child.kill('SIGKILL'); } catch { /* ended */ } }, 3000);
    this.send('Browser.close').catch(() => {});
    await exited;
    clearTimeout(timer);
  }

  async turn() {
    clearTimeout(this.idle);
    if (this.open >= MAX_PAGES) await new Promise((r) => { this.queue.push(r); });
    else this.open++;
  }

  done() {
    const next = this.queue.shift();
    if (next) { next(); return; }
    this.open--;
    if (!this.open && !this.closed) { this.idle = setTimeout(() => this.close().catch(() => {}), IDLE_MS); this.idle.unref(); }
  }
}

/** Runs in the page: how far along it is. */
const PROGRESS = '(() => ({ ready: document.readyState, size: (document.body ? document.body.innerText : "").replace(/\\s+/g, "").length, height: document.documentElement ? document.documentElement.scrollHeight : 0 }))()';
/** Runs in the page: its markup, with the contents of open shadow roots and same-site frames, which outerHTML leaves out. */
const MARKUP = `(() => {
  const roots = [];
  const look = (node) => { for (const el of node.querySelectorAll('*')) if (el.shadowRoot) { roots.push(el.shadowRoot); look(el.shadowRoot); } };
  look(document);
  let html = roots.length && document.documentElement.getHTML ? '<html>' + document.documentElement.getHTML({ shadowRoots: roots }) + '</html>' : document.documentElement.outerHTML;
  const frames = [];
  for (const f of document.querySelectorAll('iframe')) {
    try { const b = f.contentDocument && f.contentDocument.body; if (b && b.innerText.trim().length > 200) frames.push('<section>' + b.innerHTML + '</section>'); } catch (e) { /* another site's frame */ }
  }
  if (frames.length) html = html.replace(/<\\/body>(?![\\s\\S]*<\\/body>)/i, () => frames.join('') + '</body>');
  return { html, url: location.href };
})()`;

/**
 * Open `url` and wait until its text stops changing, then return { html, finalUrl, status, contentType }.
 *   timeoutMs   the most time for everything; past it, what the page has by then is returned if it is anything
 *   settleMs    how long the text must stay the same
 */
export async function renderMarkup(url, { chromePath, timeoutMs = 25000, settleMs = 600, extraArgs = [] } = {}) {
  if (!shared || shared.closed || shared.chromePath !== chromePath) shared = new Browser(chromePath, extraArgs);
  const browser = shared;
  await browser.turn();
  const started = Date.now();
  const leftMs = () => timeoutMs - (Date.now() - started);
  let context;
  let session;
  let hold; // keeps the process alive while this page is read, and ends the wait if the browser stops answering
  try {
    const read = (async () => {
      context = (await browser.send('Target.createBrowserContext', { disposeOnDetach: true })).browserContextId;
      const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId: context });
      session = (await browser.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
      const send = (method, params) => browser.send(method, params, session);
      let main = null;
      let frame = null;
      const busy = new Set();
      browser.sessions.set(session, (method, p) => {
        if (method === 'Network.requestWillBeSent') { if (p.type !== 'EventSource' && p.type !== 'WebSocket' && p.type !== 'Ping') busy.add(p.requestId); }
        else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') busy.delete(p.requestId);
        else if (method === 'Network.responseReceived') { if (p.type === 'Document' && (!frame || p.frameId === frame)) main = p.response; }
        else if (method === 'Page.javascriptDialogOpening') send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
      });
      await Promise.all([
        send('Page.enable'), send('Network.enable'), send('Network.setBlockedURLs', { urls: NOT_NEEDED }),
        browser.send('Browser.setDownloadBehavior', { behavior: 'deny', browserContextId: context }).catch(() => {}),
      ]);
      const nav = await send('Page.navigate', { url });
      frame = nav.frameId;
      if (nav.errorText) throw new Error('the browser could not open the page: ' + nav.errorText);

      const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true })).result?.value;
      let last = -1;
      let since = Date.now();
      let scrolled = false;
      while (leftMs() > 1500) {
        await new Promise((r) => { setTimeout(r, 120); });
        let now;
        try { now = await evaluate(PROGRESS); } catch { since = Date.now(); continue; } // the page is moving to another address
        if (!now) continue;
        if (now.size !== last) { last = now.size; since = Date.now(); }
        const quiet = Date.now() - since;
        const loaded = now.ready === 'complete' || (now.ready === 'interactive' && quiet > 3000);
        if (!loaded || quiet < settleMs) continue;
        // Little text yet and requests still running: the page is probably still asking for its content.
        if (busy.size > 0 && quiet < (now.size < 500 ? 6000 : 1500)) continue;
        if (now.size < 200 && quiet < 2500) continue;
        if (!scrolled && now.height > 2000) { // parts that load when they come into view
          scrolled = true;
          await evaluate('window.scrollTo(0, document.documentElement.scrollHeight)').catch(() => {});
          since = Date.now() - settleMs + 250;
          continue;
        }
        break;
      }
      const page = await evaluate(MARKUP);
      if (!page || !page.html) throw new Error('the browser returned an empty page');
      return { html: page.html, finalUrl: page.url, status: main ? main.status : 200, contentType: main ? main.mimeType : 'text/html' };
    })();
    const limit = new Promise((_, reject) => { hold = setTimeout(() => reject(new Error('timed out after ' + timeoutMs + 'ms')), timeoutMs); });
    read.catch(() => {});
    return await Promise.race([read, limit]);
  } finally {
    clearTimeout(hold);
    if (session) browser.sessions.delete(session);
    if (context) browser.send('Target.disposeBrowserContext', { browserContextId: context }).catch(() => {});
    browser.done();
  }
}

/** Close the shared browser now. It also closes by itself after a short idle time and when the process ends. */
export async function closeBrowser() {
  if (shared) await shared.close();
}
