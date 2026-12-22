import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import {
  siteMap,
  parseRobotsSitemaps,
  parseSitemapXml,
  isSameSite,
  isPublicHttpUrl,
  isPrivateHost,
} from '../src/scrape/site_map.mjs';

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

function xml(res, status, body, contentType = 'application/xml; charset=utf-8') {
  res.writeHead(status, { 'content-type': contentType });
  res.end(body);
}

test('parseRobotsSitemaps picks Sitemap lines, ignores comments and other directives', () => {
  const robots = [
    'User-agent: *',
    'Disallow: /private',
    '# Sitemap: https://ignored.example/no.xml',
    'Sitemap: https://example.com/sitemap.xml',
    'sitemap: /sitemap-index.xml',
  ].join('\n');
  assert.deepEqual(parseRobotsSitemaps(robots, 'https://example.com/robots.txt'), [
    'https://example.com/sitemap.xml',
    'https://example.com/sitemap-index.xml',
  ]);
  assert.deepEqual(parseRobotsSitemaps('User-agent: *\nDisallow:', 'https://example.com/robots.txt'), []);
});

test('parseSitemapXml tells a sitemap index from a urlset and decodes loc entries', () => {
  const index = parseSitemapXml('<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>https://example.com/a.xml</loc></sitemap><sitemap><loc>https://example.com/b.xml.gz</loc></sitemap></sitemapindex>');
  assert.equal(index.type, 'index');
  assert.deepEqual(index.sitemaps, ['https://example.com/a.xml', 'https://example.com/b.xml.gz']);
  assert.deepEqual(index.urls, []);

  const urlset = parseSitemapXml('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.com/a?x=1&amp;y=2</loc></url><url><loc><![CDATA[https://example.com/b]]></loc></url></urlset>');
  assert.equal(urlset.type, 'urlset');
  assert.deepEqual(urlset.urls, ['https://example.com/a?x=1&y=2', 'https://example.com/b']);
});

test('url and host helpers reject private hosts and match same-site links', () => {
  assert.equal(isPrivateHost('localhost'), true);
  assert.equal(isPrivateHost('127.0.0.1'), true);
  assert.equal(isPrivateHost('192.168.1.20'), true);
  assert.equal(isPrivateHost('10.0.0.5'), true);
  assert.equal(isPrivateHost('172.16.4.4'), true);
  assert.equal(isPrivateHost('example.com'), false);
  assert.equal(isPublicHttpUrl('https://example.com/a'), true);
  assert.equal(isPublicHttpUrl('http://localhost/a'), false);
  assert.equal(isPublicHttpUrl('ftp://example.com/a'), false);
  assert.equal(isSameSite('https://blog.example.com/a', 'https://www.example.com/'), true);
  assert.equal(isSameSite('https://other.example/a', 'https://www.example.com/'), false);
});

