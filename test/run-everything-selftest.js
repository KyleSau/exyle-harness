'use strict';
// Off-screen check of chats, pictures, voice and projects in the real window, against a stand-in gateway on this
// computer (nothing reaches exyle.ai, the picture host or the voice service):
//   1. the app opens on a new chat with no folder; a chat asks for a picture, the agent calls media_create_image,
//      the stand-in gateway's /v1/images answers, and the picture is shown in the conversation
//   2. Talk: the 18+ voice notice, then a call inside the conversation (its bar with the orb) and a stand-in voice
//      service (EXYLE_TEST_VOICE=stub) that greets, speaks and asks for a picture through the voice tool
//   3. a project: a folder opened before is opened again, a Code task runs there, and the chat is still listed
// The window never takes focus. The fake microphone is Chromium's own (--use-fake-device-for-media-stream).
//
//   node test/run-everything-selftest.js [outDir] [--character path\to\default.vrm]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');

const args = process.argv.slice(2);
const ci = args.indexOf('--character');
const character = ci >= 0 ? args.splice(ci, 2)[1] : '';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-everything-'));
const out = path.resolve(args[0] || path.join(root, 'out'));
fs.mkdirSync(out, { recursive: true });
const project = path.join(root, 'my-site');
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(project, 'index.html'), '<h1>Ember</h1>\n');

/** A small PNG: a dusk sky over the sea, so the picture in the screenshot is plainly a picture. */
function picture(w = 192, h = 128) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const i = y * (w * 3 + 1) + 1 + x * 3;
      const sea = y > h * 0.62;
      const sun = (x - w * 0.62) ** 2 + (y - h * 0.55) ** 2 < 260;
      const t = y / h;
      raw[i] = sun ? 255 : sea ? 30 + 40 * t : 250 - 120 * t;
      raw[i + 1] = sun ? 200 : sea ? 50 + 30 * t : 120 - 60 * t;
      raw[i + 2] = sun ? 120 : sea ? 90 + 50 * t : 110 + 60 * t;
      if (!sea && x > w * 0.2 && x < w * 0.24 && y > h * 0.3) raw[i] = raw[i + 1] = raw[i + 2] = 235; // the lighthouse
    }
  }
  const crc = (buf) => {
    let c = ~0;
    for (const b of buf) {
      c ^= b;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return ~c >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const KEY = 'sk-acct-selftest-everything';
const ME = { id: 1, email: 'owner@example.test', plan: 'pro', plan_name: 'Pro', credits: 0, plan_credits: 9000, extra_credits: 0, month_spend: 0, monthly_cap: null, allow_open: true, unlimited: false, open_model: false, levels: true, message_credits: 3, message_tokens: 3100, factor: 5 };
const seen = [];
const gateway = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', raw });
    const json = (o, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.headers.authorization !== `Bearer ${KEY}`) return json({ error: { code: 'invalid_api_key', message: 'Missing or unknown API key.' } }, 401);
    if (req.url === '/v1/models') return json({ object: 'list', data: [{ id: 'exyle', object: 'model', owned_by: 'exyle' }] });
    if (req.url === '/v1/me') return json(ME);
    if (req.url === '/v1/images') return json({ id: 'img_selftest', image: 'data:image/png;base64,' + picture().toString('base64'), mime: 'image/png', width: 192, height: 128, style: 'realistic', ai_generated: true, exyle: { credits: 0, free: true, free_left: 1 } });
    if (req.url === '/v1/voice/start') return json({ url: 'wss://api.elevenlabs.io/v1/convai/conversation?agent_id=stub&conversation_signature=stub', expires_in: 900, max_seconds: 300, exyle: { left_today: 4 } });
    if (req.url === '/v1/voice/end') return json({ seconds_left: 240 });
    if (req.url !== '/v1/chat/completions') return json({ error: { code: 'not_found', message: 'No such route.' } }, 404);
    let body = {};
    try { body = JSON.parse(raw); } catch {}
    const msgs = body.messages || [];
    const all = JSON.stringify(msgs);
    const last = msgs.filter((m) => m.role === 'user').map((m) => JSON.stringify(m.content)).pop() || '';
    const tools = (body.tools || []).map((t) => t.function && t.function.name);
    let reply = { content: 'Hello from the gateway.' };
    if (/PICTURE-PLEASE/.test(last) && !msgs.some((m) => m.role === 'tool')) {
      reply = tools.includes('media_create_image')
        ? { tool: { name: 'media_create_image', args: { prompt: 'a lighthouse at dusk, oil painting', style: 'realistic', request: 'a lighthouse at dusk' } } }
        : { content: `NO-PICTURE-TOOL ${tools.join(',')}` };
    } else if (/PICTURE-PLEASE/.test(last)) reply = { content: 'Here is your lighthouse at dusk.' };
    else if (/PROJECT-HELLO/.test(all)) reply = { content: 'Working in the folder now.' };
    if (body.stream !== true) return json({ id: 'c1', object: 'chat.completion', created: 0, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: reply.content || 'Picture' }, finish_reason: 'stop' }] });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta, finish) => `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } } : {}) })}\n\n`;
    if (reply.tool) {
      res.write(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_pic_1', type: 'function', function: { name: reply.tool.name, arguments: JSON.stringify(reply.tool.args) } }] }, null));
      res.write(chunk({}, 'tool_calls'));
    } else {
      res.write(chunk({ role: 'assistant', content: reply.content }, null));
      res.write(chunk({}, 'stop'));
    }
    res.end('data: [DONE]\n\n');
  });
});

