'use strict';
// Off-screen check of the one app in the real window: signed in to a stand-in gateway on this computer that lists
// models by name and says the account is unlimited; the Model and mode menus, Chat with no tools, a pasted picture
// to a model that reads pictures, a message that steers a working task, and a slash command (/init). The window
// never takes focus.
//
//   node test/run-models-selftest.js [outDir]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-models-'));
const out = path.resolve(process.argv[2] || path.join(root, 'out'));
fs.mkdirSync(out, { recursive: true });
const project = path.join(root, 'project');
fs.mkdirSync(project, { recursive: true });

const KEY = 'sk-acct-selftest-31337';
const MODELS = [
  { id: 'exyle', object: 'model', owned_by: 'exyle', description: 'exyle: picks the model for each request' },
  { id: 'pic-model', object: 'model', owned_by: 'exyle', name: 'Pic Model', input_modalities: ['text', 'image'], price: { input: 0.3, cached_input: 0.03, output: 1.2 }, needs_plan: false },
  { id: 'text-model', object: 'model', owned_by: 'exyle', name: 'Text Model', input_modalities: ['text'], price: { input: 2.7, cached_input: 0.42, output: 5.4 }, needs_plan: true },
  // Exyle Fusion is left out of the menu for now, even when a gateway lists it.
  { id: 'exyle-fusion', object: 'model', owned_by: 'exyle', name: 'Exyle Fusion (multi model)', input_modalities: ['text', 'image'], price: { input: 0.3, cached_input: 0.03, output: 1.2 }, needs_plan: false, plan: 'free', fusion: true },
];
const ME = { id: 1, email: 'owner@example.test', plan: 'free', plan_name: 'Free', credits: 0, plan_credits: 0, extra_credits: 0, month_spend: 0, monthly_cap: null, allow_open: true, unlimited: true, open_model: false, levels: true, message_credits: 3, message_tokens: 3100, factor: 5 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const seen = [];
const gateway = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    seen.push({ url: req.url, auth: req.headers.authorization || '', raw });
    const json = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/v1/models') return json({ object: 'list', data: MODELS });
    if (req.url === '/v1/me') return json(ME);
    let body = {};
    try { body = JSON.parse(raw); } catch {}
    const all = JSON.stringify(body.messages || []);
    const last = (body.messages || []).filter((m) => m.role === 'user').map((m) => JSON.stringify(m.content)).pop() || '';
    if (/SLOW-TASK/.test(last) && !/STEER-7731/.test(all) && Array.isArray(body.tools) && body.tools.length) await sleep(6000);
    const text = /STEER-7731/.test(last) ? 'Steered: changing course.' : /SLOW-TASK/.test(last) ? 'Slow part done.'
      : all.includes('SELFTEST-ARG-5150') ? 'Init command answered.' : /PICTURE-CHECK/.test(last) ? 'A tiny picture.' : 'Hello from the gateway.';
    if (body.stream !== true) return json({ id: 'c1', object: 'chat.completion', created: 0, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta, finish) => `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } } : {}) })}\n\n`;
    res.write(chunk({ role: 'assistant', content: text }, null));
    res.write(chunk({}, 'stop'));
    res.end('data: [DONE]\n\n');
  });
});

gateway.listen(0, '127.0.0.1', () => {
  const data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  // Signed in, on the stand-in gateway, with settings left over from the retired developer mode.
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ gatewayURL: `http://127.0.0.1:${gateway.address().port}/v1`, apiKeyPlain: KEY, workspace: project, places: 1, developer: true, devBaseURL: 'https://old.test/v1', devModels: 'old', devKeyPlain: 'sk-old-dev-key' }));
  const env = { ...process.env, EXYLE_SELFTEST: path.join(__dirname, 'selftest-models.js'), EXYLE_SELFTEST_OUT: out, EXYLE_DATA_DIR: data };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require('electron'), [path.join(__dirname, '..')], { env, stdio: 'inherit' });
  const timer = setTimeout(() => child.kill(), 240000);
  child.on('exit', (status) => {
    clearTimeout(timer);
    gateway.close();
    const file = path.join(out, 'result.json');
    const result = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { ok: false, error: `Electron exited ${status} without a result` };
    const chats = seen.filter((s) => s.url === '/v1/chat/completions').map((s) => ({ ...s, body: JSON.parse(s.raw || '{}') }));
    const find = (mark) => chats.find((c) => JSON.stringify(c.body.messages).includes(mark));
    const chat = find('CHAT-MODE');
    const pic = find('PICTURE-CHECK');
    const steer = chats.map((c) => JSON.stringify(c.body.messages)).find((m) => m.includes('STEER-7731'));
    const checks = {
      keyAddedByForwarder: chats.length > 0 && chats.every((c) => c.auth === `Bearer ${KEY}`),
      chatModel: chat && chat.body.model,
      // Chat touches nothing on the computer: at most the web (including the local superbot-tools that only read the web), pictures and video (exyle's own), and skills (instructions only).
      chatTools: chat && (chat.body.tools || []).map((t) => t.function.name).sort(),
      chatHadNoComputerTools: Boolean(chat) && (chat.body.tools || []).every((t) => ['search_web', 'webfetch', 'media_create_image', 'media_make_video', 'skill'].includes(t.function.name) || /^sbt_(web_search|papers_search|repo_search|image_search|deep_research|fetch_|scrape_js|crawl_site|site_map|brand_profile|archive_|cdx_index|catalog|doctor|github_api|search_tools|ToolSearch)/.test(t.function.name)),
      pictureModel: pic && pic.body.model,
      pictureSent: Boolean(pic) && /data:image\/png;base64,/.test(JSON.stringify(pic.body.messages)),
      steeredInSameTask: Boolean(steer) && /SLOW-TASK[\s\S]*STEER-7731/.test(steer),
      commandReached: chats.some((c) => c.raw.includes('SELFTEST-ARG-5150') && c.raw.includes('AGENTS.md')),
      oldDevSettingsGone: !/devKey|devBaseURL|sk-old-dev-key/.test(fs.readFileSync(path.join(data, 'settings.json'), 'utf8')),
    };
    Object.assign(result, checks);
    if (!checks.keyAddedByForwarder || checks.chatModel !== 'text-model' || !checks.chatHadNoComputerTools || checks.pictureModel !== 'pic-model' || !checks.pictureSent || !checks.steeredInSameTask || !checks.commandReached || !checks.oldDevSettingsGone) result.ok = false;
    console.log(JSON.stringify(result, null, 2));
    console.log(`screenshots: ${out}`);
    process.exit(result.ok ? 0 : 1);
  });
});
