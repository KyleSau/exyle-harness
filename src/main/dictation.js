'use strict';
/**
 * Dictation: speech into the message box, turned into text on this computer (the window's dictation-ui.js).
 *
 * The speech model is downloaded once, at a fixed revision, and each file is checked against its checksum before
 * it is used (../dictation/models.json). It runs in a hidden window that is never shown: made on first use, closed
 * after five idle minutes or with the app window. That window's pages come from exyle-dictation://app with
 * cross-origin isolation, which lets the model use several processor threads (about three times faster than one).
 *
 *   exyle-dictation://app/host.html, /host.js, /dictation-worker.js   the hidden page and its worker (../dictation)
 *   exyle-dictation://app/runtime/<file>        the speech runtime (../dictation/runtime: transformers.js, onnxruntime)
 *   exyle-dictation://app/models/<id>/<file>    the model's files, only those listed, once they are on this computer
 *
 *   dictation:status     -> { ready, installing, got, total, bytes }
 *   dictation:install    downloads the model; 'dictation:progress' events { got, total } while it runs
 *   dictation:cancel     stops a download
 *   dictation:remove     deletes the model's files
 *   dictation:warm       loads the model in the hidden window ahead of use
 *   dictation:transcribe (Float32Array of 16 kHz samples, language) -> { text, ms }
 *
 * The sound goes from the app window to the hidden window through this process and is never sent anywhere. The only
 * address ever fetched is the model's files at huggingface.co (in a self-test, EXYLE_TEST_DICTATION_URL instead).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');

const SCHEME = 'exyle-dictation';
const PRIVILEGE = { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } };
const MODELS = require('../dictation/models.json');
const SOURCE = 'https://huggingface.co';
const DIR = path.join(__dirname, '..', 'dictation');
const PAGES = {
  '/host.html': ['host.html', 'text/html; charset=utf-8'],
  '/host.js': ['host.js', 'text/javascript; charset=utf-8'],
  '/dictation-worker.js': ['dictation-worker.js', 'text/javascript; charset=utf-8'],
};
const RUNTIME = {
  'transformers.web.min.js': 'text/javascript; charset=utf-8',
  'ort.webgpu.bundle.min.js': 'text/javascript; charset=utf-8',
  'ort-wasm-simd-threaded.asyncify.wasm': 'application/wasm',
};
/** Every answer: isolated (so the page may use threads), never cached, nothing loaded from anywhere else. */
const HEADERS = {
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-embedder-policy': 'require-corp',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy': "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
};
const STAND_IN = 'https://dictation.invalid/'; // the address the worker is given; its fetch maps it to /models/
const IDLE_MS = 5 * 60_000;
const LOAD_MS = 180_000;

/** The folder a model's files go in, under the app's data folder. */
function folderFor(userData, model) {
  return path.join(userData, 'dictation', `${model.id.split('/').pop()}-${model.revision.slice(0, 12)}`);
}

/** True when every file of the model is in its folder at its size and the download finished (ready.json). */
function isReady(dir, model) {
  try {
    if (!fs.existsSync(path.join(dir, 'ready.json'))) return false;
    return model.files.every((f) => fs.statSync(path.join(dir, ...f.name.split('/'))).size === f.size);
  } catch {
    return false;
  }
}

/** A checksum that is built while the file streams in: sha256 for large files, the git blob id for small ones. */
function checker(file) {
  if (file.sha256) return { h: crypto.createHash('sha256'), want: file.sha256 };
  const h = crypto.createHash('sha1');
  h.update(`blob ${file.size}\0`);
  return { h, want: file.git };
}

/** Download every missing file into dir, each checked; then ready.json. onBytes(got, total) as bytes arrive. */
async function download(model, dir, { source = SOURCE, fetchImpl = fetch, signal, onBytes = () => {} } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  let got = 0;
  const total = model.files.reduce((n, f) => n + f.size, 0);
  for (const file of model.files) {
    const target = path.join(dir, ...file.name.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      if (fs.statSync(target).size === file.size) {
        got += file.size;
        onBytes(got, total);
        continue;
      }
    } catch {}
    const url = `${source}/${model.id}/resolve/${model.revision}/${file.name}`;
    const res = await fetchImpl(url, { signal });
    if (!res.ok || !res.body) throw new Error(`The speech model could not be downloaded (${res.status}).`);
    const part = `${target}.part`;
    const out = fs.createWriteStream(part);
    const sum = checker(file);
    let size = 0;
    try {
      for await (const chunk of res.body) {
        const buf = Buffer.from(chunk);
        size += buf.length;
        if (size > file.size) throw new Error('The speech model download was larger than expected.');
        sum.h.update(buf);
        if (!out.write(buf)) await new Promise((r) => out.once('drain', r));
        got += buf.length;
        onBytes(got, total);
      }
      await new Promise((resolve, reject) => out.end((e) => (e ? reject(e) : resolve())));
    } catch (e) {
      out.destroy();
      fs.rmSync(part, { force: true });
      throw e;
    }
    if (size !== file.size || sum.h.digest('hex') !== sum.want) {
      fs.rmSync(part, { force: true });
      throw new Error('A speech model file did not match its checksum, so it was not kept.');
    }
    fs.renameSync(part, target);
  }
  fs.writeFileSync(path.join(dir, 'ready.json'), JSON.stringify({ id: model.id, revision: model.revision, at: new Date().toISOString() }));
}

