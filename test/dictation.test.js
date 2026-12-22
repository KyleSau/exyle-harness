'use strict';
// Dictation's main-process side (src/main/dictation.js): the model list, the download and its checks, the
// exyle-dictation:// address and the requests the app window may make. The hidden window that runs the model is
// checked by run-dictation-selftest.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const d = require('../src/main/dictation');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-dictation-'));
const REV = 'a'.repeat(40);

/** A stand-in model of a few small files, checked the way models.json checks the real ones (sha256 or git blob id). */
function modelOf(contents) {
  const files = Object.entries(contents).map(([name, body], i) => {
    const buf = Buffer.from(body);
    const f = { name, size: buf.length };
    if (i % 2) f.sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    else f.git = crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
    return f;
  });
  return { id: 'test/model', revision: REV, dtype: 'q8', bytes: files.reduce((n, f) => n + f.size, 0), files };
}

const CONTENTS = {
  'config.json': '{"model_type":"whisper"}',
  'tokenizer.json': '{"version":"1.0"}',
  'onnx/encoder_model_quantized.onnx': Buffer.alloc(70000, 7),
};

/** A model host on this computer, laid out as huggingface.co: /<id>/resolve/<revision>/<file>. */
async function host(contents, change = {}) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    const m = /^\/test\/model\/resolve\/([0-9a-f]{40})\/(.+)$/.exec(req.url);
    const name = m && m[2];
    const body = name in change ? change[name] : name && contents[name];
    if (!body || m[1] !== REV) {
      res.writeHead(404);
      return res.end();
    }
    const buf = Buffer.from(body);
    res.writeHead(200, { 'content-length': buf.length });
    res.end(buf);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { hits, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

test('the model list pins a revision and a checksum for every file', () => {
  for (const key of ['small', 'base']) {
    const m = d.MODELS[key];
    assert.match(m.id, /^onnx-community\/whisper-(small|base)$/);
    assert.match(m.revision, /^[0-9a-f]{40}$/);
    assert.equal(m.dtype, 'q8');
    assert.equal(m.files.length, 7);
    assert.equal(m.files.reduce((n, f) => n + f.size, 0), m.bytes);
    for (const f of m.files) {
      assert.ok(/^[\w.-]+(\/[\w.-]+)?$/.test(f.name) && !f.name.includes('..'), f.name);
      assert.ok(/^[0-9a-f]{64}$/.test(f.sha256 || '') || /^[0-9a-f]{40}$/.test(f.git || ''), f.name);
    }
  }
  assert.ok(d.MODELS.small.bytes < 300e6 && d.MODELS.base.bytes < 100e6, 'the sizes the app tells people about');
});

test('each model has its own folder, named by its revision', () => {
  const dir = d.folderFor('/data', d.MODELS.small);
  assert.equal(dir, path.join('/data', 'dictation', `whisper-small-${d.MODELS.small.revision.slice(0, 12)}`));
  assert.notEqual(dir, d.folderFor('/data', d.MODELS.base));
});

test('the dictation address serves only its pages, the runtime and the listed model files', () => {
  const model = d.MODELS.base;
  const dir = path.join(os.tmpdir(), 'exyle-dictation-model');
  const at = (p) => d.fileFor(`exyle-dictation://app${p}`, { dir, model });
  assert.equal(at('/host.html').type, 'text/html; charset=utf-8');
  assert.ok(at('/host.html').file.endsWith(path.join('dictation', 'host.html')));
  assert.ok(at('/host.js') && at('/dictation-worker.js'));
  assert.equal(at('/runtime/ort-wasm-simd-threaded.asyncify.wasm').type, 'application/wasm');
  assert.ok(at('/runtime/transformers.web.min.js') && at('/runtime/ort.webgpu.bundle.min.js'));
  assert.equal(at(`/models/${model.id}/onnx/encoder_model_quantized.onnx`).file, path.join(dir, 'onnx', 'encoder_model_quantized.onnx'));
  assert.equal(at(`/models/${model.id}/config.json`).type, 'application/json');
  for (const bad of [
    '/', '/models.json', '/preload-dictation.js', '/runtime/LICENSE.transformers.txt', '/runtime/SOURCES.txt',
    '/runtime/..%2fhost.js', '/runtime/%2e%2e%2f%2e%2e%2fmain%2fdictation.js', `/models/${model.id}/ready.json`,
    `/models/${model.id}/onnx%2F..%2F..%2F..%2Fsecret`, `/models/${model.id}/onnx/../../secret`, '/models/other/model/config.json',
  ]) assert.equal(at(bad), null, bad);
  assert.equal(d.fileFor('exyle-dictation://elsewhere/host.html', { dir, model }), null);
  assert.equal(d.fileFor('exyle-media://app/host.html', { dir, model }), null);
  assert.equal(d.fileFor('not an address', { dir, model }), null);
});

test('every answer is isolated, never cached, and lets the page reach nothing else', () => {
  assert.equal(d.HEADERS['cross-origin-opener-policy'], 'same-origin');
  assert.equal(d.HEADERS['cross-origin-embedder-policy'], 'require-corp');
  assert.equal(d.HEADERS['cross-origin-resource-policy'], 'same-origin');
  assert.equal(d.HEADERS['cache-control'], 'no-store');
  const csp = d.HEADERS['content-security-policy'];
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /connect-src 'self';/);
  assert.doesNotMatch(csp, /https?:|\*/);
  assert.equal(new URL(d.STAND_IN).hostname.endsWith('.invalid'), true, 'the stand-in address can never be a real one');
});

