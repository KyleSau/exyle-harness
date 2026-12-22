'use strict';
/** Pictures and video for the agent (media-mcp.js), the forwarder's media routes, and the window's media and voice rules (media-ipc.js). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const media = require('../src/main/media-mcp');
const { allowed, ModelProxy } = require('../src/main/model-proxy');
const { engineConfig, chatAgent } = require('../src/main/engine-config');
const { voiceAddressOk, fileFor } = require('../src/main/media-ipc');

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-media-'));
const env = { EXYLE_MEDIA_URL: 'http://forwarder.test/v1', EXYLE_KEY: 'throwaway' };

test('create_image asks exyle through the forwarder, saves the picture under the app folder and names it for the window', async () => {
  const outDir = tmp();
  const asked = [];
  const fetchImpl = async (url, opts) => {
    asked.push({ url, opts, body: JSON.parse(opts.body) });
    return Response.json({ id: 'img_x', image: 'data:image/png;base64,' + PNG.toString('base64'), mime: 'image/png', width: 1, height: 1, style: 'anime', exyle: { credits: 0, free: true } });
  };
  const made = await media.createImage({ prompt: 'a lighthouse at dusk', style: 'anime', request: 'draw a lighthouse' }, { outDir, env, fetchImpl });
  assert.equal(asked[0].url, 'http://forwarder.test/v1/images');
  assert.equal(asked[0].opts.headers.authorization, 'Bearer throwaway', 'only the forwarder key, never the account key');
  assert.deepEqual(asked[0].body, { prompt: 'a lighthouse at dusk', style: 'anime', request: 'draw a lighthouse' });
  assert.match(made.name, media.NAME);
  assert.ok(fs.readFileSync(made.file).equals(PNG));
  assert.equal(path.dirname(made.file), outDir);
  const text = media.said(made, 'image');
  assert.deepEqual(media.mediaNames(text), [made.name]);
  assert.match(text, /free/);
});

test('create_image passes exyle\'s refusal on as the tool\'s answer, and saves nothing', async () => {
  const outDir = tmp();
  const fetchImpl = async () => Response.json({ error: { code: 'image_limit', message: 'That is 100 pictures today.' } }, { status: 429 });
  const r = await media.handle({ id: 1, method: 'tools/call', params: { name: 'create_image', arguments: { prompt: 'a cat on a mat' } } }, outDir, { env, fetchImpl });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /That is 100 pictures today/);
  assert.deepEqual(fs.readdirSync(outDir), []);
  const listed = await media.handle({ id: 2, method: 'tools/list' }, outDir);
  assert.deepEqual(listed.tools.map((t) => t.name), ['create_image', 'make_video']);
});

test('make_video starts from a picture made earlier (by name only), waits for it and saves the clip', async () => {
  const outDir = tmp();
  fs.writeFileSync(path.join(outDir, 'img-20261216-101500-abcdef.png'), PNG);
  const calls = [];
  let polls = 0;
  const fetchImpl = async (url, opts) => {
    calls.push([opts.method, url]);
    if (opts.method === 'POST') return Response.json({ id: 'vid_abcdefgh12', status: 'queued', exyle: { credits: 750 } }, { status: 202 });
    polls += 1;
    if (polls < 2) return Response.json({ id: 'vid_abcdefgh12', status: 'processing' });
    return new Response(Buffer.from('fake-mp4'), { headers: { 'content-type': 'video/mp4' } });
  };
  const made = await media.makeVideo({ picture: 'img-20261216-101500-abcdef.png', prompt: 'the waves roll in', duration: 8 }, { outDir, env, fetchImpl, pollMs: 1 });
  assert.deepEqual(calls.map((c) => c[0] + ' ' + c[1].replace('http://forwarder.test/v1', '')), ['POST /videos', 'GET /videos/vid_abcdefgh12', 'GET /videos/vid_abcdefgh12']);
  assert.equal(made.seconds, 8);
  assert.equal(fs.readFileSync(made.file, 'utf8'), 'fake-mp4');
  for (const bad of ['../secret.png', 'C:\\Windows\\win.ini', 'img-1.png', 'notes.txt']) {
    await assert.rejects(media.makeVideo({ picture: bad, prompt: 'moves' }, { outDir, env, fetchImpl, pollMs: 1 }), /Name a picture|no picture/);
  }
});

test('make_video reuses the original order ID on a lost 202 and repeats an interrupted download', async () => {
  const outDir = tmp();
  const picture = 'img-20261216-101500-abcdef.png';
  fs.writeFileSync(path.join(outDir, picture), PNG);
  const orders = [];
  let downloads = 0;
  const fetchImpl = async (_url, opts) => {
    if (opts.method === 'POST') {
      orders.push(JSON.parse(opts.body).requestId);
      if (orders.length === 1) throw new Error('lost response');
      return Response.json({ id: 'vid_abcdefgh12' }, { status: 202 });
    }
    downloads++;
    return new Response(downloads === 1 ? 'short' : 'complete', { headers: { 'content-type': 'video/mp4', 'content-length': '8' } });
  };
  const result = await media.makeVideo({ picture, prompt: 'sunset by the sea' }, { outDir, env, fetchImpl, pollMs: 1 });
  assert.ok(orders[0]);
  assert.deepEqual(orders, [orders[0], orders[0]]);
  assert.equal(downloads, 2);
  assert.equal(fs.readFileSync(result.file, 'utf8'), 'complete');
});

test('the MCP server answers over stdio like the search server', async () => {
  const outDir = tmp();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'main', 'media-mcp.js'), '--output-dir', outDir], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, EXYLE_MEDIA_URL: '', EXYLE_KEY: '' } });
  const lines = [];
  child.stdout.on('data', (d) => lines.push(...String(d).split('\n').filter(Boolean)));
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'create_image', arguments: { prompt: 'a red apple' } } }) + '\n');
  for (const end = Date.now() + 5000; lines.length < 2 && Date.now() < end;) await new Promise((r) => setTimeout(r, 20));
  child.kill();
  const [init, call] = lines.map((l) => JSON.parse(l));
  assert.equal(init.result.serverInfo.name, 'exyle-media');
  assert.equal(call.result.isError, true);
  assert.match(call.result.content[0].text, /not set up/);
});

test('the forwarder lets the media routes through and nothing else new', async () => {
  for (const ok of [['POST', '/images'], ['POST', '/videos'], ['GET', '/videos/vid_abcdefgh12']]) assert.ok(allowed(...ok), ok.join(' '));
  for (const no of [['GET', '/images'], ['GET', '/videos/../me'], ['GET', '/videos/x'], ['POST', '/voice/start'], ['POST', '/voice/search'], ['GET', '/me']]) assert.ok(!allowed(...no), no.join(' '));
  let seen = '';
  const upstream = http.createServer((req, res) => {
    seen = `${req.method} ${req.url} ${req.headers.authorization}`;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"image":"x"}');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const proxy = new ModelProxy();
  try {
    const m = await proxy.start({ gatewayURL: `http://127.0.0.1:${upstream.address().port}/v1`, apiKey: 'real-secret-key' });
    const r = await fetch(`${m.gatewayURL}/images`, { method: 'POST', headers: { authorization: `Bearer ${m.apiKey}`, 'content-type': 'application/json' }, body: '{"prompt":"x"}' });
    assert.equal(r.status, 200);
    assert.equal(seen, 'POST /v1/images Bearer real-secret-key');
    assert.equal((await fetch(`${m.gatewayURL}/voice/start`, { method: 'POST', headers: { authorization: `Bearer ${m.apiKey}` } })).status, 404, 'voice stays with the main process');
  } finally {
    await proxy.stop();
    await new Promise((r) => upstream.close(r));
  }
});

test('pictures and video are allowed in Chat and Code, off in Read only; the server runs with the forwarder key only', () => {
  const base = { gatewayURL: 'http://127.0.0.1:1/v1', dataDir: path.join(os.tmpdir(), 'exyle-x', 'engine'), workspace: os.tmpdir(), browser: false, computer: false };
  for (const [control, want] of [['ask', 'allow'], ['always', 'allow'], ['off', 'deny']]) {
    const cfg = engineConfig({ ...base, control });
    assert.equal(cfg.agent.chat.permission.media_create_image, want, control);
    assert.equal(cfg.agent.chat.permission.media_make_video, want, control);
    assert.equal(cfg.permission.media_create_image, want, control);
  }
  const cfg = engineConfig({ ...base, control: 'ask' });
  assert.equal(cfg.mcp.media.environment.EXYLE_KEY, '{env:EXYLE_KEY}');
  assert.equal(cfg.mcp.media.environment.EXYLE_MEDIA_URL, 'http://127.0.0.1:1/v1');
  assert.equal(cfg.mcp.media.command[cfg.mcp.media.command.indexOf('--output-dir') + 1], path.join(os.tmpdir(), 'exyle-x', 'media'));
  assert.ok(cfg.mcp.media.timeout >= 420000, 'a video may take minutes');
  assert.equal(chatAgent().permission['*'], 'deny', 'Chat still touches nothing on the computer');
  assert.equal(chatAgent().permission.bash, undefined);
});

test('the window may load only saved media and the character, and voice opens only the voice service', () => {
  const dirs = { mediaDir: path.join('C:', 'd', 'media'), avatarDir: path.join('C:', 'd', 'avatars') };
  assert.equal(fileFor('exyle-media://file/img-20261216-101500-abcdef.png', dirs), path.join(dirs.mediaDir, 'img-20261216-101500-abcdef.png'));
  assert.equal(fileFor('exyle-media://avatar/default.vrm', dirs), path.join(dirs.avatarDir, 'default.vrm'));
  for (const bad of ['exyle-media://file/..%2Fsettings.json', 'exyle-media://file/settings.json', 'exyle-media://avatar/other.vrm', 'exyle-media://engine/x', 'nonsense']) assert.equal(fileFor(bad, dirs), null, bad);
  assert.ok(voiceAddressOk('wss://api.elevenlabs.io/v1/convai/conversation?agent_id=a&conversation_signature=s'));
  assert.ok(voiceAddressOk('wss://api.us.elevenlabs.io/x'));
  for (const bad of ['ws://api.elevenlabs.io/x', 'wss://elevenlabs.io.evil.test/x', 'wss://evil.test/?h=elevenlabs.io', 'https://api.elevenlabs.io/x', '']) assert.ok(!voiceAddressOk(bad), bad);
});