/** Which file an exyle-dictation:// address names, with its type, or null. */
function fileFor(url, { dir, model }) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== `${SCHEME}:` || u.host !== 'app') return null;
  let p;
  try {
    p = decodeURIComponent(u.pathname);
  } catch {
    return null;
  }
  if (PAGES[p]) return { file: path.join(DIR, PAGES[p][0]), type: PAGES[p][1] };
  const run = /^\/runtime\/([^/]+)$/.exec(p);
  if (run && RUNTIME[run[1]]) return { file: path.join(DIR, 'runtime', run[1]), type: RUNTIME[run[1]] };
  const prefix = `/models/${model.id}/`;
  if (p.startsWith(prefix)) {
    const f = model.files.find((x) => x.name === p.slice(prefix.length));
    if (f) return { file: path.join(dir, ...f.name.split('/')), type: f.name.endsWith('.json') ? 'application/json' : 'application/octet-stream' };
  }
  return null;
}

/** model, source and fetchImpl are for tests: the model's list, where its files come from, and how they are fetched. */
function registerDictation({ ipcMain, protocol, app, BrowserWindow, send, getWin, test = false, fetchImpl, model: given, source: from }) {
  const model = given || MODELS[(test && process.env.EXYLE_TEST_DICTATION_MODEL) || 'small'] || MODELS.small;
  const source = from || (test && process.env.EXYLE_TEST_DICTATION_URL) || SOURCE;
  // The installer carries the model (tools/prepare-dictation.js, resources/dictation-model): used as it is, read only,
  // so dictation needs no download. Without it (a build made without the model, a test) the old download path stays.
  const own = folderFor(app.getPath('userData'), model);
  const carried = test ? '' : path.join(app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', '..'), 'dictation-model', path.basename(own));
  const dir = carried && isReady(carried, model) ? carried : own;
  const threads = Math.max(1, Math.min(8, (os.availableParallelism ? os.availableParallelism() : os.cpus().length) - 1));
  const doFetch = fetchImpl || ((url, opts) => require('electron').net.fetch(url, opts));

  protocol.handle(SCHEME, async (req) => {
    const hit = fileFor(req.url, { dir, model });
    let size = 0;
    try {
      size = hit ? fs.statSync(hit.file).size : 0;
    } catch {}
    if (!hit || !size) return new Response('Not found', { status: 404, headers: HEADERS });
    const headers = { ...HEADERS, 'content-type': hit.type, 'content-length': String(size) };
    if (req.method === 'HEAD') return new Response(null, { status: 200, headers });
    return new Response(Readable.toWeb(fs.createReadStream(hit.file)), { status: 200, headers });
  });

  // ---------- the download ----------
  let install = null; // { promise, abort, got, total }
  const status = () => ({
    ready: isReady(dir, model), installing: Boolean(install), got: install ? install.got : 0,
    total: model.bytes, bytes: model.bytes,
  });
  function startInstall() {
    if (isReady(dir, model)) return Promise.resolve();
    if (install) return install.promise;
    const abort = new AbortController();
    const job = { abort, got: 0, total: model.bytes, promise: null };
    let last = 0;
    job.promise = download(model, dir, {
      source, fetchImpl: doFetch, signal: abort.signal,
      onBytes: (got) => {
        job.got = got;
        const now = Date.now();
        if (now - last > 200 || got === model.bytes) {
          last = now;
          send('dictation:progress', { got, total: model.bytes });
        }
      },
    }).finally(() => {
      if (install === job) install = null;
    });
    install = job;
    return job.promise;
  }

  // ---------- the hidden window that runs the model ----------
  let host = null; // { win, ready: Promise, loaded: Promise|null }
  let idle = null;
  let nextId = 1;
  const pending = new Map(); // id -> { resolve, reject, timer }

  function failAll(message) {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error(message));
      pending.delete(id);
    }
  }
  function close() {
    clearTimeout(idle);
    const h = host;
    host = null;
    failAll('Dictation was closed.');
    if (h && !h.win.isDestroyed()) h.win.destroy();
  }
  function touch() {
    clearTimeout(idle);
    idle = setTimeout(close, IDLE_MS);
    if (idle.unref) idle.unref();
  }
  function openHost() {
    if (host) return host;
    const win = new BrowserWindow({
      show: false, width: 320, height: 200, focusable: false, skipTaskbar: true, paintWhenInitiallyHidden: false,
      ...(test ? { x: -32000, y: -32000 } : {}),
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload-dictation.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, spellcheck: false,
      },
    });
    win.removeMenu();
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    const ready = new Promise((resolve, reject) => {
      win.webContents.once('did-finish-load', resolve);
      win.webContents.once('did-fail-load', (_e, _code, desc) => reject(new Error(`Dictation could not start (${desc}).`)));
    });
    win.webContents.on('render-process-gone', () => close());
    win.on('closed', () => {
      if (host && host.win === win) {
        host = null;
        failAll('Dictation stopped.');
      }
    });
    host = { win, ready, loaded: null };
    win.loadURL(`${SCHEME}://app/host.html`);
    return host;
  }
  function ask(h, msg, ms) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Dictation took too long.'));
      }, ms);
      pending.set(id, { resolve, reject, timer });
      h.win.webContents.send('dictation:request', { ...msg, id });
    });
  }
  ipcMain.on('dictation:reply', (e, msg) => {
    if (!host || e.sender !== host.win.webContents || !msg || typeof msg !== 'object') return;
    if (msg.id == null && msg.type === 'error') return failAll(String(msg.message || 'Dictation stopped.'));
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.type === 'error') p.reject(new Error(String(msg.message || 'Dictation failed.')));
    else p.resolve(msg);
  });
  async function loaded() {
    if (!isReady(dir, model)) throw new Error('The speech model is not downloaded yet.');
    const h = openHost();
    touch();
    if (!h.loaded) {
      h.loaded = h.ready.then(() => ask(h, {
        type: 'load', runtime: `${SCHEME}://app/runtime/`, wasm: `${SCHEME}://app/runtime/ort-wasm-simd-threaded.asyncify.wasm`,
        host: STAND_IN, template: '{model}/', mapTo: `${SCHEME}://app/models/`, cache: false,
        model: model.id, revision: model.revision, dtype: model.dtype, threads,
      }, LOAD_MS));
      h.loaded.catch(() => {
        if (host === h) close();
      });
    }
    return h.loaded;
  }

  // ---------- the app window's requests ----------
  const fromApp = (e) => {
    const w = getWin();
    if (!w || e.sender !== w.webContents) throw new Error('Not available here.');
  };
  ipcMain.handle('dictation:status', (e) => (fromApp(e), status()));
  ipcMain.handle('dictation:install', async (e) => {
    fromApp(e);
    await startInstall();
    return status();
  });
  ipcMain.handle('dictation:cancel', (e) => {
    fromApp(e);
    if (install) install.abort.abort();
    return true;
  });
  ipcMain.handle('dictation:remove', (e) => {
    fromApp(e);
    if (install) install.abort.abort();
    close();
    if (dir === own) fs.rmSync(dir, { recursive: true, force: true }); // the installer's own copy is never removed
    return status();
  });
  ipcMain.handle('dictation:warm', async (e) => {
    fromApp(e);
    const r = await loaded();
    return { threads: r.threads };
  });
  ipcMain.handle('dictation:transcribe', async (e, audio, language) => {
    fromApp(e);
    if (!(audio instanceof Float32Array) || !audio.length) return { text: '', ms: 0 };
    await loaded();
    const h = host;
    if (!h) throw new Error('Dictation stopped.');
    touch();
    const lang = typeof language === 'string' && /^[a-z]{2,3}$/.test(language) ? language : 'en';
    const seconds = audio.length / 16000;
    const r = await ask(h, { type: 'transcribe', audio, language: lang }, 60_000 + seconds * 4000);
    touch();
    return { text: String(r.text || ''), ms: r.ms };
  });

  return { close, status, dir, model };
}

module.exports = { registerDictation, PRIVILEGE, SCHEME, MODELS, folderFor, isReady, download, fileFor, HEADERS, STAND_IN };
