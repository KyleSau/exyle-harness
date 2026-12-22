'use strict';
// Off-screen check of Settings > General, Shortcuts and Connectors > "Find in my other apps" in the real window with a
// real engine. A stand-in gateway on 127.0.0.1 (8981-8989) lists a model; a stand-in home folder (EXYLE_TEST_HOME) holds Claude Code and
// Codex configs, so nothing of this computer's own apps is read. The window never takes focus and shows no notice.
//
//   node test/run-settings-selftest.js [outDir]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-settings-'));
const out = path.resolve(process.argv[2] || path.join(root, 'out'));
fs.mkdirSync(out, { recursive: true });
const home = path.join(root, 'home');
const appData = path.join(home, 'AppData', 'Roaming');
fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
fs.mkdirSync(appData, { recursive: true });
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { blender: { command: 'uvx', args: ['blender-mcp'] }, docs: { type: 'http', url: 'https://mcp.example.test/mcp' } } }));
const idle = path.join(home, 'idle-server.js'); // stays running and answers nothing: enough for the engine to start it
fs.writeFileSync(idle, 'setInterval(function () {}, 1000);\n');
fs.writeFileSync(path.join(home, '.codex', 'config.toml'), `[mcp_servers.github]\ncommand = "node"\nargs = [${JSON.stringify(idle)}]\nenv = { GITHUB_TOKEN = "stand-in-secret" }\n`);
const work = path.join(root, 'work');
fs.mkdirSync(work, { recursive: true });

const KEY = 'sk-acct-settings-8981';
const MODELS = [{ id: 'deepseek-v4.1-flash-abliterated', object: 'model', owned_by: 'exyle', name: 'DeepSeek', input_modalities: ['text'], intelligence_index: 41, price: { input: 0.3, cached_input: 0.03, output: 1.2 }, needs_plan: false }];
const ME = { id: 1, email: 'owner@example.test', plan: 'plus', plan_name: 'Plus', credits: 21000, plan_credits: 21000, extra_credits: 0, month_spend: 0, monthly_cap: null, allow_open: true, unlimited: false, open_model: false, levels: true, message_credits: 3, message_tokens: 3100, factor: 5 };
const gateway = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    const url = req.url.split('?')[0];
    const json = (o, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (url === '/v1/models') return json({ object: 'list', data: MODELS });
    if (url === '/v1/me') return json(ME);
    if (url === '/v1/remote/devices') return json({ devices: [] });
    return json({ error: { message: 'Not here.' } }, 404);
  });
});

function main(port) {
  const data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ gatewayURL: `http://127.0.0.1:${port}/v1`, apiKeyPlain: KEY, workspace: work, projects: [work], places: 1, control: 'ask', agent: 'build', remote: false }));
  const env = { ...process.env, EXYLE_SELFTEST: path.join(__dirname, 'selftest-settings.js'), EXYLE_SELFTEST_OUT: out, EXYLE_DATA_DIR: data, EXYLE_TEST_HOME: home, EXYLE_TEST_APPDATA: appData };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELEVENLABS_API_KEY;
  const child = spawn(require('electron'), [path.join(__dirname, '..')], { env, stdio: 'inherit' });
  const timer = setTimeout(() => child.kill(), 5 * 60 * 1000);
  child.on('exit', (status) => {
    clearTimeout(timer);
    gateway.close();
    const file = path.join(out, 'result.json');
    const result = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { ok: false, error: `Electron exited ${status} without a result` };
    console.log(JSON.stringify(result, null, 2));
    console.log(`screenshots: ${out}`);
    process.exit(result.ok && status === 0 ? 0 : 1);
  });
}

function listen(port) {
  if (port > 8989) {
    console.error('No free port in 8981-8989 for the stand-in gateway.');
    process.exit(2);
  }
  gateway.once('error', () => listen(port + 1));
  gateway.once('listening', () => main(port));
  gateway.listen(port, '127.0.0.1');
}
listen(8981);
