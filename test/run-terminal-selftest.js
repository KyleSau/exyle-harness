'use strict';
// Off-screen check of the terminal drawer (renderer/terminal.js, main/terminal.js) in the real window, on the real
// agent engine and its own shells (selftest-terminal.js says what it does). Signed in to a stand-in gateway on this
// computer (the first free port of 8971-8979), with remote control off, in a new data folder and a new, empty project
// folder. The window never takes focus, the clipboard is a stand-in, the shells only get echo and exit typed into them,
// and "Open in system terminal" only reports what it would open.
//
//   node test/run-terminal-selftest.js [outDir]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFile } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-term-selftest-'));
const out = path.resolve(process.argv[2] || path.join(root, 'out'));
fs.mkdirSync(out, { recursive: true });
const project = path.join(root, 'project');
fs.mkdirSync(project, { recursive: true });
const data = path.join(root, 'data');
fs.mkdirSync(data, { recursive: true });

const KEY = 'sk-acct-selftest-term-2718';
const MODELS = [{ id: 'text-model', object: 'model', owned_by: 'exyle', name: 'Text Model', input_modalities: ['text'], price: { input: 1, cached_input: 0.1, output: 2 }, needs_plan: false }];
const ME = { id: 1, email: 'owner@example.test', plan: 'free', plan_name: 'Free', month_spend: 0, monthly_cap: null, allow_open: true, unlimited: true, open_model: false, levels: true, message_tokens: 3100, factor: 5 };
const seen = [];
const gateway = http.createServer((req, res) => {
  seen.push(req.url);
  req.resume();
  req.on('end', () => {
    const json = (o) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    if (req.url === '/v1/models') return json({ object: 'list', data: MODELS });
    if (req.url === '/v1/me') return json(ME);
    res.writeHead(404, { 'content-type': 'application/json' });
    return res.end('{"error":{"message":"not in this test"}}');
  });
});

/** The first port of 8971-8979 that is free on 127.0.0.1. */
function listen(port = 8971) {
  return new Promise((resolve, reject) => {
    if (port > 8979) return reject(new Error('ports 8971-8979 are all taken'));
    gateway.once('error', () => resolve(listen(port + 1)));
    gateway.listen(port, '127.0.0.1', () => resolve(port));
    return undefined;
  });
}

listen().then((port) => {
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ gatewayURL: `http://127.0.0.1:${port}/v1`, apiKeyPlain: KEY, workspace: project, projects: [project], places: 1, remote: false, remoteChosen: true, modelMenu: 1, model: 'text-model' }));
  const env = { ...process.env, EXYLE_SELFTEST: path.join(__dirname, 'selftest-terminal.js'), EXYLE_SELFTEST_OUT: out, EXYLE_DATA_DIR: data };
  delete env.ELECTRON_RUN_AS_NODE;
  // So the shells' own environment can be checked: none of these may come from the engine.
  for (const k of ['AGENT', 'OPENCODE', 'OPENCODE_PID', 'OPENCODE_CONFIG', 'OPENCODE_SERVER_PASSWORD', 'EXYLE_KEY', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) delete env[k];
  const child = spawn(require('electron'), [path.join(__dirname, '..')], { env, stdio: 'inherit' });
  // Only this Electron and what it started, by its id.
  const stop = () => (process.platform === 'win32' ? execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], () => {}) : child.kill());
  const timer = setTimeout(stop, 360000);
  child.on('exit', (status) => {
    clearTimeout(timer);
    gateway.close();
    const file = path.join(out, 'result.json');
    const result = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { ok: false, error: `Electron exited ${status} without a result` };
    result.gatewayCalls = [...new Set(seen)];
    result.port = port;
    console.log(JSON.stringify(result, null, 2));
    console.log(`screenshots: ${out}`);
    if (result.ok) {
      try {
        fs.rmSync(data, { recursive: true, force: true });
        fs.rmSync(project, { recursive: true, force: true });
      } catch {}
    } else console.log(`kept for a look: ${root}`);
    process.exit(result.ok ? 0 : 1);
  });
});