test('siteMap follows robots Sitemap lines, walks a sitemap index with gzip, and merges same-site page links after it', async () => {
  const requested = [];
  let base = '';
  const server = await startServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    requested.push(path);
    if (path === '/robots.txt') {
      return html(res, 200, 'User-agent: *\nDisallow: /private\nSitemap: ' + base + '/sitemap-index.xml\n', 'text/plain');
    }
    if (path === '/sitemap-index.xml') {
      return xml(res, 200, '<sitemapindex><sitemap><loc>' + base + '/sitemap-a.xml</loc></sitemap><sitemap><loc>' + base + '/sitemap-b.xml.gz</loc></sitemap><sitemap><loc>' + base + '/sitemap-c.xml.gz</loc></sitemap></sitemapindex>');
    }
    if (path === '/sitemap-a.xml') {
      return xml(res, 200, '<urlset>'
        + '<url><loc>' + base + '/docs/start</loc></url>'
        + '<url><loc>' + base + '/docs/guide</loc></url>'
        + '<url><loc>http://localhost:9/private-entry</loc></url>'
        + '<url><loc>https://other.example/from-sitemap</loc></url>'
        + '</urlset>');
    }
    if (path === '/sitemap-b.xml.gz') {
      const body = '<urlset><url><loc>' + base + '/docs/start</loc></url><url><loc>' + base + '/blog/post</loc></url></urlset>';
      res.writeHead(200, { 'content-type': 'application/x-gzip' });
      return res.end(gzipSync(body));
    }
    if (path === '/sitemap-c.xml.gz') {
      // A .gz URL whose body is already plain XML (fetch transparently decompressed it).
      res.writeHead(200, { 'content-type': 'application/x-gzip' });
      return res.end('<urlset><url><loc>' + base + '/blog/plain-gz</loc></url></urlset>');
    }
    if (path === '/') {
      return html(res, 200, '<html><head><title>Home</title></head><body><nav><a href="/about">About</a></nav><main><p>' + 'Welcome to the test site. '.repeat(20) + '</p><a href="/docs/start">Docs</a><a href="https://other.example/page-link">Elsewhere</a></main></body></html>');
    }
    return html(res, 404, 'not found');
  });
  try {
    base = server.base;
    const result = await siteMap(base + '/', { allowLocal: true, limit: 100 });
    assert.equal(result.origin, base);
    assert.ok(result.urls[0].startsWith(base + '/docs/start'), 'sitemap URLs come first');
    assert.ok(result.urls.includes(base + '/docs/guide'));
    assert.ok(result.urls.includes(base + '/blog/post'));
    assert.ok(result.urls.includes(base + '/blog/plain-gz'), 'a .gz URL serving plain XML still parses');
    assert.ok(result.urls.includes(base + '/about'), 'same-site page link merged after');
    assert.ok(result.urls.includes('https://other.example/from-sitemap'), 'public sitemap entry kept');
    assert.ok(!result.urls.includes('https://other.example/page-link'), 'off-site page link dropped');
    assert.ok(!result.urls.some((u) => u.includes('localhost')), 'private sitemap entry dropped');
    assert.equal(result.fromPageLinks, 1);
    assert.equal(result.sitemapsTried.length, 4);
    assert.deepEqual(result.notes, []);
    assert.equal(requested.filter((p) => p === '/robots.txt').length, 1);
    assert.ok(!requested.includes('/sitemap.xml'), 'robots Sitemap line wins over the /sitemap.xml convention');

    const filtered = await siteMap(base + '/', { allowLocal: true, search: 'DOCS' });
    assert.deepEqual(filtered.urls.sort(), [base + '/docs/guide', base + '/docs/start'].sort());

    const limited = await siteMap(base + '/', { allowLocal: true, limit: 2 });
    assert.equal(limited.urls.length, 2);
  } finally {
    await server.close();
  }
});

test('siteMap falls back to /sitemap.xml only when robots.txt names no sitemap', async () => {
  const requested = [];
  let base = '';
  const server = await startServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    requested.push(path);
    if (path === '/robots.txt') return html(res, 200, 'User-agent: *\nDisallow: /private\n', 'text/plain');
    if (path === '/sitemap.xml') return xml(res, 200, '<urlset><url><loc>' + base + '/from-fallback</loc></url></urlset>');
    return html(res, 404, 'not found');
  });
  try {
    base = server.base;
    const result = await siteMap(base + '/', { allowLocal: true, includePageLinks: false });
    assert.deepEqual(result.urls, [base + '/from-fallback']);
    assert.ok(requested.includes('/sitemap.xml'));
  } finally {
    await server.close();
  }
});

test('siteMap refuses a private or localhost URL unless allowLocal is set', async () => {
  await assert.rejects(() => siteMap('http://127.0.0.1:9/'), /private or localhost/);
  await assert.rejects(() => siteMap('http://localhost:9/'), /private or localhost/);
  assert.equal(isPublicHttpUrl('http://127.0.0.1:9/'), false);
});
