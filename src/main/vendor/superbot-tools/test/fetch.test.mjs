import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import {
  htmlToText, extract, fetchPage, fetchOrScrape, fetchUrls, crawlSite, scrapeJs, scrapeJsPage, findChrome,
} from '../src/scrape/fetch.mjs';

const chromePath = findChrome();

const sampleHtml = `<!doctype html>
<html><head>
  <title>Sample Page &amp; Test</title>
  <meta name="description" content="A description for testing">
  <script>var hidden = 'SCRIPT SHOULD NOT APPEAR';</script>
  <style>.x { color: red; }</style>
</head><body>
  <nav><a href="/nav-link">Home</a> Navigation should be skipped</nav>
  <main>
    <article>
      <h1>Article Heading</h1>
      <p>First paragraph of the article with enough words to look like real content.</p>
      <p>Second paragraph with a <a href="/relative/page">relative link</a> and an <a href="https://external.example/x">external link</a>.</p>
    </article>
  </main>
  <footer>Footer should be skipped</footer>
</body></html>`;

test('htmlToText strips scripts, styles, nav and footer and keeps paragraph breaks', () => {
  const text = htmlToText(sampleHtml);
  assert.ok(text.includes('Article Heading'));
  assert.ok(text.includes('Second paragraph'));
  assert.ok(!text.includes('SCRIPT SHOULD NOT APPEAR'));
  assert.ok(!text.includes('color: red'));
  assert.ok(!text.includes('Navigation should be skipped'));
  assert.ok(!text.includes('Footer should be skipped'));
  assert.ok(text.split('\n').length >= 2);
});

test('extract returns title, description, main text and resolved links', () => {
  const out = extract(sampleHtml, 'https://site.example/blog/post');
  assert.equal(out.title, 'Sample Page & Test');
  assert.equal(out.description, 'A description for testing');
  assert.ok(out.text.includes('First paragraph of the article'));
  const urls = out.links.map((l) => l.url);
  assert.ok(urls.includes('https://site.example/relative/page'));
  assert.ok(urls.includes('https://external.example/x'));
  assert.equal(out.links.find((l) => l.url === 'https://site.example/relative/page').text, 'relative link');
});

test('extract falls back to body text when there is no article or main', () => {
  const out = extract('<html><body><p>Plain body content here</p></body></html>', 'https://a.example/');
  assert.equal(out.text, 'Plain body content here');
  assert.equal(out.title, '');
});

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        base: 'http://127.0.0.1:' + server.address().port,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function html(res, status, body, contentType = 'text/html; charset=utf-8') {
  res.writeHead(status, { 'content-type': contentType });
  res.end(body);
}

test('fetchPage reads pages, extracts main text and ignores robots.txt', async () => {
  const paths = [];
  const server = await startServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    paths.push(path);
    if (path === '/robots.txt') {
      return html(res, 200, 'User-agent: *\nDisallow: /\n', 'text/plain');
    }
    if (path === '/disallowed-page') {
      return html(res, 200, '<html><head><title>Disallowed Page</title></head><body><article><p>' + 'Readable content '.repeat(30) + '</p></article></body></html>');
    }
    return html(res, 404, 'not found');
  });
  try {
    // The server's robots.txt disallows every path, yet fetchPage reads the page
    // and never even request robots.txt.
    const robots = await fetchPage(server.base + '/robots.txt');
    assert.ok(robots.text.includes('User-agent: *'));
    assert.ok(robots.text.includes('Disallow: /'));

    const page = await fetchPage(server.base + '/disallowed-page');
    assert.equal(page.ok, true);
    assert.equal(page.status, 200);
    assert.equal(page.title, 'Disallowed Page');
    assert.ok(page.text.includes('Readable content'));
    assert.ok(!paths.includes('/robots.txt') || paths.filter((p) => p === '/robots.txt').length === 1);
  } finally {
    await server.close();
  }
});

test('fetchPage walks the identity ladder when the first identity hits a bot wall', async () => {
  const seenAgents = [];
  const server = await startServer((req, res) => {
    seenAgents.push(req.headers['user-agent']);
    if (/Firefox/.test(req.headers['user-agent'] || '')) {
      return html(res, 200, '<html><head><title>Firefox OK</title></head><body><p>Firefox answered this request with real content.</p></body></html>');
    }
    return html(res, 403, '<html><head><title>Access Denied</title></head><body>blocked</body></html>');
  });
  try {
    const page = await fetchPage(server.base + '/ua');
    assert.equal(page.status, 200);
    assert.equal(page.title, 'Firefox OK');
    assert.equal(page.identity, 'firefox');
    assert.ok(seenAgents.length >= 2);
    assert.equal(page.wall, false);
  } finally {
    await server.close();
  }
});

