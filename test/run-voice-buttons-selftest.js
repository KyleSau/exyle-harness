'use strict';
// Off-screen check of the message box's round button: empty, it offers a voice chat (the waveform); with text or a
// file, it is Send; in Code mode, where voice is not offered, it is always Send. One start of the real window and
// engine against a stand-in gateway on this computer (127.0.0.1, the first free port of 8941-8949); nothing leaves
// this computer and the window never takes focus. Screenshots go to the out folder. See selftest-voice-buttons.js.
//
//   node test/run-voice-buttons-selftest.js [outDir]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-voice-buttons-'));
const out = path.resolve(process.argv[2] || path.join(root, 'out'));
fs.mkdirSync(out, { recursive: true });
const project = path.join(root, 'alpha');
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(project, 'README.md'), '# alpha\n');
const data = path.join(root, 'data');

const KEY = 'sk-acct-voice-8941';
const MODELS = [
  { id: 'deepseek-v4.1-flash-abliterated', object: 'model', owned_by: 'exyle', name: 'DeepSeek V4.1 Flash 1214 Abliterated', input_modalities: ['text'], intelligence_index: 41, price: { input: 0.3, cached_input: 0.03, output: 1.2 }, needs_plan: false },
];
const ME = { id: 1, email: 'owner@example.test', plan: 'plus', plan_name: 'Plus', credits: 21000, plan_credits: 21000, extra_credits: 0, month_spend: 0, monthly_cap: null, allow_open: true, unlimited: false, open_model: false, levels: true, message_credits: 3, message_tokens: 3100, factor: 5 };
const seen = [];
const textOf = (m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content || ''));
const gateway = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = req.url.split('?')[0];
    seen.push(`${req.method} ${url}`);
    const json = (o, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (url === '/v1/models') return json({ object: 'list', data: MODELS });
    if (url === '/v1/me') return json(ME);
    if (url === '/v1/remote/devices') return json({ devices: [] });
    if (url !== '/v1/chat/completions') return json({ error: { message: 'Not here.' } }, 404);
    let body = {};
    try { body = JSON.parse(raw); } catch {}
    const msgs = body.messages || [];
    const users = msgs.filter((m) => m.role === 'user').map(textOf);
    const system = msgs.filter((m) => m.role === 'system').map(textOf).join('\n');
    const titling = /title/i.test(system) && users.length <= 1 && !body.tools;
    const text = titling ? 'A greeting' : 'Hello.';
    if (body.stream !== true) return json({ id: 'c1', object: 'chat.completion', created: 0, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta, finish) => `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 900, completion_tokens: 40, total_tokens: 940 } } : {}) })}\n\n`;
    res.write(chunk({ role: 'assistant', content: text }, null));
    res.write(chunk({}, 'stop'));
    return res.end('data: [DONE]\n\n');
  });
});

/** One start of the window on the shared data folder. `phase` tells the window script which part to check. */
function runWindow(phase) {
  return new Promise((resolve) => {
    const env = { ...process.env, EXYLE_SELFTEST: path.join(__dirname, 'selftest-voice-buttons.js'), EXYLE_SELFTEST_OUT: out, EXYLE_DATA_DIR: data, EXYLE_TEST_SCRIPT: phase, EXYLE_UPDATES: 'off' };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELEVENLABS_API_KEY;
    delete env.EXYLE_UPDATE_URL;
    delete env.EXYLE_UPDATE_TEST;
    const file = path.join(out, 'result.json');
    fs.rmSync(file, { force: true });
    const child = spawn(require('electron'), [path.join(__dirname, '..')], { env, stdio: 'inherit' });
    const timer = setTimeout(() => child.kill(), 5 * 60 * 1000);
    child.on('exit', (status) => {
      clearTimeout(timer);
      const result = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { ok: false, error: `Electron exited ${status} without a result` };
      if (fs.existsSync(file)) fs.renameSync(file, path.join(out, `result-${phase}.json`));
      resolve({ ...result, ok: Boolean(result.ok) && status === 0, exit: status });
    });
  });
}

async function main(port) {
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ gatewayURL: `http://127.0.0.1:${port}/v1`, apiKeyPlain: KEY, workspace: project, projects: [project], places: 1, control: 'ask', agent: 'chat', remote: false }));
  const only = await runWindow('only');
  gateway.close();
  if (typeof gateway.closeAllConnections === 'function') gateway.closeAllConnections();
  const result = { ok: only.ok, only, gateway: { port, calls: [...new Set(seen)] } };
  console.log(JSON.stringify(result, null, 2));
  console.log(`screenshots: ${out}`);
  process.exit(result.ok ? 0 : 1);
}

function listen(port) {
  if (port > 8949) {
    console.error('No free port in 8941-8949 for the stand-in gateway.');
    process.exit(2);
  }
  const taken = () => {
    gateway.removeListener('listening', started);
    listen(port + 1);
  };
  const started = () => {
    gateway.removeListener('error', taken);
    main(port);
  };
  gateway.once('error', taken);
  gateway.once('listening', started);
  gateway.listen(port, '127.0.0.1');
}

listen(8941);
