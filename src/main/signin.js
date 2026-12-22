'use strict';
/**
 * Sign-in through the browser, for an app on the same computer as the browser.
 *
 * The app waits on this computer (127.0.0.1, on a port of its own choosing) and has the person's browser open the
 * website's /connect page. When they say yes there, the website sends the browser back to that port with a one-time
 * code, and the app trades the code, together with a secret it has sent to nobody, for a key of its own.
 *
 * Why it is done this way: the answer is handed to the computer the browser is on, and to nothing else. A sign-in
 * link passed to someone else ends at their own computer, where nothing is waiting for it, so a link cannot be used
 * to get into another person's account. Three values keep it honest:
 *   verifier   a secret kept here; the website is only ever shown its hash (the challenge), and asks for the secret
 *              itself before it gives a key, so a code seen by another program is of no use without it
 *   state      a random value that must come back with the code, so the app takes an answer only to its own question
 *   code       made by the website when the person says yes; works once, for two minutes
 */
const http = require('node:http');
const crypto = require('node:crypto');

const WAIT_MS = 10 * 60 * 1000;
const PATH = '/exyle-signin';

/** The name this computer is shown under: letters, digits, dots and dashes, as the website accepts it. */
function deviceName(hostname) {
  return String(hostname || '').replace(/[^\w.-]/g, '-').replace(/-{2,}/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 40) || 'this-computer';
}

