'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { browserServer, findBrowser, INSTRUCTIONS } = require('../src/main/engine-config');
const { McpClient, contentText } = require('./mcp-client');

test('Playwright MCP navigates, clicks, reads back and exposes CAPTCHA markup', { timeout: 120000 }, async () => {
  let clicked = false;
  const page = http.createServer((req, res) => {
    if (req.url === '/clicked') {
      clicked = true;
      res.end('ok');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (req.url === '/captcha') {
      res.end('<!doctype html><title>Challenge test</title><h1>Verify you are human</h1><iframe title="reCAPTCHA" src="/recaptcha-frame"></iframe>');
      return;
    }
    if (req.url === '/recaptcha-frame') {
      res.end('<!doctype html><p>Verification required</p>');
      return;
    }
    res.end(`<!doctype html><title>Browser test</title><h1>Exyle browser test</h1>
      <button onclick="fetch('/clicked'); document.getElementById('out').textContent = 'The code word is pineapple'">Say hello</button>
      <p id="out"></p>`);
  });
  await new Promise((resolve) => page.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${page.address().port}`;
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-browser-mcp-'));
  const browser = findBrowser();
  assert.ok(browser, 'this check needs Chrome or Edge on the computer');
  const client = new McpClient(browserServer({ dataDir: out, workspace: out, showBrowser: false, nodePath: process.execPath, browser }));
  const readSnapshot = (result) => {
    const text = contentText(result);
    const file = text.match(/\[Snapshot\]\(([^)]+)\)/);
    return file ? fs.readFileSync(path.resolve(out, file[1]), 'utf8') : text;
  };
  try {
    await client.start();
    const list = await client.request('tools/list');
    for (const name of ['browser_navigate', 'browser_click', 'browser_snapshot']) assert.ok(list.tools.some((tool) => tool.name === name), `${name} is available`);
    const opened = readSnapshot(await client.call('browser_navigate', { url: `${base}/` }));
    assert.match(opened, /Exyle browser test/);
    const ref = (opened.match(/button "Say hello"[^\n]*\[ref=([^\]]+)\]/) || [])[1];
    assert.ok(ref, `the button has a Playwright ref: ${opened.slice(0, 800)}`);
    const clickResult = await client.call('browser_click', { element: 'Say hello button', target: ref });
    await client.call('browser_wait_for', { text: 'pineapple' });
    const after = readSnapshot(await client.call('browser_snapshot'));
    assert.equal(clicked, true, `${contentText(clickResult)}\n${after}`);
    assert.match(after, /The code word is pineapple/);
    const challenge = readSnapshot(await client.call('browser_navigate', { url: `${base}/captcha` }));
    assert.match(challenge, /recaptcha/i);
    assert.match(INSTRUCTIONS, /stop and ask the person to solve it/);
    await client.call('browser_close');
  } finally {
    await client.stop();
    await new Promise((resolve) => page.close(resolve));
  }
});
