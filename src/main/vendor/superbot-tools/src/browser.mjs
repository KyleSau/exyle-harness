// Browser session tools backed by Chrome DevTools Protocol over a tiny built-in
// WebSocket client (no npm dependencies). Mirrors Superbot's browser_* tools:
// open, navigate, snapshot, click, type, fill_form, press, evaluate, wait_for,
// screenshot, upload, download, handoff, close.
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { findChrome } from './scrape/fetch.mjs';
import { stateDir, readJson, writeJson } from './state.mjs';

function sessionsFile() {
  return join(stateDir('browser'), 'sessions.json');
}

/** Remove a folder, retrying briefly: on Windows a just-killed Chrome can still hold its profile files. */
function rmRetry(dir, tries = 12) {
  for (let i = 0; i < tries; i++) {
    try { rmSync(dir, { recursive: true, force: true }); return true; } catch { /* locked */ }
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); } catch { /* continue */ }
  }
  return !existsSync(dir);
}

function loadSessions() {
  return readJson(sessionsFile(), {});
}

function saveSessions(all) {
  writeJson(sessionsFile(), all);
}

// --- minimal WebSocket client for CDP --------------------------------------
function encodeFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const mask = randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | payload.length;
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  header[0] = 0x81;
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

export function cdpConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const u = new URL(wsUrl);
    const sock = net.connect(Number(u.port), u.hostname);
    const key = randomBytes(16).toString('base64');
    let buf = Buffer.alloc(0);
    let handshaken = false;
    let nextId = 1;
    let closed = false;
    const pending = new Map();
    const eventWaiters = [];
    let fragParts = [];

    const api = {
      events: [],
      send(method, params = {}) {
        return new Promise((res, rej) => {
          if (closed) return rej(new Error('browser session is closed'));
          const id = nextId++;
          pending.set(id, { res, rej });
          sock.write(encodeFrame(JSON.stringify({ id, method, params })));
        });
      },
      waitForEvent(method, timeoutMs = 30000) {
        const existing = api.events.findIndex((e) => e.method === method);
        if (existing !== -1) return Promise.resolve(api.events.splice(existing, 1)[0].params);
        return new Promise((res, rej) => {
          const waiter = { method, res };
          eventWaiters.push(waiter);
          setTimeout(() => {
            const i = eventWaiters.indexOf(waiter);
            if (i !== -1) eventWaiters.splice(i, 1);
            rej(new Error('timed out waiting for ' + method));
          }, timeoutMs);
        });
      },
      close() {
        if (closed) return;
        closed = true;
        try { sock.destroy(); } catch { /* ignore */ }
      },
    };

    function fail(err) {
      if (closed) return;
      closed = true;
      for (const p of pending.values()) p.rej(err);
      pending.clear();
      reject(err);
    }

    function dispatch(msg) {
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.res(msg.result);
        return;
      }
      if (msg.method) {
        const wi = eventWaiters.findIndex((w) => w.method === msg.method);
        if (wi !== -1) {
          const w = eventWaiters.splice(wi, 1)[0];
          w.res(msg.params);
        } else {
          api.events.push(msg);
          if (api.events.length > 200) api.events.shift();
        }
      }
    }

    function parseFrames() {
      while (buf.length >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        let maskKey = null;
        if (masked) {
          if (buf.length < off + 4) return;
          maskKey = buf.slice(off, off + 4);
          off += 4;
        }
        if (buf.length < off + len) return;
        let payload = buf.slice(off, off + len);
        buf = buf.slice(off + len);
        if (maskKey) {
          payload = Buffer.from(payload.map((b, i) => b ^ maskKey[i % 4]));
        }
        if (opcode === 0x8) {
          api.close();
          return;
        }
        if (opcode === 0x9) {
          const pong = Buffer.concat([Buffer.from([0x8a, 0x80]), randomBytes(4)]);
          try { sock.write(pong); } catch { /* ignore */ }
          continue;
        }
        if (opcode === 0x1 || opcode === 0x0) {
          fragParts.push(payload);
          if (fin) {
            const text = Buffer.concat(fragParts).toString('utf8');
            fragParts = [];
            try { dispatch(JSON.parse(text)); } catch { /* ignore malformed */ }
          }
        }
      }
    }

    sock.on('error', fail);
    sock.on('close', () => {
      if (!closed) {
        closed = true;
        for (const p of pending.values()) p.rej(new Error('browser websocket closed'));
        pending.clear();
      }
    });
    sock.on('connect', () => {
      sock.write('GET ' + u.pathname + u.search + ' HTTP/1.1\r\nHost: ' + u.host + '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ' + key + '\r\nSec-WebSocket-Version: 13\r\n\r\n');
    });
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!handshaken) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const statusLine = buf.slice(0, idx).toString().split('\r\n')[0];
        if (!/ 101 /.test(statusLine + ' ')) return fail(new Error('CDP websocket handshake failed: ' + statusLine));
        buf = buf.slice(idx + 4);
        handshaken = true;
        resolve(api);
      }
      parseFrames();
    });
  });
}

