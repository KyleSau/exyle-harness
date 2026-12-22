'use strict';
// Off-screen check of Swarm in the real window (selftest-swarm.js says what it does), on the real agent engine, signed
// in to a stand-in gateway on this computer (the first free port of 8971-8979) that answers as the model with scripted
// steps: a planner's plan of three parts, a worker that writes a file in its part, one that asks to run a command
// (echo, in the new project folder), one that works until it is stopped, a checker and a summary. Remote control is
// off; the data folder and the project folder are new and are deleted after a run that passed. The window never takes
// focus and nothing is copied to the clipboard.
//
//   node test/run-swarm-selftest.js [outDir]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFile } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-swarm-selftest-'));
const out = path.resolve(process.argv[2] || path.join(root, 'out'));
fs.mkdirSync(out, { recursive: true });
const project = path.join(root, 'project');
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(project, 'README.md'), '# Swarm self-test\n');
const data = path.join(root, 'data');
fs.mkdirSync(data, { recursive: true });

const KEY = 'sk-acct-selftest-swarm-3141';
const MODELS = [{ id: 'text-model', object: 'model', owned_by: 'exyle', name: 'Text Model', input_modalities: ['text'], price: { input: 1, cached_input: 0.1, output: 2 }, needs_plan: false }];
// A paid plan that is on: Swarm is open to it (the window checks the plan, main asks /v1/me again).
const ME = { id: 1, email: 'owner@example.test', plan: 'pro', plan_name: 'Pro', plan_status: 'active', credits: 387300, month_spend: 0, monthly_cap: null, allow_open: false, unlimited: false, open_model: false, levels: true, message_credits: 3, message_tokens: 3100, factor: 5 };

const seen = [];
const st = { calls: [], hangOpen: 0, hangClosed: 0, toolResults: {}, summarySawReports: false };
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => (p && p.text) || '').join('') : '');
const t0 = Date.now();

const gateway = http.createServer((req, res) => {
  seen.push(`${req.method} ${req.url}`);
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const json = (status, o) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    if (req.method === 'GET' && req.url === '/v1/models') return json(200, { object: 'list', data: MODELS });
    if (req.method === 'GET' && req.url === '/v1/me') return json(200, ME);
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return json(404, { error: { message: 'not in this test' } });
    let body = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {}
    const msgs = body.messages || [];
    const system = msgs.filter((m) => m.role === 'system').map((m) => textOf(m.content)).join('\n');
    const users = msgs.filter((m) => m.role === 'user').map((m) => textOf(m.content)).join('\n');
    const tools = msgs.filter((m) => m.role === 'tool').map((m) => textOf(m.content));
    const role = /You are the planner of a swarm/.test(system) ? 'plan' : /You are one agent in a swarm/.test(system) ? 'worker'
      : /You check the work of a swarm/.test(system) ? 'check' : /A swarm of agents just worked/.test(system) ? 'summary' : /title/i.test(system) ? 'title' : 'other';
    const marker = (/WORKER-([A-Z]+)/.exec(users) || [])[1] || '';
    st.calls.push({ at: Date.now() - t0, role, marker, step: tools.length });
    if (role === 'worker' && tools.length) (st.toolResults[marker] ||= []).push(tools[tools.length - 1].slice(0, 400));

    const model = body.model || 'text-model';
    const chunk = (delta, finish) => `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model, choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } } : {}) })}\n\n`;
    const say = (text) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(chunk({ role: 'assistant', content: text }, null));
      res.write(chunk({}, 'stop'));
      res.end('data: [DONE]\n\n');
    };
    const tool = (name, args) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${Math.random().toString(36).slice(2, 10)}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, null));
      res.write(chunk({}, 'tool_calls'));
      res.end('data: [DONE]\n\n');
    };

    if (role === 'plan') {
      return say(`Plan:\n\`\`\`json\n${JSON.stringify({
        goal: 'Three small parts for the self-test',
        tasks: [
          { id: 'a', title: 'Write the notes file', brief: 'WORKER-A: write a.txt.', scope: ['a.txt'], deps: [], kind: 'edit' },
          { id: 'b', title: 'Run the check command', brief: 'WORKER-B: run the echo command, then report.', scope: ['b.txt'], deps: [], kind: 'test' },
          { id: 'c', title: 'Read every page slowly', brief: 'WORKER-C: work until stopped.', scope: ['c.txt'], deps: [], kind: 'research' },
        ],
        check: true,
      })}\n\`\`\``);
    }
    if (role === 'worker') {
      const step = tools.length;
      if (marker === 'C') {
        // Works until it is stopped: a long answer that never ends, until the engine hangs up.
        st.hangOpen += 1;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(chunk({ role: 'assistant', content: 'Reading' }, null));
        const tick = setInterval(() => res.write(chunk({ content: '.' }, null)), 500);
        res.on('close', () => {
          clearInterval(tick);
          st.hangClosed += 1;
        });
        return undefined;
      }
      if (marker === 'A') return step === 0 ? tool('write', { filePath: path.join(project, 'a.txt'), content: 'A was here\n' }) : say('Changed: a.txt. Checked: it holds one line. Left: none.');
      if (marker === 'B') return step === 0 ? tool('bash', { command: 'echo swarm-b-ran', description: 'Print a line' }) : say(`Changed: nothing. Checked: the command ${/swarm-b-ran/.test(tools.join('\n')) ? 'printed swarm-b-ran' : 'did not run'}. Left: none.`);
      return say('Changed: nothing. Left: no marker.');
    }
    if (role === 'check') return say('Checked: a.txt. Fixed: nothing. Left: none.');
    if (role === 'summary') {
      st.summarySawReports = /<swarm-reports>/.test(users);
      return say('SWARM-UI-SUMMARY-OK: Part A wrote a.txt, Part B ran its command, Part C was stopped.');
    }
    if (role === 'title') return say('Swarm self-test');
    return say('ok');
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
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ gatewayURL: `http://127.0.0.1:${port}/v1`, apiKeyPlain: KEY, workspace: project, projects: [project], places: 1, remote: false, remoteChosen: true, modelMenu: 1, model: 'text-model', control: 'ask' }));
  const env = { ...process.env, EXYLE_SELFTEST: path.join(__dirname, 'selftest-swarm.js'), EXYLE_SELFTEST_OUT: out, EXYLE_DATA_DIR: data };
  delete env.ELECTRON_RUN_AS_NODE;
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
    // What the engine did, seen from the gateway's side and in the project folder.
    const a = fs.existsSync(path.join(project, 'a.txt')) ? fs.readFileSync(path.join(project, 'a.txt'), 'utf8') : null;
    const checks = {
      'Part A wrote a.txt': a === 'A was here\n',
      'Part B saw its command print swarm-b-ran': (st.toolResults.B || []).some((t) => /swarm-b-ran/.test(t)),
      'Part C was stopped (its model call was hung up)': st.hangOpen >= 1 && st.hangClosed === st.hangOpen,
      'the planner, the check and the summary were asked': ['plan', 'check', 'summary'].every((r) => st.calls.some((c) => c.role === r)),
      'the summary got the reports': st.summarySawReports,
    };
    result.runner = checks;
    result.modelCalls = st.calls.map((c) => `${c.role}${c.marker ? ` ${c.marker}` : ''} step ${c.step}`);
    result.gatewayCalls = [...new Set(seen)];
    result.port = port;
    if (Object.values(checks).some((v) => !v)) result.ok = false;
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