test('a download checks every file, then marks the model ready; a second one fetches nothing', async () => {
  const model = modelOf(CONTENTS);
  const h = await host(CONTENTS);
  const dir = path.join(tmp(), 'm');
  try {
    const seen = [];
    await d.download(model, dir, { source: h.url, onBytes: (got, total) => seen.push([got, total]) });
    for (const [name, body] of Object.entries(CONTENTS)) assert.deepEqual(fs.readFileSync(path.join(dir, ...name.split('/'))), Buffer.from(body));
    assert.ok(d.isReady(dir, model));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'ready.json'), 'utf8')).revision, REV);
    assert.deepEqual(seen.at(-1), [model.bytes, model.bytes]);
    assert.equal(h.hits.length, 3);
    await d.download(model, dir, { source: h.url });
    assert.equal(h.hits.length, 3, 'files already here are not fetched again');
    fs.writeFileSync(path.join(dir, 'config.json'), '{}');
    assert.equal(d.isReady(dir, model), false, 'a file of another size is not ready');
  } finally {
    await h.close();
  }
});

test('a file that does not match its checksum is not kept', async () => {
  const model = modelOf(CONTENTS);
  const swapped = Buffer.alloc(70000, 8); // the same size, other bytes
  const h = await host(CONTENTS, { 'onnx/encoder_model_quantized.onnx': swapped });
  const dir = path.join(tmp(), 'm');
  try {
    await assert.rejects(() => d.download(model, dir, { source: h.url }), /did not match its checksum/);
    assert.equal(fs.existsSync(path.join(dir, 'onnx', 'encoder_model_quantized.onnx')), false);
    assert.equal(fs.existsSync(path.join(dir, 'onnx', 'encoder_model_quantized.onnx.part')), false);
    assert.equal(fs.existsSync(path.join(dir, 'ready.json')), false);
    assert.equal(d.isReady(dir, model), false);
  } finally {
    await h.close();
  }
});

test('a file larger than listed, or a missing one, stops the download', async () => {
  const model = modelOf(CONTENTS);
  const big = await host(CONTENTS, { 'tokenizer.json': '{"version":"1.0","more":"than listed"}' });
  const gone = await host(CONTENTS, { 'config.json': '' });
  try {
    await assert.rejects(() => d.download(model, path.join(tmp(), 'm'), { source: big.url }), /larger than expected/);
    await assert.rejects(() => d.download(model, path.join(tmp(), 'm'), { source: gone.url }), /could not be downloaded \(404\)/);
  } finally {
    await big.close();
    await gone.close();
  }
});