gateway.listen(0, '127.0.0.1', () => {
  const data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  // Signed in, no folder open, one folder opened before, the voice notice not yet seen.
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ gatewayURL: `http://127.0.0.1:${gateway.address().port}/v1`, apiKeyPlain: KEY, workspace: '', projects: [project], places: 1, modelMenu: 1, model: 'exyle' }));
  if (character && fs.existsSync(character)) {
    fs.mkdirSync(path.join(data, 'avatars'), { recursive: true });
    fs.copyFileSync(character, path.join(data, 'avatars', 'default.vrm'));
  }
  const env = { ...process.env, EXYLE_SELFTEST: path.join(__dirname, 'selftest-everything.js'), EXYLE_SELFTEST_OUT: out, EXYLE_DATA_DIR: data, EXYLE_TEST_VOICE: 'stub', EXYLE_TEST_VOICE_TOOL: 'create_image', EXYLE_TEST_PROJECT: project };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require('electron'), [path.join(__dirname, '..'), '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'], { env, stdio: 'inherit' });
  const timer = setTimeout(() => child.kill(), 300000);
  child.on('exit', (status) => {
    clearTimeout(timer);
    gateway.close();
    const file = path.join(out, 'result.json');
    const result = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { ok: false, error: `Electron exited ${status} without a result` };
    const images = seen.filter((s) => s.url === '/v1/images');
    const chats = seen.filter((s) => s.url === '/v1/chat/completions');
    const media = fs.existsSync(path.join(data, 'media')) ? fs.readdirSync(path.join(data, 'media')) : [];
    const checks = {
      everyCallHadTheAccountKey: seen.every((s) => s.auth === `Bearer ${KEY}`),
      picturesAsked: images.length,
      pictureFromChatTool: images.some((s) => /lighthouse at dusk, oil painting/.test(s.raw)),
      voiceStarted: seen.some((s) => s.url === '/v1/voice/start' && /"consent":"voice-v1"/.test(s.raw) && /"adult":true/.test(s.raw)),
      voiceEnded: seen.some((s) => s.url === '/v1/voice/end'),
      chatToolsOffered: chats.some((s) => /media_create_image/.test(s.raw)),
      savedMedia: media,
      chatsFolderUsed: fs.existsSync(path.join(data, 'chats')),
      projectUntouchedByChat: fs.readdirSync(project).join(',') === 'index.html',
    };
    Object.assign(result, checks);
    if (!checks.everyCallHadTheAccountKey || images.length < 2 || !checks.pictureFromChatTool || !checks.voiceStarted || !checks.voiceEnded || media.length < 2 || !checks.chatsFolderUsed || !checks.projectUntouchedByChat) result.ok = false;
    console.log(JSON.stringify(result, null, 2));
    console.log(`screenshots: ${out}`);
    process.exit(result.ok ? 0 : 1);
  });
});