// --- session lifecycle ------------------------------------------------------
async function waitForPort(profileDir, timeoutMs = 15000) {
  const file = join(profileDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      const [port] = readFileSync(file, 'utf8').split('\n');
      if (port && Number(port) > 0) return Number(port);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Chrome did not open a DevTools port within ' + timeoutMs + 'ms');
}

async function pageWsUrl(port) {
  const response = await fetch('http://127.0.0.1:' + port + '/json/list');
  const targets = await response.json();
  const page = targets.find((t) => t.type === 'page');
  if (!page) throw new Error('no page target in browser session');
  return page.webSocketDebuggerUrl;
}

const SNAPSHOT_SCRIPT = `(() => {
  const sel = 'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [contenteditable="true"], [onclick]';
  const els = Array.from(document.querySelectorAll(sel)).filter((el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
  });
  let n = 0;
  const items = els.slice(0, 400).map((el) => {
    const r = el.getBoundingClientRect();
    const ref = 'e' + (++n);
    el.setAttribute('data-sbt-ref', ref);
    const label = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.innerText || el.value || el.getAttribute('alt') || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
    const item = { ref, tag: el.tagName.toLowerCase(), label };
    if (el.getAttribute('href')) item.href = el.href;
    if (el.getAttribute('type')) item.type = el.getAttribute('type');
    if (el.getAttribute('name')) item.name = el.getAttribute('name');
    if ('value' in el && el.tagName !== 'BUTTON') item.value = String(el.value).slice(0, 120);
    if (el.getAttribute('role')) item.role = el.getAttribute('role');
    item.box = { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    return item;
  });
  return {
    url: location.href,
    title: document.title,
    text: (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 12000),
    elements: items,
  };
})()`;

export async function browserOpen(url, options = {}) {
  const { session = 'default', width = 1280, height = 900 } = options;
  const chromePath = findChrome();
  if (!chromePath) throw new Error('no Chrome/Chromium found (set CHROME_PATH)');
  const all = loadSessions();
  if (all[session] && all[session].pid) {
    try { process.kill(all[session].pid, 0); await browserClose({ session }); } catch { /* stale */ }
  }
  const dir = join(stateDir('browser'), session);
  if (existsSync(dir)) rmRetry(dir);
  mkdirSync(dir, { recursive: true });
  const args = [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
    '--no-default-browser-check', '--disable-extensions', '--disable-background-networking',
    '--disable-sync', '--mute-audio', '--window-size=' + width + ',' + height,
    '--user-data-dir=' + dir, '--remote-debugging-port=0', 'about:blank',
  ];
  const child = spawn(chromePath, args, { detached: true, stdio: 'ignore' });
  child.unref();
  const port = await waitForPort(dir);
  all[session] = { session, pid: child.pid, port, profileDir: dir, createdAt: new Date().toISOString() };
  saveSessions(all);
  if (url) return browserNavigate(url, { session });
  return browserSnapshot({ session });
}

function getSession(session = 'default') {
  const all = loadSessions();
  const s = all[session || 'default'];
  if (!s) throw new Error('no open browser session named "' + (session || 'default') + '": run browser_open first');
  return s;
}

async function withPage(session, fn) {
  const s = getSession(session);
  const ws = await cdpConnect(await pageWsUrl(s.port));
  try {
    await ws.send('Runtime.enable');
    return await fn(ws);
  } finally {
    ws.close();
  }
}

async function evaluate(ws, expression, { awaitPromise = true, returnByValue = true } = {}) {
  const res = await ws.send('Runtime.evaluate', { expression, awaitPromise, returnByValue });
  if (res.exceptionDetails) throw new Error('page script error: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
  return res.result?.value;
}

export async function browserNavigate(url, options = {}) {
  const { session = 'default', timeoutMs = 30000 } = options;
  return withPage(session, async (ws) => {
    await ws.send('Page.enable');
    const loaded = ws.waitForEvent('Page.loadEventFired', timeoutMs).catch(() => null);
    await ws.send('Page.navigate', { url });
    await loaded;
    await new Promise((r) => setTimeout(r, 150));
    const snap = await evaluate(ws, SNAPSHOT_SCRIPT);
    return { session, action: 'navigate', ...snap };
  });
}

export async function browserSnapshot(options = {}) {
  const { session = 'default' } = options;
  return withPage(session, async (ws) => {
    const snap = await evaluate(ws, SNAPSHOT_SCRIPT);
    return { session, action: 'snapshot', ...snap };
  });
}

function resolveTarget(ref, selector) {
  if (ref) return '[data-sbt-ref="' + String(ref).replace(/"/g, '\\"') + '"]';
  if (selector) return selector;
  throw new Error('pass a ref (from snapshot) or a CSS selector');
}

export async function browserClick(target, options = {}) {
  const { session = 'default' } = options;
  const sel = resolveTarget(target.ref, target.selector);
  return withPage(session, async (ws) => {
    const result = await evaluate(ws, `(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return { found: false };
      el.scrollIntoView({ block: 'center' });
      el.click();
      return { found: true, text: (el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 120) };
    })()`);
    if (!result?.found) throw new Error('element not found: ' + sel);
    await new Promise((r) => setTimeout(r, 300));
    return { session, action: 'click', selector: sel, clicked: result.text };
  });
}

export async function browserType(target, text, options = {}) {
  const { session = 'default', clear = true } = options;
  const sel = resolveTarget(target.ref, target.selector);
  return withPage(session, async (ws) => {
    const result = await evaluate(ws, `(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return { found: false };
      el.focus();
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      const next = ${JSON.stringify(clear)} ? ${JSON.stringify(text)} : (el.value || '') + ${JSON.stringify(text)};
      if (desc && desc.set) desc.set.call(el, next); else el.value = next;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { found: true, value: el.value };
    })()`);
    if (!result?.found) throw new Error('element not found: ' + sel);
    return { session, action: 'type', selector: sel, value: result.value };
  });
}

export async function browserFillForm(fields, options = {}) {
  const results = [];
  for (const field of fields) {
    results.push(await browserType(field, field.value ?? '', options));
  }
  return { session: options.session || 'default', action: 'fill_form', filled: results.length, results };
}

const KEY_MAP = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
};

export async function browserPress(combo, options = {}) {
  const { session = 'default' } = options;
  const parts = String(combo).split('+');
  const keyName = parts.pop();
  const mods = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, shift: 8 };
  let modifier = 0;
  for (const p of parts) modifier |= mods[p.toLowerCase()] || 0;
  const info = KEY_MAP[keyName] || { key: keyName, code: /^[a-z]$/i.test(keyName) ? 'Key' + keyName.toUpperCase() : keyName, keyCode: keyName.toUpperCase().charCodeAt(0), text: keyName.length === 1 ? keyName : undefined };
  return withPage(session, async (ws) => {
    await ws.send('Input.dispatchKeyEvent', { type: 'keyDown', modifiers: modifier, key: info.key, code: info.code, windowsVirtualKeyCode: info.keyCode, nativeVirtualKeyCode: info.keyCode, text: info.text });
    await ws.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: modifier, key: info.key, code: info.code, windowsVirtualKeyCode: info.keyCode, nativeVirtualKeyCode: info.keyCode });
    return { session, action: 'press', keys: combo };
  });
}

