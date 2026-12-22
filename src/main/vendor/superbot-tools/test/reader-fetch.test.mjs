import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { decodeBody, fetchPage, fetchOrScrape, fetchUrls, scrapeJsPage, findChrome } from '../src/scrape/fetch.mjs';
import { closeBrowser } from '../src/scrape/render.mjs';
import { textToPdf } from '../src/docs.mjs';

const chrome = { skip: !findChrome() && 'no Chrome/Chromium found', timeout: 40000 };
const long = 'Readable content of the page. '.repeat(20);

async function serve(routes, run) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    hits.push(path);
    const r = routes[path];
    if (!r) { res.writeHead(404, { 'content-type': 'text/html' }); return res.end('<h1>Not here</h1>'); }
    if (typeof r === 'function') return r(req, res);
    res.writeHead(r.status || 200, { 'content-type': r.type || 'text/html; charset=utf-8' });
    return res.end(r.body);
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  try { await run('http://127.0.0.1:' + server.address().port, hits); } finally { server.closeAllConnections(); server.close(); }
}

test('text is decoded with the character set the page names, or the one its bytes fit', () => {
  const jp = Buffer.from([0xc6, 0xfc, 0xcb, 0xdc]); // 日本 in EUC-JP
  assert.equal(decodeBody(jp, 'text/html;charset=EUC-JP'), '日本');
  assert.match(decodeBody(Buffer.concat([Buffer.from('<meta charset="euc-jp">'), jp])), /日本/);
  assert.equal(decodeBody(Buffer.from([0x63, 0x61, 0x66, 0xe9])), 'café');
  assert.equal(decodeBody(Buffer.from('café')), 'café');
  assert.equal(decodeBody(Buffer.from([0xff, 0xfe, 0x41, 0])), 'A');
});

test('a PDF is read as a document, whatever the address looks like, and pictures are named as such', async () => {
  await serve({
    '/report': { type: 'application/octet-stream', body: textToPdf('Quarterly report', [{ type: 'p', text: 'Revenue grew in the third quarter' }]) },
    '/pic': { type: 'image/png', body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]) },
  }, async (base) => {
    const seen = [];
    const page = await fetchOrScrape(base + '/report', { readDocument: async (name, bytes) => { seen.push(name, bytes.subarray(0, 5).toString()); return { text: 'Revenue grew', pages: 1 }; } });
    assert.deepEqual(seen, ['document.pdf', '%PDF-']);
    assert.deepEqual([page.ok, page.document, page.pages, page.markdown, page.rendered], [true, 'pdf', 1, 'Revenue grew', false]);
    assert.match((await fetchPage(base + '/report')).text, /Revenue grew in the third quarter/);
    const pic = await fetchOrScrape(base + '/pic');
    assert.deepEqual([pic.problem, pic.text], ['not-text', '']);
  });
});

test('a block page is never passed off as content, also when it comes with status 200', async () => {
  const wall = '<title>Just a moment...</title><body><h1>Performing security verification</h1><p>Verifying you are human.</p></body>';
  await serve({ '/soft': { body: wall }, '/hard': { status: 403, body: 'Sorry, you have been blocked' }, '/article': { body: `<main><h1>How "access denied" pages work</h1><p>${long.repeat(4)}</p></main>` } }, async (base) => {
    for (const p of ['/soft', '/hard']) {
      const page = await fetchOrScrape(base + p, { allowRender: false });
      assert.deepEqual([page.ok, page.wall, page.problem], [false, true, 'blocked'], p);
      assert.match(page.note, /refused/);
    }
    assert.equal((await fetchPage(base + '/article')).ok, true);
  });
});

test('a check page with no words and status 200 is called blocked, not empty', async () => {
  await serve({ '/check': { body: '<html><body><iframe id="main-iframe" src="/_Incapsula_Resource?x=1"></iframe></body></html>' }, '/nothing': { body: '<html><body></body></html>' }, '/shop': { body: '<html><body><h4>Click the button below to continue shopping</h4></body></html>' } }, async (base) => {
    assert.equal((await fetchPage(base + '/check')).problem, 'blocked');
    assert.equal((await fetchPage(base + '/nothing')).problem, 'empty');
    assert.equal((await fetchPage(base + '/shop')).problem, 'blocked');
  });
});

test('a missing page is named, and does not start a browser', async () => {
  await serve({}, async (base, hits) => {
    const page = await fetchOrScrape(base + '/gone');
    assert.deepEqual([page.ok, page.status, page.problem, page.rendered], [false, 404, 'not-found', false]);
    assert.equal(hits.length, 1);
  });
});