/** A small page for the browser tab, with nothing loaded from anywhere. */
function page(title, text, ok) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} · Exyle</title>
<style>html{color-scheme:dark light}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d0e16;color:#f3f3fb;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:420px;padding:32px;text-align:center}h1{font-size:26px;letter-spacing:-.02em;margin:0 0 10px}p{margin:0;color:#b9bad0}.mark{font-size:34px;color:${ok ? '#8fe3b0' : '#ffb4a8'};margin-bottom:8px}
@media (prefers-color-scheme: light){body{background:#f6f6fb;color:#14151f}p{color:#555770}.mark{color:${ok ? '#1c8f4f' : '#b3261e'}}}</style></head>
<body><main><div class="mark" aria-hidden="true">${ok ? '&#10003;' : '&#33;'}</div><h1>${esc(title)}</h1><p>${esc(text)}</p></main></body></html>`;
}

class BrowserSignIn {
  /**
   * @param {{ base: string, hostname?: string, fetchImpl?: typeof fetch, waitMs?: number }} opts
   *   base is the website's address with no path (https://exyle.ai)
   */
  constructor({ base, hostname = '', fetchImpl = fetch, waitMs = WAIT_MS }) {
    this.base = String(base).replace(/\/+$/, '');
    this.name = deviceName(hostname);
    this.fetch = fetchImpl;
    this.waitMs = waitMs;
    this.verifier = crypto.randomBytes(32).toString('base64url');
    this.challenge = crypto.createHash('sha256').update(this.verifier).digest('base64url');
    this.state = crypto.randomBytes(16).toString('base64url');
    this.server = null;
    this.port = 0;
    this.settled = false;
    this.done = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    this.done.catch(() => {}); // a sign-in nobody is waiting on any more must not bring the app down
  }

  /** Start waiting on this computer. Resolves to the address to open in the browser. */
  async start() {
    // Asked first, so that a server which does not take app sign-ins is said so here and not on a web page.
    let open;
    try {
      const r = await this.fetch(`${this.base}/account/session`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
      open = r.ok ? (await r.json()).app_signin : undefined;
    } catch {
      throw new Error(`Could not reach ${this.base}. Check your connection and the server address.`);
    }
    if (open !== true) throw new Error('exyle.ai is not taking sign-ins from the app right now. Try again in a few minutes.');

    this.server = http.createServer((req, res) => this.answer(req, res));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', resolve);
    });
    this.port = this.server.address().port;
    this.timer = setTimeout(() => {
      // A trade that is under way ends the sign-in itself, one way or the other.
      if (!this.trading) this.finish(new Error('Nobody finished the sign-in in the browser. Choose Sign in to try again.'));
    }, this.waitMs);
    this.timer.unref();
    const q = new URLSearchParams({ port: String(this.port), challenge: this.challenge, state: this.state, name: this.name });
    return `${this.base}/connect?${q}`;
  }

  /** Resolves to { key } once the browser has come back and the website has given a key. */
  wait() {
    return this.done;
  }

  /**
   * Stop waiting. Returns false when it is too late: the browser has already come back and the code is being
   * traded, so the website is about to make a key. That sign-in is left to finish; stopping here would leave a key
   * on the account that nobody holds.
   */
  cancel() {
    if (this.settled || this.trading) return false;
    this.finish(new Error('Sign-in was cancelled.'));
    return true;
  }

  finish(error, value) {
    if (this.settled) return;
    this.settled = true;
    clearTimeout(this.timer);
    const server = this.server;
    this.server = null;
    if (server) {
      // Let the page just sent reach the browser, then stop listening.
      setTimeout(() => {
        server.close();
        if (server.closeAllConnections) server.closeAllConnections();
      }, 500).unref();
    }
    if (error) this.reject(error);
    else this.resolve(value);
  }

  send(res, status, title, text) {
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      connection: 'close',
    });
    res.end(page(title, text, status === 200));
  }

  async answer(req, res) {
    let url;
    try {
      url = new URL(req.url, `http://127.0.0.1:${this.port}`);
    } catch {
      return this.send(res, 400, 'Not a sign-in', 'Go back to Exyle and choose Sign in.');
    }
    // Only the browser on this computer, coming back to exactly this address.
    if (req.method !== 'GET' || url.pathname !== PATH || req.headers.host !== `127.0.0.1:${this.port}`) return this.send(res, 404, 'Not a sign-in', 'Go back to Exyle and choose Sign in.');
    // And only as a page the person's tab goes to. Browsers say what a request is for (Sec-Fetch-*); one made in the
    // background by some page, or for a picture or a frame, is not the website handing a sign-in back.
    const mode = req.headers['sec-fetch-mode'];
    const dest = req.headers['sec-fetch-dest'];
    if ((mode && mode !== 'navigate') || (dest && dest !== 'document')) return this.send(res, 400, 'Not a sign-in', 'Go back to Exyle and choose Sign in.');
    if (this.settled || this.trading) return this.send(res, 410, 'Already used', 'This sign-in was already finished. Go back to Exyle.');
    const state = Buffer.from(String(url.searchParams.get('state') || ''));
    const mine = Buffer.from(this.state);
    const code = String(url.searchParams.get('code') || '');
    // An answer to somebody else's question: refuse it and keep waiting for our own.
    if (state.length !== mine.length || !crypto.timingSafeEqual(state, mine) || !/^[\w-]{20,200}$/.test(code)) {
      return this.send(res, 400, 'Not this sign-in', 'This link does not belong to the sign-in Exyle just started. Go back to Exyle and choose Sign in.');
    }
    this.trading = true;
    try {
      const r = await this.fetch(`${this.base}/account/app/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-exyle': '1' },
        body: JSON.stringify({ code, verifier: this.verifier }),
        signal: AbortSignal.timeout(20000),
      });
      const data = await r.json().catch(() => null);
      const key = data && typeof data.key === 'string' ? data.key : '';
      if (!r.ok || !key) throw new Error((data && data.error && data.error.message) || `The server answered ${r.status}.`);
      this.send(res, 200, 'You are signed in', 'You can close this tab and go back to Exyle.');
      this.finish(null, { key });
    } catch (e) {
      const why = e && e.name === 'TimeoutError' ? 'The server did not answer in time.' : String((e && e.message) || e);
      this.send(res, 502, 'Sign-in did not finish', `${why} Go back to Exyle and choose Sign in again.`);
      this.finish(new Error(why));
    }
  }
}

module.exports = { BrowserSignIn, deviceName, PATH };
