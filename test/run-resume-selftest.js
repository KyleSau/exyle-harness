'use strict';
// Off-screen check of what an update restart brings back (main/updater.js keepForRestart and takeResume,
// renderer/app.js resumeAfterUpdate), in the real window with a real engine, started three times on one temp data
// folder. A stand-in gateway on this computer (127.0.0.1, the first free port of 8951-8959) lists models, says what the
// account has, and answers each task; it holds the answer to the task that must still be running when the first start
// ends. Nothing leaves this computer, updates and remote control are off, and the window never takes focus.
//
//   1. "first": task A in the project is left running (its answer is held), task B is answered, and there is unsent
//      text in A, in B and in the new-task box. The window's snapshot (the same one it sends main every 2 s) comes
//      back in the result.
//   Between starts this script writes resume-after-update.json as the updater would just before the restart: the
//   real Updater, told the window's snapshot (remember) and that A runs (an engine event), writes it (keepForRestart).
//   2. "again": A is open again with its text back and goes on: the gateway gets exactly one request that ends with the
//      "go on" message, and it is A's. B and the new-task box have their text back; B is not told anything. The file is
//      gone after the read.
//   3. "stale": the same file, written 3 hours before, brings back nothing and is removed too.
// See selftest-resume.js for what the window checks.
//
//   node test/run-resume-selftest.js [outDir]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const { Updater, RESUME_FILE, RESUME_MS } = require('../src/main/updater');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-resume-'));
const out = path.resolve(process.argv[2] || path.join(root, 'out'));
fs.mkdirSync(out, { recursive: true });
const project = path.join(root, 'alpha');
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(project, 'README.md'), '# alpha\n');
const data = path.join(root, 'data');
const resumeFile = path.join(data, RESUME_FILE);

const KEY = 'sk-acct-resume-8951';
const MODELS = [
  { id: 'deepseek-v4.1-flash-abliterated', object: 'model', owned_by: 'exyle', name: 'DeepSeek V4.1 Flash 1214 Abliterated', input_modalities: ['text'], intelligence_index: 41, price: { input: 0.3, cached_input: 0.03, output: 1.2 }, needs_plan: false },
];
const ME = { id: 1, email: 'owner@example.test', plan: 'plus', plan_name: 'Plus', credits: 21000, plan_credits: 21000, extra_credits: 0, month_spend: 0, monthly_cap: null, allow_open: true, unlimited: false, open_model: false, levels: true, message_credits: 3, message_tokens: 3100, factor: 5 };
// The words of the tasks selftest-resume.js sends, and of the message the window sends to say "go on".
const HOLD = /count the lines of every file slowly/i;
const GO_ON = 'Go on from where you stopped';

const seen = [];
const held = [];
/** Each request to the model: which task (its first message from the person) and what it ended with. */
const asked = [];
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
    const first = users[0] || '';
    const last = users[users.length - 1] || '';
    if (!titling) asked.push({ first: first.slice(0, 200), last: last.slice(0, 300), goOn: last.includes(GO_ON) });
    let text = 'Done.';
    if (titling) text = HOLD.test(first) ? 'Counting lines' : 'A greeting';
    else if (last.includes(GO_ON)) text = 'Picked up where I left off: 3 files, 12 lines.';
    else if (/say hello/i.test(last)) text = 'Hello.';
    // The task that must still be running when the first start ends: its first answer never comes.
    if (!titling && HOLD.test(last) && body.stream === true) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': held\n\n');
      held.push(res);
      return undefined;
    }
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
    const env = { ...process.env, EXYLE_SELFTEST: path.join(__dirname, 'selftest-resume.js'), EXYLE_SELFTEST_OUT: out, EXYLE_DATA_DIR: data, EXYLE_TEST_SCRIPT: phase, EXYLE_UPDATES: 'off' };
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

/** What the updater writes just before an update restart, with the real Updater and a stand-in electron-updater. */
function writeAsTheUpdaterWould({ snapshot, running, at }) {
  const fake = Object.assign(new EventEmitter(), { checkForUpdates: async () => null, downloadUpdate: async () => [], quitAndInstall: () => {} });
  const u = new Updater({ autoUpdater: fake, currentVersion: '0.1.4', platform: 'win32', env: {}, logFile: path.join(root, 'updater.log'), resumeFile, now: () => at });
  u.state.version = '0.1.5';
  u.remember(snapshot);
  for (const id of running) u.noteEngineEvent({ type: 'session.status', properties: { sessionID: id, status: { type: 'busy' } } });
  u.keepForRestart();
  return fs.existsSync(resumeFile) ? JSON.parse(fs.readFileSync(resumeFile, 'utf8')) : null;
}

async function main(port) {
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ gatewayURL: `http://127.0.0.1:${port}/v1`, apiKeyPlain: KEY, workspace: project, projects: [project], places: 1, control: 'ask', agent: 'build', remote: false }));
  const steps = {};
  const check = (name, ok, detail) => (steps[name] = { ok: Boolean(ok), ...(detail || {}) });

  const first = await runWindow('first');
  for (const r of held.splice(0)) r.destroy();
  const ids = (first && first.ids) || {};
  let again = { ok: false, error: 'not run: the first start failed' };
  let stale = { ok: false, error: 'not run: an earlier start failed' };
  if (first.ok) {
    const wrote = writeAsTheUpdaterWould({ snapshot: first.snapshot, running: [ids.A], at: Date.now() });
    check('the updater writes the work down before the restart', wrote && wrote.busy.includes(ids.A) && wrote.snapshot && wrote.snapshot.current === ids.A && wrote.snapshot.drafts.length === 3, { wrote });
    const before = asked.length;
    again = await runWindow('again');
    const goOn = asked.slice(before).filter((a) => a.goOn);
    check('exactly one "go on" reaches the model, and it is the running task\'s', goOn.length === 1 && HOLD.test(goOn[0].first), { goOn });
    check('the file is gone after the restart read it', !fs.existsSync(resumeFile));

    if (again.ok) {
      const old = writeAsTheUpdaterWould({ snapshot: { ...first.snapshot, current: ids.B }, running: [ids.A], at: Date.now() - (RESUME_MS + 60 * 60 * 1000) });
      check('a file from 3 hours before is written', Boolean(old) && Date.now() - old.at > RESUME_MS, { at: old && old.at });
      const beforeStale = asked.length;
      stale = await runWindow('stale');
      const late = asked.slice(beforeStale).filter((a) => a.goOn);
      check('a file older than 2 hours brings back nothing', late.length === 0, { late });
      check('the old file is removed too', !fs.existsSync(resumeFile));
    }
  }
  gateway.close();
  if (typeof gateway.closeAllConnections === 'function') gateway.closeAllConnections();
  const failed = Object.entries(steps).filter(([, s]) => !s.ok).map(([k]) => k);
  const result = { ok: first.ok && again.ok && stale.ok && !failed.length, failed, steps, first, again, stale, gateway: { port, calls: [...new Set(seen)], asked } };
  console.log(JSON.stringify(result, null, 2));
  console.log(`results: ${out}`);
  process.exit(result.ok ? 0 : 1);
}

function listen(port) {
  if (port > 8959) {
    console.error('No free port in 8951-8959 for the stand-in gateway.');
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

listen(8951);