export async function browserEvaluate(expression, options = {}) {
  const { session = 'default' } = options;
  return withPage(session, async (ws) => {
    const value = await evaluate(ws, expression);
    return { session, action: 'evaluate', value };
  });
}

export async function browserWaitFor(condition, options = {}) {
  const { session = 'default', timeoutMs = 10000, pollMs = 200 } = options;
  const deadline = Date.now() + timeoutMs;
  return withPage(session, async (ws) => {
    while (Date.now() < deadline) {
      const found = await evaluate(ws, `(() => {
        const cond = ${JSON.stringify(condition)};
        if (document.body && document.body.innerText.includes(cond)) return true;
        if (document.querySelector(cond)) return true;
        return false;
      })()`);
      if (found) return { session, action: 'wait_for', found: true, elapsedMs: timeoutMs - (deadline - Date.now()) };
      await new Promise((r) => setTimeout(r, pollMs));
    }
    return { session, action: 'wait_for', found: false, condition };
  });
}

export async function browserScreenshot(path, options = {}) {
  const { session = 'default', fullPage = false } = options;
  const outPath = path || join(stateDir('browser'), 'screenshot-' + Date.now() + '.png');
  return withPage(session, async (ws) => {
    await ws.send('Page.enable');
    let clip;
    if (fullPage) {
      const metrics = await ws.send('Page.getLayoutMetrics');
      const size = metrics.cssContentSize || metrics.contentSize;
      clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1 };
    }
    const res = await ws.send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip, captureBeyondViewport: true } : {}) });
    writeFileSync(outPath, Buffer.from(res.data, 'base64'));
    return { session, action: 'screenshot', path: outPath };
  });
}

