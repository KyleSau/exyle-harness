// CLI tests: run bin/scraper.mjs as a child process against a local server.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { findChrome } from '../src/scrape/fetch.mjs';

const run = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin', 'sbt.mjs');
const chromePath = findChrome();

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

function html(res, status, body) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  res.end(body);
}

test('CLI fetch-url prints links and supports --raw and --json', async () => {
  const server = await startServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/') {
      return html(res, 200, '<html><head><title>CLI Page</title></head><body><nav><a href="/nav">Nav Link</a> NAV TEXT</nav><main><p>' + 'Main page content. '.repeat(20) + '</p><a href="/relative">Relative Link</a></main></body></html>');
    }
    return html(res, 404, 'nope');
  });
  try {
    const { stdout: linksOut } = await run(process.execPath, [bin, 'fetch-url', server.base + '/', '--links']);
    assert.ok(linksOut.includes('Nav Link — ' + server.base + '/nav'));
    assert.ok(linksOut.includes('Relative Link — ' + server.base + '/relative'));

    const { stdout: normal } = await run(process.execPath, [bin, 'fetch-url', server.base + '/', '--json']);
    const normalPage = JSON.parse(normal);
    assert.equal(normalPage.ok, true);
    assert.ok(!normalPage.text.includes('NAV TEXT'), 'normal extraction drops the nav');
    assert.equal(normalPage.links.length, 2);

    const { stdout: raw } = await run(process.execPath, [bin, 'fetch-url', server.base + '/', '--json', '--raw']);
    const rawPage = JSON.parse(raw);
    assert.ok(rawPage.text.includes('NAV TEXT'), '--raw keeps the nav');
  } finally {
    await server.close();
  }
});

test('CLI site-map lists sitemap URLs with --search and --json', async () => {
  let base = '';
  const server = await startServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('User-agent: *\nSitemap: ' + base + '/sitemap.xml\n');
    }
    if (path === '/sitemap.xml') {
      res.writeHead(200, { 'content-type': 'application/xml' });
      return res.end('<urlset><url><loc>' + base + '/in-sitemap</loc></url><url><loc>' + base + '/other</loc></url></urlset>');
    }
    if (path === '/') {
      return html(res, 200, '<html><body><main><p>' + 'Page body text. '.repeat(20) + '</p><a href="/from-page">From page</a></main></body></html>');
    }
    return html(res, 404, 'nope');
  });
  try {
    base = server.base;
    const { stdout: listed } = await run(process.execPath, [bin, 'site-map', base + '/', '--allow-local']);
    const lines = listed.trim().split('\n');
    assert.ok(lines.includes(base + '/in-sitemap'));
    assert.ok(lines.includes(base + '/from-page'));

    const { stdout: jsonOut } = await run(process.execPath, [bin, 'site-map', base + '/', '--allow-local', '--search', 'in-sitemap', '--json']);
    const parsed = JSON.parse(jsonOut);
    assert.deepEqual(parsed.urls, [base + '/in-sitemap']);
    assert.equal(parsed.fromSitemaps, 1);
  } finally {
    await server.close();
  }
});

test('CLI scrape-js renders a JavaScript page', { skip: !chromePath && 'no Chrome/Chromium found', timeout: 40000 }, async () => {
  const server = await startServer((req, res) => {
    if (req.url === '/js') {
      return html(res, 200, '<html><head><title>JS CLI</title></head><body><div id="app"></div><script>document.getElementById("app").textContent = "Rendered by the CLI browser";</script></body></html>');
    }
    return html(res, 404, 'nope');
  });
  try {
    const { stdout: domOut } = await run(process.execPath, [bin, 'scrape-js', server.base + '/js', '--html']);
    assert.match(domOut, /Rendered by the CLI browser/);

    const { stdout: jsonOut } = await run(process.execPath, [bin, 'scrape-js', server.base + '/js', '--json']);
    const page = JSON.parse(jsonOut);
    assert.equal(page.rendered, true);
    assert.equal(page.identity, 'headless-chrome');
    assert.match(page.text, /Rendered by the CLI browser/);
  } finally {
    await server.close();
  }
});