test('a dropped connection is tried again, and an instant redirect in the markup is followed', async () => {
  let calls = 0;
  await serve({
    '/flaky': (req, res) => { if (++calls === 1) return req.socket.destroy(); res.writeHead(200, { 'content-type': 'text/html' }); return res.end(`<p>${long}</p>`); },
    '/old': { body: '<meta http-equiv="refresh" content="0; url=/new">' },
    '/new': { body: `<h1>New home</h1><p>${long}</p>` },
  }, async (base) => {
    assert.equal((await fetchPage(base + '/flaky')).ok, true);
    const moved = await fetchPage(base + '/old');
    assert.deepEqual([moved.url, moved.finalUrl], [base + '/old', base + '/new']);
    assert.match(moved.markdown, /# New home/);
  });
});

test('maxChars and other options count at the top level', async () => {
  await serve({ '/a': { body: `<main><p>${long}</p></main>` } }, async (base) => {
    assert.equal((await fetchOrScrape(base + '/a', { maxChars: 50, allowRender: false })).text.length, 50);
  });
});

test('Chrome: waits for late text, reads shadow roots, and reports the real status', chrome, async () => {
  await serve({
    '/late': { body: `<title>Late</title><div id="app">Loading</div><script>fetch('/data').then((r) => r.text()).then((t) => { document.getElementById('app').innerHTML = '<h1>Loaded</h1><p>' + t + '</p>'; });</script>` },
    '/data': (req, res) => { setTimeout(() => { res.writeHead(200); res.end(long); }, 1800); },
    '/shadow': { body: `<my-card></my-card><script>const r = document.querySelector('my-card').attachShadow({ mode: 'open' }); r.innerHTML = '<h2>In the shadow</h2><p>${long}</p>';</script>` },
    '/refused': { status: 403, body: '<title>Access denied</title><script></script>Access denied' },
  }, async (base) => {
    const [late, shadow, refused] = await Promise.all([fetchOrScrape(base + '/late'), scrapeJsPage(base + '/shadow'), fetchOrScrape(base + '/refused')]);
    assert.equal(late.rendered, true);
    assert.match(late.markdown, /# Loaded\n\nReadable content/);
    assert.match(shadow.markdown, /## In the shadow/);
    assert.deepEqual([refused.ok, refused.status, refused.problem], [false, 403, 'blocked']);
  });
});

test('Chrome: a short page that fills in the rest by script is read whole, and a short complete one stays as it is', chrome, async () => {
  const some = 'A few lines of a footer that every page of this site has, and nothing about the person. '.repeat(4);
  await serve({
    '/member': { body: `<body><div id="card"></div><p>${some}</p><script>setTimeout(() => { document.getElementById('card').innerHTML = '<h1>Renee</h1><p>${'Advice on brand and grants. '.repeat(20)}</p>'; }, 200)</script></body>` },
    '/note': { body: `<body><h1>Note</h1><p>${some}</p><script>window.x = 1</script></body>` },
  }, async (base) => {
    const member = await fetchOrScrape(base + '/member');
    assert.equal(member.rendered, true);
    assert.match(member.markdown, /# Renee/);
    const note = await fetchOrScrape(base + '/note');
    assert.match(note.markdown, /# Note/);
    const off = await fetchOrScrape(base + '/member', { allowRender: false });
    assert.equal(off.rendered, false);
  });
});

test('Chrome: many pages share one browser, one bad page does not stop the others, and it can be closed', chrome, async () => {
  const js = (n) => ({ body: `<div id="root"></div><script>document.getElementById('root').textContent = 'Page number ${n}. ' + ${JSON.stringify(long)};</script>` });
  await serve({ '/1': js(1), '/2': js(2), '/3': js(3), '/4': js(4), '/hang': () => {} }, async (base) => {
    const pages = await fetchUrls([1, 2, 3, 4].map((n) => `${base}/${n}`), { scrape: true });
    pages.forEach((p, i) => assert.match(p.text, new RegExp(`Page number ${i + 1}\\.`)));
    await assert.rejects(scrapeJsPage(base + '/hang', { timeoutMs: 1500 }), /timed out/);
    assert.equal((await scrapeJsPage(base + '/1')).ok, true);
    await closeBrowser();
    assert.equal((await scrapeJsPage(base + '/2')).ok, true, 'starts again after closing');
    await closeBrowser();
  });
});