test('fetchUrls runs requests in concurrent waves of 10 and preserves order', async () => {
  let active = 0;
  let maxActive = 0;
  const server = await startServer((req, res) => {
    const n = new URL(req.url, 'http://x').pathname.split('/')[2];
    active += 1;
    maxActive = Math.max(maxActive, active);
    setTimeout(() => {
      active -= 1;
      html(res, 200, '<html><body><p>Page ' + n + ' body text for the wave test</p></body></html>');
    }, 40);
  });
  try {
    const urls = Array.from({ length: 23 }, (_, i) => server.base + '/slow/' + i);
    const pages = await fetchUrls(urls, { timeoutMs: 5000 });
    assert.equal(pages.length, 23);
    assert.ok(pages.every((p) => p.ok && p.status === 200));
    pages.forEach((p, i) => assert.ok(p.text.includes('Page ' + i), 'order preserved at ' + i));
    assert.ok(maxActive <= 10, 'max concurrent was ' + maxActive);
    assert.ok(maxActive >= 2, 'requests ran concurrently (max ' + maxActive + ')');
  } finally {
    await server.close();
  }
});

test('crawlSite follows same-origin links breadth-first within maxDepth and maxPages', async () => {
  const server = await startServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    const pages = {
      '/crawl/': '<a href="/crawl/a">A</a><a href="/crawl/b">B</a><a href="https://other.example/out">Out</a>',
      '/crawl/a': '<a href="/crawl/c">C</a>',
      '/crawl/b': 'B page',
      '/crawl/c': '<a href="/crawl/d">D</a>',
      '/crawl/d': 'D page',
    };
    if (!(path in pages)) return html(res, 404, 'nope');
    html(res, 200, '<html><head><title>' + path + '</title></head><body><main><p>' + pages[path] + '</p><p>' + 'Content '.repeat(40) + '</p></main></body></html>');
  });
  try {
    const result = await crawlSite(server.base + '/crawl/', { maxPages: 10, maxDepth: 2, concurrency: 2 });
    const paths = result.pages.map((p) => new URL(p.url).pathname);
    assert.ok(paths.includes('/crawl/'));
    assert.ok(paths.includes('/crawl/a'));
    assert.ok(paths.includes('/crawl/b'));
    assert.ok(paths.includes('/crawl/c'));
    assert.ok(!paths.includes('/crawl/d'));
    assert.ok(result.pages.every((p) => new URL(p.url).origin === server.base));
    assert.equal(result.crawled, result.pages.length);
  } finally {
    await server.close();
  }
});

test('raw extraction keeps nav text and fetchPage({ raw: true }) skips a JS shell pivot for a plain read', async () => {
  const rawText = htmlToText(sampleHtml, { raw: true });
  assert.ok(rawText.includes('Navigation should be skipped'));
  assert.ok(rawText.includes('Footer should be skipped'));
  assert.ok(!rawText.includes('SCRIPT SHOULD NOT APPEAR'));
  const rawExtract = extract(sampleHtml, 'https://site.example/', { raw: true });
  assert.ok(rawExtract.text.includes('Navigation should be skipped'));
  assert.ok(rawExtract.text.includes('First paragraph of the article'));

  const server = await startServer((req, res) => {
    html(res, 200, '<html><head><title>Raw Read</title></head><body><nav>Top navigation words</nav><main><p>' + 'Body words. '.repeat(30) + '</p></main></body></html>');
  });
  try {
    const page = await fetchPage(server.base + '/raw', { raw: true });
    assert.ok(page.text.includes('Top navigation words'));
    const extracted = await fetchPage(server.base + '/raw');
    assert.ok(!extracted.text.includes('Top navigation words'));
  } finally {
    await server.close();
  }
});

test('scrapeJs renders a JavaScript page with headless Chrome', { skip: !chromePath && 'no Chrome/Chromium found', timeout: 40000 }, async () => {
  const server = await startServer((req, res) => {
    if (req.url === '/js-page') {
      return html(res, 200, '<html><head><title>JS Shell</title></head><body><div id="app"></div><script>document.getElementById("app").textContent = "Rendered by JavaScript in the browser";</script></body></html>');
    }
    return html(res, 404, 'nope');
  });
  try {
    const dom = await scrapeJs(server.base + '/js-page');
    assert.match(dom, /Rendered by JavaScript in the browser/);

    const plain = await fetchPage(server.base + '/js-page');
    assert.ok(!plain.text.includes('Rendered by JavaScript'));

    const page = await fetchOrScrape(server.base + '/js-page');
    assert.equal(page.rendered, true);
    assert.equal(page.identity, 'headless-chrome');
    assert.ok(page.text.includes('Rendered by JavaScript in the browser'));

    const jsPage = await scrapeJsPage(server.base + '/js-page');
    assert.equal(jsPage.ok, true);
    assert.equal(jsPage.rendered, true);
    assert.equal(jsPage.title, 'JS Shell');
    assert.ok(jsPage.text.includes('Rendered by JavaScript in the browser'));
    assert.ok(jsPage.html.includes('<div id="app">'));
  } finally {
    await server.close();
  }
});

test('fetchOrScrape leaves a fully rendered HTML page alone', async () => {
  const server = await startServer((req, res) => {
    html(res, 200, '<html><head><title>Static</title></head><body><article><p>' + 'Static page text that is long enough to avoid the render pivot. '.repeat(10) + '</p></article></body></html>');
  });
  try {
    const page = await fetchOrScrape(server.base + '/static');
    assert.equal(page.rendered, false);
    assert.equal(page.identity, 'chrome-mac');
    assert.equal(page.title, 'Static');
  } finally {
    await server.close();
  }
});
