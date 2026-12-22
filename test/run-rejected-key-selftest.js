'use strict';
// Off-screen: a saved key the gateway no longer knows (401) sends the window back to sign-in with a plain message,
// and the key is removed from the settings file.   node test/run-rejected-key-selftest.js [outDir]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-rejected-'));
const out = path.resolve(process.argv[2] || path.join(root, 'out'));
fs.mkdirSync(out, { recursive: true });
const gateway = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { type: 'invalid_api_key', message: 'Missing or unknown API key.', code: 'invalid_api_key' } }));
  });
});
gateway.listen(0, '127.0.0.1', () => {
  const data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ gatewayURL: `http://127.0.0.1:${gateway.address().port}/v1`, apiKeyPlain: 'sk-old-removed', workspace: path.join(root, 'project') }));
  const script = path.join(root, 'check.js');
  fs.writeFileSync(script, `(async () => {
    const $ = (id) => document.getElementById(id);
    for (let i = 0; i < 120; i++) {
      if (!$('connect').hidden && !$('connect-error').hidden) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    try { await window.exyle.testShot('rejected'); } catch {}
    return { ok: !$('connect').hidden && /Sign in again/.test($('connect-error').textContent), message: $('connect-error').textContent, connectShown: !$('connect').hidden, status: (await window.exyle.state()).engine.status };
  })();`);
  const env = { ...process.env, EXYLE_SELFTEST: script, EXYLE_SELFTEST_OUT: out, EXYLE_DATA_DIR: data };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require('electron'), [path.join(__dirname, '..')], { env, stdio: 'inherit' });
  const timer = setTimeout(() => child.kill(), 90000);
  child.on('exit', () => {
    clearTimeout(timer);
    gateway.close();
    const file = path.join(out, 'result.json');
    const result = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { ok: false, error: 'no result' };
    result.keyRemoved = !fs.readFileSync(path.join(data, 'settings.json'), 'utf8').includes('sk-old-removed');
    if (!result.keyRemoved) result.ok = false;
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  });
});