export async function browserUpload(target, files, options = {}) {
  const { session = 'default' } = options;
  const sel = resolveTarget(target.ref, target.selector);
  return withPage(session, async (ws) => {
    await ws.send('DOM.enable');
    const doc = await ws.send('DOM.getDocument', { depth: -1 });
    const node = await ws.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: sel });
    if (!node.nodeId) throw new Error('file input not found: ' + sel);
    await ws.send('DOM.setFileInputFiles', { nodeId: node.nodeId, files: files.map((f) => String(f)) });
    return { session, action: 'upload', selector: sel, files: files.length };
  });
}

export async function browserDownload(url, path, options = {}) {
  const { session = 'default' } = options;
  const s = session ? loadSessions()[session] : null;
  const outPath = path || join(stateDir('downloads'), (decodeURIComponent(new URL(url).pathname.split('/').pop()) || 'download.bin'));
  mkdirSync(dirname(outPath), { recursive: true });
  let cookieHeader = '';
  if (s && s.port) {
    try {
      const cookies = await fetch('http://127.0.0.1:' + s.port + '/json/version').then((r) => r.json());
      void cookies;
    } catch { /* ignore */ }
  }
  const response = await fetch(url, { headers: cookieHeader ? { Cookie: cookieHeader } : {}, redirect: 'follow' });
  if (!response.ok) throw new Error('download failed: HTTP ' + response.status);
  writeFileSync(outPath, Buffer.from(await response.arrayBuffer()));
  return { action: 'download', url, path: outPath, bytes: (await import('node:fs')).statSync(outPath).size };
}

export async function browserHandoff(message, options = {}) {
  return {
    session: options.session || 'default',
    action: 'handoff',
    prompt: message || 'Complete the step in the browser, then run browser_snapshot to continue.',
    waiting: false,
    note: 'Local sessions are headless; complete the step with browser_click / browser_type or run a headed session with CHROME_PATH and --headed.',
  };
}

export async function browserClose(options = {}) {
  const { session = 'default' } = options;
  const all = loadSessions();
  const s = all[session];
  if (!s) return { session, action: 'close', closed: false, note: 'no such session' };
  try {
    if (process.platform === 'win32') {
      const { spawnSync } = await import('node:child_process');
      spawnSync('taskkill', ['/pid', String(s.pid), '/T', '/F'], { windowsHide: true });
    } else {
      process.kill(s.pid, 'SIGTERM');
    }
  } catch { /* already gone */ }
  // Give the process a moment to let go of its profile files before removing them (Windows locks them briefly).
  for (let i = 0; i < 20; i++) { let alive = false; try { process.kill(s.pid, 0); alive = true; } catch { alive = false; } if (!alive) break; await new Promise((r) => setTimeout(r, 100)); }
  rmRetry(s.profileDir);
  delete all[session];
  saveSessions(all);
  return { session, action: 'close', closed: true };
}

export function browserSessions() {
  return loadSessions();
}
