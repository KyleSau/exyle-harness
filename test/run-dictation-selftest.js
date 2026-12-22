'use strict';
// Off-screen check of dictation in the message box (renderer/dictation-ui.js, main/dictation.js): the microphone
// button asks before the first download, records with a moving waveform, and puts what was said into the box without
// sending it; Enter finishes, Esc throws a recording away. One start of the real window and engine against a stand-in
// gateway and a stand-in model host on this computer (127.0.0.1); the microphone is Chromium's stand-in device playing
// a recorded sentence. Nothing leaves this computer and the window never takes focus. Screenshots go to the out folder.
//
//   node test/run-dictation-selftest.js <models> <speech.wav> "<what it says>" [outDir]
//
// <models> holds the base model's files as huggingface.co lays them out: <models>/onnx-community/whisper-base/
// config.json, .../onnx/encoder_model_quantized.onnx and the rest of src/dictation/models.json's list (80 MB; the app
// itself uses the small model, which is slower to load). <speech.wav>: 16-bit PCM, a few seconds of one sentence.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const [models, wav, said, outArg] = process.argv.slice(2);
if (!models || !wav || !said || !fs.existsSync(models) || !fs.existsSync(wav)) {
  console.error('usage: node test/run-dictation-selftest.js <models> <speech.wav> "<what it says>" [outDir]');
  process.exit(2);
}
const MODEL = require('../src/dictation/models.json').base;
for (const f of MODEL.files) {
  const file = path.join(models, ...MODEL.id.split('/'), ...f.name.split('/'));
  if (!fs.existsSync(file) || fs.statSync(file).size !== f.size) {
    console.error(`missing or the wrong size: ${file}`);
    process.exit(2);
  }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-dictation-'));
const out = path.resolve(outArg || path.join(root, 'out'));
fs.mkdirSync(out, { recursive: true });
const project = path.join(root, 'alpha');
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(project, 'README.md'), '# alpha\n');
const data = path.join(root, 'data');

const KEY = 'sk-acct-dictation-8961';
const MODELS = [
  { id: 'deepseek-v4.1-flash-abliterated', object: 'model', owned_by: 'exyle', name: 'DeepSeek V4.1 Flash 1214 Abliterated', input_modalities: ['text'], intelligence_index: 41, price: { input: 0.3, cached_input: 0.03, output: 1.2 }, needs_plan: false },
];
const ME = { id: 1, email: 'owner@example.test', plan: 'plus', plan_name: 'Plus', credits: 21000, plan_credits: 21000, extra_credits: 0, month_spend: 0, monthly_cap: null, allow_open: true, unlimited: false, open_model: false, levels: true, message_credits: 3, message_tokens: 3100, factor: 5 };
const seen = [];
const gateway = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    const url = req.url.split('?')[0];
    seen.push(`${req.method} ${url}`);
    const json = (o, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    if (url === '/v1/models') return json({ object: 'list', data: MODELS });
    if (url === '/v1/me') return json(ME);
    if (url === '/v1/remote/devices') return json({ devices: [] });
    return json({ error: { message: 'Not here: dictation sends nothing.' } }, 404);
  });
});

// The model's files, laid out as huggingface.co serves them, at about 20 MB a second so that the download runs
// while the first recording does (as it would at home).
const fetched = [];
const modelHost = http.createServer((req, res) => {
  const prefix = `/${MODEL.id}/resolve/${MODEL.revision}/`;
  const name = req.url.startsWith(prefix) ? decodeURIComponent(req.url.slice(prefix.length).split('?')[0]) : '';
  const f = MODEL.files.find((x) => x.name === name);
  if (!f) {
    res.writeHead(404);
    return res.end();
  }
  fetched.push(name);
  const file = path.join(models, ...MODEL.id.split('/'), ...f.name.split('/'));
  res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': f.size });
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(1 << 20);
  let at = 0;
  const next = () => {
    if (res.destroyed) return fs.closeSync(fd);
    const n = fs.readSync(fd, buf, 0, buf.length, at);
    if (!n) {
      fs.closeSync(fd);
      return res.end();
    }
    at += n;
    res.write(Buffer.from(buf.subarray(0, n)));
    setTimeout(next, 50);
  };
  next();
});

function runWindow(modelURL) {
  return new Promise((resolve) => {
    const env = {
      ...process.env, EXYLE_SELFTEST: path.join(__dirname, 'selftest-dictation.js'), EXYLE_SELFTEST_OUT: out, EXYLE_DATA_DIR: data,
      EXYLE_UPDATES: 'off', EXYLE_TEST_DICTATION_URL: modelURL, EXYLE_TEST_DICTATION_MODEL: 'base',
    };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELEVENLABS_API_KEY;
    delete env.EXYLE_UPDATE_URL;
    delete env.EXYLE_UPDATE_TEST;
    const file = path.join(out, 'result.json');
    fs.rmSync(file, { force: true });
    const args = [
      path.join(__dirname, '..'),
      // The microphone: Chromium's stand-in device plays the sentence once, and nobody is asked for permission.
      '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${path.resolve(wav)}%noloop`,
      // The window sits off-screen; Windows would call it covered and stop its drawing (the waveform).
      '--disable-features=CalculateNativeWinOcclusion',
    ];
    const child = spawn(require('electron'), args, { env, stdio: 'inherit' });
    const timer = setTimeout(() => child.kill(), 6 * 60 * 1000);
    child.on('exit', (status) => {
      clearTimeout(timer);
      const result = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { ok: false, error: `Electron exited ${status} without a result` };
      resolve({ ...result, ok: Boolean(result.ok) && status === 0, exit: status });
    });
  });
}

/** The share of the sentence's words that are in the text, ignoring case and punctuation. */
function overlap(expected, text) {
  const words = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
  const got = new Set(words(text));
  const want = words(expected);
  return want.length ? want.filter((w) => got.has(w)).length / want.length : 0;
}

async function main(port) {
  await new Promise((r) => modelHost.listen(0, '127.0.0.1', r));
  const modelURL = `http://127.0.0.1:${modelHost.address().port}`;
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ gatewayURL: `http://127.0.0.1:${port}/v1`, apiKeyPlain: KEY, workspace: project, projects: [project], places: 1, control: 'ask', agent: 'chat', remote: false }));
  const only = await runWindow(modelURL);
  for (const s of [gateway, modelHost]) {
    s.close();
    if (typeof s.closeAllConnections === 'function') s.closeAllConnections();
  }
  const first = only.steps && only.steps.transcript && only.steps.transcript.text;
  const score = overlap(said, first);
  const checks = {
    'the first recording reads as the sentence (at least 80% of its words)': score >= 0.8,
    'the model was downloaded once: every listed file, nothing else': fetched.length === MODEL.files.length && new Set(fetched).size === MODEL.files.length,
    'nothing was sent to the gateway': !seen.some((s) => /chat\/completions|\/v1\/(audio|speech|transcri)/.test(s)),
  };
  const ok = only.ok && Object.values(checks).every(Boolean);
  const result = { ok, checks, said, first, score: Math.round(score * 100) / 100, only, fetched, gateway: { port, calls: [...new Set(seen)] } };
  console.log(JSON.stringify(result, null, 2));
  console.log(`screenshots: ${out}`);
  process.exit(ok ? 0 : 1);
}

function listen(port) {
  if (port > 8969) {
    console.error('No free port in 8961-8969 for the stand-in gateway.');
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

listen(8961);
