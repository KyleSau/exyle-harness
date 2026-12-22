'use strict';
// Off-screen check of the sidebar by folder, the resizable tasks list and side panel, and the system monitor, in the
// real window with a real engine. Two project folders (alpha, beta) get tasks. A stand-in gateway on this computer
// (127.0.0.1, the first free port of 8981-8989) lists models, says what the account has, and answers each task with a
// line chosen by its words. The window opens twice on the same temp data folder: the second start checks what the
// first one left (the widths, the monitor closed, the other folder's tasks). Nothing leaves this computer, remote
// control is off, and the window never takes focus. See selftest-layout.js for what is checked.
//
//   node test/run-layout-selftest.js [outDir]
//   node test/run-layout-selftest.js outDir --workspace  (home, composer, search and Settings)
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-layout-'));
const out = path.resolve(process.argv[2] || path.join(root, 'out'));
fs.mkdirSync(out, { recursive: true });
const alpha = path.join(root, 'alpha');
const beta = path.join(root, 'beta');
for (const dir of [alpha, beta]) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${path.basename(dir)}\n`);
}

const KEY = 'sk-acct-layout-8981';
const MODELS = [
  { id: 'deepseek-v4.1-flash-abliterated', object: 'model', owned_by: 'exyle', name: 'DeepSeek V4.1 Flash 1214 Abliterated', input_modalities: ['text'], intelligence_index: 41, price: { input: 0.3, cached_input: 0.03, output: 1.2 }, needs_plan: false },
  { id: 'glm-5.3-abliterated', object: 'model', owned_by: 'exyle', name: 'GLM 5.3 Abliterated', input_modalities: ['text'], intelligence_index: 32, price: { input: 0.6, cached_input: 0.1, output: 2.2 }, needs_plan: false },
];
const ME = { id: 1, email: 'owner@example.test', plan: 'plus', plan_name: 'Plus', credits: 21000, plan_credits: 21000, extra_credits: 0, month_spend: 0, monthly_cap: null, allow_open: true, unlimited: false, open_model: false, levels: true, message_credits: 3, message_tokens: 3100, factor: 5 };
// The tasks selftest-layout.js sends, and what the stand-in model says back.
const ANSWERS = [
  [/release notes/i, 'Here is a first draft of the release notes, grouped by feature.'],
  [/login page/i, 'The login page now says plainly when the password is wrong.'],
  [/release checklist/i, 'The release checklist is in CHECKLIST.md, one line per step.'],
  [/photo folder/i, 'The photos are sorted into folders by month. Nothing was deleted.'],
  [/weekend/i, 'Two ideas: a coastal walk on Saturday and the food market on Sunday.'],
];
const seen = [];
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
    const asked = (body.messages || []).filter((m) => m.role === 'user').map((m) => JSON.stringify(m.content)).join('\n');
    const text = (ANSWERS.find(([re]) => re.test(asked)) || [null, 'Done.'])[1];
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
    const script = phase === 'workspace' ? 'selftest-workspace.js' : 'selftest-layout.js';
    const env = { ...process.env, EXYLE_SELFTEST: path.join(__dirname, script), EXYLE_SELFTEST_OUT: out, EXYLE_DATA_DIR: path.join(root, 'data'), EXYLE_TEST_SCRIPT: phase };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELEVENLABS_API_KEY;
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
  const data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ gatewayURL: `http://127.0.0.1:${port}/v1`, apiKeyPlain: KEY, workspace: alpha, projects: [alpha, beta], places: 1, control: 'ask', agent: 'build', remote: false }));
  if (process.argv.includes('--workspace')) {
    const result = await runWindow('workspace');
    gateway.close();
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok && !result.shotError ? 0 : 1);
  }
  const first = await runWindow('first');
  const again = first.ok ? await runWindow('again') : { ok: false, error: 'not run: the first start failed' };
  gateway.close();
  const result = { ok: first.ok && again.ok, first, again, gateway: { port, calls: [...new Set(seen)] }, folders: { alpha, beta } };
  console.log(JSON.stringify(result, null, 2));
  console.log(`screenshots: ${out}`);
  process.exit(result.ok ? 0 : 1);
}

function listen(port) {
  if (port > 8989) {
    console.error('No free port in 8981-8989 for the stand-in gateway.');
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

listen(8981);