/** registerDictation with stand-ins for Electron: the requests, the address and the app window. */
async function registered(model, source) {
  const handlers = {};
  const listeners = {};
  const sent = [];
  let scheme = null;
  const userData = tmp();
  const appWin = { webContents: { id: 1 } };
  const api = d.registerDictation({
    ipcMain: { handle: (ch, fn) => (handlers[ch] = fn), on: (ch, fn) => (listeners[ch] = fn) },
    protocol: { handle: (name, fn) => (scheme = { name, fn }) },
    app: { getPath: () => userData },
    BrowserWindow: function BrowserWindow() {
      throw new Error('no window in this test');
    },
    send: (channel, payload) => sent.push([channel, payload]),
    getWin: () => appWin,
    fetchImpl: fetch, // the app uses Electron's own (net.fetch)
    model,
    source,
  });
  const call = (ch, ...args) => handlers[ch]({ sender: appWin.webContents }, ...args);
  const fetchUrl = (url, method = 'GET') => scheme.fn({ url, method });
  return { api, handlers, listeners, sent, scheme, call, fetchUrl, appWin };
}

test('only the app window may ask; it installs the model, then the address serves its files', async () => {
  const model = modelOf(CONTENTS);
  const h = await host(CONTENTS);
  try {
    const r = await registered(model, h.url);
    assert.equal(r.scheme.name, 'exyle-dictation');
    for (const ch of ['dictation:status', 'dictation:install', 'dictation:cancel', 'dictation:remove', 'dictation:warm', 'dictation:transcribe']) {
      assert.equal(typeof r.handlers[ch], 'function', ch);
      // Some answer at once, some later: either way another window is refused.
      await assert.rejects(async () => r.handlers[ch]({ sender: { id: 2 } }, new Float32Array(16000), 'en'), /Not available here/, ch);
    }
    assert.deepEqual(r.call('dictation:status'), { ready: false, installing: false, got: 0, total: model.bytes, bytes: model.bytes });
    assert.equal((await r.fetchUrl('exyle-dictation://app/models/test/model/config.json')).status, 404, 'nothing before the download');
    await assert.rejects(() => r.call('dictation:warm'), /not downloaded yet/);

    const after = await r.call('dictation:install');
    assert.equal(after.ready, true);
    assert.deepEqual(r.sent.at(-1), ['dictation:progress', { got: model.bytes, total: model.bytes }]);

    const res = await r.fetchUrl('exyle-dictation://app/models/test/model/onnx/encoder_model_quantized.onnx');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-length'), '70000');
    assert.equal(res.headers.get('cross-origin-embedder-policy'), 'require-corp');
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), Buffer.from(CONTENTS['onnx/encoder_model_quantized.onnx']));
    const head = await r.fetchUrl('exyle-dictation://app/models/test/model/config.json', 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.body, null);
    assert.equal(head.headers.get('content-type'), 'application/json');
    const page = await r.fetchUrl('exyle-dictation://app/host.html');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /host\.js/);
    const wasm = await r.fetchUrl('exyle-dictation://app/runtime/ort-wasm-simd-threaded.asyncify.wasm', 'HEAD');
    assert.equal(wasm.headers.get('content-type'), 'application/wasm');
    assert.ok(Number(wasm.headers.get('content-length')) > 1e6);
    assert.equal((await r.fetchUrl('exyle-dictation://app/models/test/model/ready.json')).status, 404);

    assert.deepEqual(await r.call('dictation:transcribe', 'not sound', 'en'), { text: '', ms: 0 });
    assert.deepEqual(await r.call('dictation:transcribe', new Float32Array(0), 'en'), { text: '', ms: 0 });

    assert.equal(r.call('dictation:remove').ready, false);
    assert.equal(fs.existsSync(r.api.dir), false);
    r.api.close();
  } finally {
    await h.close();
  }
});

test('the app downloads the small model from huggingface.co unless a self-test says otherwise', async () => {
  const r = await registered();
  assert.equal(r.api.model, d.MODELS.small);
  assert.match(r.api.dir, /whisper-small-/);
  r.api.close();
});
