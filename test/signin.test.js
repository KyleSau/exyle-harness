'use strict';
// Sign-in through the browser (src/main/signin.js): the app's listener on this computer, what it takes and what it
// turns away, and the trade with the website. The website here is a small stand-in that checks what the real one
// checks: the code, and that the secret sent with it is the one behind the challenge in the link.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { BrowserSignIn, deviceName, PATH } = require('../src/main/signin');

const TAB = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'sec-fetch-site': 'cross-site' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One request to the app's listener, with the headers the caller picks. Resolves { status, text, headers }. */
function visit(address, headers = TAB, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(address, { method, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, text, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** A stand-in for the website. `opts.open` false: app sign-in is switched off. `opts.slow`: ms before a key is given. */
async function website(opts = {}) {
  const site = { codes: new Map(), trades: [], open: opts.open !== false, slow: opts.slow || 0 };
  const server = http.createServer((req, res) => {
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && req.url === '/account/session') return json(200, { user: null, app_signin: site.open });
    if (req.method === 'POST' && req.url === '/account/app/token') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', async () => {
        const b = JSON.parse(raw || '{}');
        site.trades.push({ ...b, header: req.headers['x-exyle'] });
        if (site.slow) await sleep(site.slow);
        const challenge = site.codes.get(b.code);
        site.codes.delete(b.code); // one try, right or wrong
        const ok = challenge && crypto.createHash('sha256').update(String(b.verifier)).digest('base64url') === challenge;
        if (!ok) return json(400, { error: { code: 'bad_code', message: 'That sign-in has run out or was already used. Choose Sign in again in the app.' } });
        json(200, { key: 'exy_test-key-for-this-computer' });
      });
      return;
    }
    json(404, { error: { message: 'no such page' } });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  site.base = `http://127.0.0.1:${server.address().port}`;
  /** The person pressed Connect: the website makes a code for the challenge in the link. */
  site.approve = (link) => {
    const code = crypto.randomBytes(32).toString('base64url');
    site.codes.set(code, new URL(link).searchParams.get('challenge'));
    return code;
  };
  site.close = () => new Promise((r) => {
    server.close(r);
    server.closeAllConnections();
  });
  return site;
}

/** The address the website sends the tab to. */
const back = (link, code, state) => {
  const q = new URL(link).searchParams;
  return `http://127.0.0.1:${q.get('port')}${PATH}?code=${code}&state=${state === undefined ? q.get('state') : state}`;
};

test('the name a computer is shown under holds only letters, digits, dots and dashes', () => {
  assert.equal(deviceName('KYLE-PC'), 'KYLE-PC');
  assert.equal(deviceName("Sam's MacBook Pro.local"), 'Sam-s-MacBook-Pro.local');
  assert.equal(deviceName('<img src=x onerror=alert(1)>'), 'img-src-x-onerror-alert-1');
  assert.equal(deviceName(''), 'this-computer');
  assert.equal(deviceName('...'), 'this-computer');
  assert.equal(deviceName('a'.repeat(90)).length, 40);
  // Everything it can produce is something the website's link check lets through.
  for (const n of ['KYLE-PC', "Sam's MacBook Pro.local", 'ünïcödé host', ' spaced out ', 'a'.repeat(90)]) assert.match(deviceName(n), /^[\w.-]{1,40}$/);
});

test('the link to open is on the website and carries a port, a challenge, a state and the name, never the secret', async () => {
  const site = await website();
  const s = new BrowserSignIn({ base: `${site.base}/`, hostname: 'KYLE-PC' });
  const link = await s.start();
  try {
    const u = new URL(link);
    assert.equal(u.origin, site.base);
    assert.equal(u.pathname, '/connect');
    assert.deepEqual([...u.searchParams.keys()], ['port', 'challenge', 'state', 'name']);
    assert.equal(Number(u.searchParams.get('port')), s.port);
    assert.ok(s.port >= 1024 && s.port <= 65535);
    assert.match(u.searchParams.get('challenge'), /^[A-Za-z0-9_-]{43}$/);
    assert.match(u.searchParams.get('state'), /^[A-Za-z0-9_-]{22}$/);
    assert.equal(u.searchParams.get('name'), 'KYLE-PC');
    assert.equal(crypto.createHash('sha256').update(s.verifier).digest('base64url'), u.searchParams.get('challenge'));
    assert.ok(!link.includes(s.verifier), 'the secret is not in the link');
    // The sign-in page on the website sends a signed-out visitor back to this link only when it has this shape.
    assert.match(`${u.pathname.slice(1)}${u.search}`, /^connect\?port=\d{4,5}&challenge=[\w-]{43}&state=[\w-]{16,64}&name=[\w.-]{0,40}$/);
    assert.ok(`${u.pathname}${u.search}`.length < 200, 'short enough for the website to carry through its own sign-in');
    // It listens on this computer only.
    assert.equal(s.server.address().address, '127.0.0.1');
  } finally {
    s.cancel();
    await site.close();
  }
});

test('two sign-ins never share a secret, a state or a port', async () => {
  const site = await website();
  const a = new BrowserSignIn({ base: site.base });
  const b = new BrowserSignIn({ base: site.base });
  await a.start();
  await b.start();
  try {
    assert.notEqual(a.verifier, b.verifier);
    assert.notEqual(a.state, b.state);
    assert.notEqual(a.port, b.port);
  } finally {
    a.cancel();
    b.cancel();
    await site.close();
  }
});

test('the browser comes back with the code: the app trades it with its secret, gets the key, and stops listening', async () => {
  const site = await website();
  const s = new BrowserSignIn({ base: site.base, hostname: 'KYLE-PC' });
  const link = await s.start();
  const code = site.approve(link);
  const r = await visit(back(link, code));
  assert.equal(r.status, 200);
  assert.match(r.text, /<h1>You are signed in<\/h1>/);
  assert.deepEqual(await s.wait(), { key: 'exy_test-key-for-this-computer' });
  assert.deepEqual(site.trades, [{ code, verifier: s.verifier, header: '1' }]);
  // The page for the tab: nothing loaded from anywhere, not kept, not framed, and it holds neither the key nor the secret.
  assert.match(r.headers['content-security-policy'], /default-src 'none'/);
  assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.headers['referrer-policy'], 'no-referrer');
  assert.ok(!/<script|<link|<img|src=|href=|url\(/i.test(r.text), 'the page loads nothing');
  assert.ok(!r.text.includes('exy_') && !r.text.includes(s.verifier) && !r.text.includes(code));
  // The same address again: already used.
  const again = await visit(back(link, code));
  assert.equal(again.status, 410);
  assert.equal(site.trades.length, 1, 'no second trade');
  // And a little later nothing is listening at all.
  await sleep(800);
  await assert.rejects(visit(back(link, code)), /ECONNREFUSED|ECONNRESET|socket hang up/);
  await site.close();
});

test('an answer that is not to this sign-in is turned away, and the app goes on waiting for its own', async () => {
  const site = await website();
  const s = new BrowserSignIn({ base: site.base });
  const link = await s.start();
  const code = site.approve(link);
  const port = s.port;
  const q = (extra) => `http://127.0.0.1:${port}${PATH}?${extra}`;

  // Another state (a code made for some other sign-in, or a guess).
  assert.equal((await visit(back(link, code, 'y'.repeat(22)))).status, 400);
  assert.equal((await visit(back(link, code, ''))).status, 400);
  assert.equal((await visit(q(`code=${code}`))).status, 400);
  // The right state with no code, or with something that is not a code.
  assert.equal((await visit(q(`state=${s.state}`))).status, 400);
  assert.equal((await visit(q(`code=short&state=${s.state}`))).status, 400);
  assert.equal((await visit(q(`code=${'a'.repeat(30)}%3Cscript%3E&state=${s.state}`))).status, 400);
  // Not a tab going to a page: a request some page makes in the background, a picture, a frame.
  assert.equal((await visit(back(link, code), { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' })).status, 400);
  assert.equal((await visit(back(link, code), { 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' })).status, 400);
  assert.equal((await visit(back(link, code), { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' })).status, 400);
  // Another path, another method, or reached under another name (a web address pointed at this computer).
  assert.equal((await visit(`http://127.0.0.1:${port}/?code=${code}&state=${s.state}`)).status, 404);
  assert.equal((await visit(`http://127.0.0.1:${port}${PATH}/x?code=${code}&state=${s.state}`)).status, 404);
  assert.equal((await visit(back(link, code), TAB, 'POST')).status, 404);
  assert.equal((await visit(back(link, code), { ...TAB, host: `localhost:${port}` })).status, 404);
  assert.equal((await visit(back(link, code), { ...TAB, host: `evil.example:${port}` })).status, 404);
  assert.equal((await visit(back(link, code), { ...TAB, host: '127.0.0.1' })).status, 404);

  assert.equal(site.trades.length, 0, 'none of those reached the website, so the code was not used up');
  assert.equal(s.settled, false, 'still waiting');
  // The real answer still works. A browser too old to say what a request is for sends no Sec-Fetch headers.
  const r = await visit(back(link, code), {});
  assert.equal(r.status, 200);
  assert.deepEqual(await s.wait(), { key: 'exy_test-key-for-this-computer' });
  await site.close();
});

test('the website says no: the tab says so, the app is told why, and the sign-in is over', async () => {
  const site = await website();
  const s = new BrowserSignIn({ base: site.base });
  const link = await s.start();
  const r = await visit(back(link, crypto.randomBytes(32).toString('base64url'))); // a code the website never made
  assert.equal(r.status, 502);
  assert.match(r.text, /<h1>Sign-in did not finish<\/h1>/);
  assert.match(r.text, /already used/);
  await assert.rejects(s.wait(), /run out or was already used/);
  assert.equal((await visit(back(link, 'a'.repeat(43)))).status, 410);
  await site.close();
});

test('a code made for another app is of no use to this one: the secret does not match', async () => {
  const site = await website();
  const mine = new BrowserSignIn({ base: site.base });
  const theirs = new BrowserSignIn({ base: site.base });
  const myLink = await mine.start();
  const theirLink = await theirs.start();
  // The person approved THEIR link; the code reaches MY listener with my state.
  const code = site.approve(theirLink);
  const r = await visit(back(myLink, code));
  assert.equal(r.status, 502);
  await assert.rejects(mine.wait(), /run out or was already used/);
  // And it is used up: the app it was made for cannot use it either.
  assert.equal((await visit(back(theirLink, code))).status, 502);
  await assert.rejects(theirs.wait(), /run out or was already used/);
  await site.close();
});

test('a server that does not take sign-ins from an app is said so in the app, and nothing is left listening', async () => {
  const site = await website({ open: false });
  const s = new BrowserSignIn({ base: site.base });
  await assert.rejects(s.start(), /not taking sign-ins from the app right now/);
  assert.equal(s.server, null);
  assert.equal(s.cancel(), true); // harmless
  await site.close();

  // No server at that address at all.
  const gone = new BrowserSignIn({ base: site.base });
  await assert.rejects(gone.start(), /Could not reach http:\/\/127\.0\.0\.1:\d+\. Check your connection/);
  assert.equal(gone.server, null);

  // A server that answers something else entirely (some other website).
  const other = http.createServer((_q, res) => res.end('<html>hello</html>'));
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  const wrong = new BrowserSignIn({ base: `http://127.0.0.1:${other.address().port}` });
  await assert.rejects(wrong.start(), /Could not reach|does not take sign-ins/);
  assert.equal(wrong.server, null);
  other.close();
  other.closeAllConnections();
});

test('nobody comes back: the wait ends by itself and the listener closes', async () => {
  const site = await website();
  const s = new BrowserSignIn({ base: site.base, waitMs: 120 });
  const link = await s.start();
  await assert.rejects(s.wait(), /Nobody finished the sign-in in the browser/);
  await sleep(800);
  await assert.rejects(visit(back(link, 'a'.repeat(43))), /ECONNREFUSED|ECONNRESET|socket hang up/);
  await site.close();
});

test('Cancel stops the wait, unless the browser has already come back: then the sign-in finishes', async () => {
  const site = await website({ slow: 300 });
  const a = new BrowserSignIn({ base: site.base });
  const linkA = await a.start();
  assert.equal(a.cancel(), true);
  await assert.rejects(a.wait(), /cancelled/);
  assert.equal(a.cancel(), false, 'nothing left to cancel');
  assert.equal((await visit(back(linkA, site.approve(linkA)))).status, 410, 'a cancelled sign-in takes no answer');
  assert.equal(site.trades.length, 0);

  // The website is slow to answer the trade; Cancel pressed in that moment must not leave a key nobody holds.
  const b = new BrowserSignIn({ base: site.base, waitMs: 100 }); // the wait limit runs out during the trade, too
  const linkB = await b.start();
  const visiting = visit(back(linkB, site.approve(linkB)));
  await sleep(120);
  assert.equal(b.trading, true);
  assert.equal(b.cancel(), false, 'too late to cancel');
  assert.equal((await visiting).status, 200);
  assert.deepEqual(await b.wait(), { key: 'exy_test-key-for-this-computer' });
  await site.close();
});
