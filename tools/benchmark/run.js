'use strict';
// Windows only. Run from the repo root with node desktop/tools/benchmark/run.js
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');

// The installed agent, renderer and tool servers are real. Only the HTTP gateway is simulated.
function mockGateway(requests) {
  return http.createServer(async (req, res) => {
    const route = req.url.split('?')[0];
    const json = value => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    const id = 'deepseek-v4.1-flash-abliterated';
    if (route === '/v1/models') return json({ object: 'list', data: [
      { id, object: 'model', name: 'Benchmark', input_modalities: ['text'], owned_by: 'exyle' },
    ] });
    if (route === '/v1/me') return json({
      id: 1, email: 'bench@example.test', plan: 'plus', plan_name: 'Plus',
      credits: 21000, plan_credits: 21000, message_credits: 3, message_tokens: 3100, factor: 5,
    });
    if (route === '/v1/remote/devices') return json({ devices: [] });
    if (route !== '/v1/chat/completions') return res.writeHead(404).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body;
    try { body = JSON.parse(Buffer.concat(chunks)); } catch { return res.writeHead(400).end(); }
    const main = Boolean(body.tools?.length);
    requests.push({ at: Date.now(), stream: body.stream, tools: body.tools?.length || 0 });
    const common = { id: 'c' + requests.length, created: 0, model: body.model };
    if (!body.stream) return json({ ...common, object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Sample' }, finish_reason: 'stop' }] });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({ ...common,
      object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    emit({ role: 'assistant', content: main ? 'BenchStart\n\n' : 'Sample' });
    if (main) {
      for (let i = 1; i <= 120 && !res.destroyed; i++) {
        await sleep(50);
        emit({ content: i % 10 === 0 ? 'sample.\n\n' : 'sample ' });
      }
      emit({ content: 'BenchDone' });
    }
    emit({}, 'stop');
    res.end('data: [DONE]\n\n');
  });
}

async function bench(mode, file, exe) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-bench-'));
  const data = path.join(root, 'data');
  const project = path.join(root, 'project');
  fs.mkdirSync(data);
  fs.mkdirSync(project);
  const requests = [];
  const server = mockGateway(requests);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const signedIn = ['chat', 'project', 'effects', 'soak'].includes(mode);
  const blank = mode === 'blank';
  try {
    fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({
      gatewayURL: 'http://127.0.0.1:' + server.address().port + '/v1',
      workspace: mode === 'project' ? project : '', places: 1, control: 'ask',
      remote: false, remoteChosen: true, notifyDone: false, notifyAsk: false, chime: 'off',
      ...(signedIn ? { apiKeyPlain: 'sk-acct-benchmark-local-only' } : {}),
    }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(EXYLE_|ELECTRON_|OPENCODE_|NODE_OPTIONS$)|(?:API_KEY|TOKEN|SECRET|PASSWORD)$/i.test(key)));
    Object.assign(env, { EXYLE_DATA_DIR: data, EXYLE_SELFTEST_OUT: root,
      EXYLE_SELFTEST: path.join(__dirname, 'window.js'), EXYLE_TEST_SCRIPT: mode, EXYLE_UPDATES: 'off' });
    const workers = mode.startsWith('tools-');
    const program = workers ? process.execPath : blank ? require('electron') : exe;
    const args = workers ? [path.join(__dirname, 'tools.js'), mode, exe] : blank ? [path.join(__dirname, 'blank.js')] : [];
    const start = Date.now();
    const child = spawn(program, args, { env, cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
    const exited = once(child, 'exit');
    const sampler = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
      path.join(__dirname, 'sample.ps1'), '-RootId', String(child.pid)],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
    let raw = '';
    sampler.stdout.setEncoding('utf8').on('data', chunk => { raw += chunk; });
    const timer = setTimeout(() => child.kill(), 190000);
    let status;
    try {
      const [[appCode], [sampleCode]] = await Promise.all([exited, once(sampler, 'close')]);
      status = { appCode, sampleCode };
    } finally {
      clearTimeout(timer);
    }
    const resultPath = path.join(root, 'result.json');
    const result = fs.existsSync(resultPath) ? JSON.parse(fs.readFileSync(resultPath)) : { error: 'No app result' };
    const samples = raw.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    const record = { mode, start, pid: child.pid, ...status, ...result, requests, samples };
    fs.writeFileSync(file, JSON.stringify(record));
    console.log(mode, status, result, requests, samples.length + ' samples');
    if (status.appCode || status.sampleCode || !result.ok || !samples.length ||
        signedIn !== Boolean(result.marks.first || result.marks.still)) throw new Error('Invalid benchmark run. See ' + file);
  } finally {
    server.close();
    server.closeAllConnections();
    // Only this run's newly created temporary directory, never a caller-supplied profile.
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
}

async function main() {
  if (process.platform !== 'win32') throw new Error('Requires Windows performance counters');
  const [count = '3', ...requested] = process.argv.slice(2);
  const modes = ['blank', 'signed-out', 'chat', 'project'];
  const supported = [...modes, 'effects', 'soak', 'tools-electron', 'tools-node'];
  if (!/^[1-9]$/.test(count) || !requested.every(m => supported.includes(m)) || new Set(requested).size !== requested.length) {
    throw new Error('Usage: node run.js [1-9] [' + supported.join(' ') + ']');
  }
  const exe = process.env.EXYLE_TEST_APP || path.join(process.env.LOCALAPPDATA, 'Programs', 'exyle', 'Exyle.exe');
  const dir = path.resolve(__dirname, '../../../scratch/benchmark-' + Date.now());
  fs.mkdirSync(dir, { recursive: true });
  console.log('Results', dir);
  for (let n = 1; n <= Number(count); n++) {
    for (const mode of requested.length ? requested : modes) {
      await bench(mode, path.join(dir, mode + '-' + n + '.json'), exe);
    }
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
