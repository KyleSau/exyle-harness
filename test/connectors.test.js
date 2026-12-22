'use strict';
// Settings > Connectors: the person's own MCP servers, the Blender preset, the engine entries and
// the bridge that describes a connector's pictures for models that read none.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const connectors = require('../src/main/connectors');
const bridge = require('../src/main/mcp-bridge');
const { engineConfig } = require('../src/main/engine-config');

test('a connector is a name and a command or a URL; anything else is refused with a plain reason', () => {
  const a = connectors.make({ name: 'Blender', command: 'uvx blender-mcp' });
  assert.deepStrictEqual(a, { id: 'blender', name: 'Blender', command: ['uvx', 'blender-mcp'], on: true });
  const b = connectors.make({ name: 'Docs', url: 'https://example.com/mcp' }, [a]);
  assert.deepStrictEqual(b, { id: 'docs', name: 'Docs', url: 'https://example.com/mcp', on: true });
  assert.strictEqual(connectors.make({ name: 'blender 2', command: 'npx -y "my server"' }, [a]).id, 'blender2');
  assert.deepStrictEqual(connectors.make({ name: 'Q', command: 'npx -y "my server"' }).command, ['npx', '-y', 'my server']);
  assert.throws(() => connectors.make({ name: 'Blender', command: 'x' }, [a]), /already a connector named/);
  assert.throws(() => connectors.make({ name: 'x', command: 'rm -rf / ; echo' }), /without pipes/);
  assert.throws(() => connectors.make({ name: 'x', command: 'a && b' }), /without pipes/);
  assert.throws(() => connectors.make({ name: 'x', url: 'http://example.com/mcp' }), /https/);
  assert.ok(connectors.make({ name: 'local', url: 'http://127.0.0.1:9000/mcp' }).url);
  assert.throws(() => connectors.make({ name: 'x', url: 'ftp://a' }), /https/);
  assert.throws(() => connectors.make({ name: '', command: 'a' }), /short name/);
  assert.throws(() => connectors.make({ name: 'x', command: 'a', url: 'https://a' }), /not both/);
});

test('a hand-edited list keeps only well-formed connectors', () => {
  const list = connectors.clean([
    { id: 'ok', name: 'OK', command: ['a'], on: false },
    { id: 'ok', name: 'Twice', command: ['a'] },
    { id: 'Bad!', name: 'x', command: ['a'] },
    { id: 'both', name: 'Both', command: ['a'], url: 'https://a' },
    { id: 'none', name: 'None' },
    'junk',
  ]);
  assert.deepStrictEqual(list, [{ id: 'ok', name: 'OK', command: ['a'], on: false }]);
});

test('the engine starts connectors through the bridge, and their tools follow the permission mode', () => {
  const list = [
    { id: 'blender', name: 'Blender', command: ['uvx', 'blender-mcp'], on: true },
    { id: 'docs', name: 'Docs', url: 'https://example.com/mcp', on: false },
  ];
  const catalog = [{ id: 'fast', name: 'Fast' }, { id: 'seer', name: 'Seer', images: true }];
  const dataDir = path.join(os.tmpdir(), 'exyle-conn-cfg', 'engine');
  const cfg = engineConfig({ gatewayURL: 'http://127.0.0.1:1/v1', control: 'ask', dataDir, workspace: os.tmpdir(), browser: false, computer: false, catalog, connectorList: list });
  const b = cfg.mcp.x_blender;
  assert.strictEqual(b.type, 'local');
  assert.ok(b.command[1].endsWith('mcp-bridge.js'));
  assert.deepStrictEqual(b.command.slice(2), ['--', 'uvx', 'blender-mcp']);
  assert.strictEqual(b.environment.EXYLE_DESCRIBE_MODEL, 'seer');
  assert.strictEqual(b.environment.EXYLE_KEY, '{env:EXYLE_KEY}');
  assert.strictEqual(b.enabled, true);
  assert.deepStrictEqual(cfg.mcp.x_docs, { type: 'remote', url: 'https://example.com/mcp', enabled: false });
  assert.strictEqual(cfg.permission.x_blender_any === undefined, true);
  assert.strictEqual(cfg.permission['x_blender_*'], 'ask');
  assert.strictEqual(cfg.agent.chat.permission['*'], 'deny', 'Chat mode keeps every other tool off');

  const readOnly = engineConfig({ gatewayURL: 'http://127.0.0.1:1/v1', control: 'off', dataDir, browser: false, computer: false, connectorList: list });
  assert.strictEqual(readOnly.permission['x_blender_*'], 'deny');
  const dontAsk = engineConfig({ gatewayURL: 'http://127.0.0.1:1/v1', control: 'always', dataDir, browser: false, computer: false, connectorList: list, describePictures: false });
  assert.strictEqual(dontAsk.permission['x_blender_*'], 'allow');
  assert.strictEqual(dontAsk.mcp.x_blender.environment.EXYLE_DESCRIBE, '0');
  assert.strictEqual(dontAsk.mcp.x_blender.environment.EXYLE_DESCRIBE_MODEL, '');

  const none = engineConfig({ gatewayURL: 'http://127.0.0.1:1/v1', control: 'ask', dataDir, browser: false, computer: false });
  assert.ok(!Object.keys(none.mcp).some((k) => k.startsWith('x_')));
});

test('there are no one-click presets (the Blender one was taken out)', () => {
  assert.deepStrictEqual(connectors.PRESETS, {});
});

/** Talks to a bridge over stdio: send() writes a message, next() waits for the next answer line. */
function talk(child) {
  let buf = '';
  const waiting = [];
  const lines = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (s) => {
    buf += s;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (waiting.length) waiting.shift()(JSON.parse(l));
      else lines.push(JSON.parse(l));
    }
  });
  return {
    send: (m) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`),
    next: () => (lines.length ? Promise.resolve(lines.shift()) : new Promise((r) => waiting.push(r))),
  };
}

test('the bridge turns a tool picture into a description, saves the picture and keeps the key from the connector', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'A grey cube on a plane, lit from the left. The cube floats 0.2 m above the plane.' } }] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const pictures = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-bridge-'));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'main', 'mcp-bridge.js'), '--', process.execPath, path.join(__dirname, 'fixtures', 'fake-mcp-picture.js')], {
    env: { ...process.env, EXYLE_MEDIA_URL: `http://127.0.0.1:${server.address().port}/v1`, EXYLE_KEY: 'forwarder-key', EXYLE_DESCRIBE_MODEL: 'seer', EXYLE_PICTURE_DIR: pictures, MY_SETTING: 'kept' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  try {
    const t = talk(child);
    t.send({ id: 1, method: 'initialize', params: {} });
    assert.strictEqual((await t.next()).result.serverInfo.name, 'fake', 'other messages pass unchanged');

    t.send({ id: 2, method: 'tools/call', params: { name: 'shot', arguments: {} } });
    const shot = await t.next();
    assert.strictEqual(shot.id, 2);
    const [first, second] = shot.result.content;
    assert.deepStrictEqual(first, { type: 'text', text: 'Viewport captured.' });
    assert.strictEqual(second.type, 'text');
    assert.match(second.text, /A picture-reading model describes it/);
    assert.match(second.text, /grey cube/);
    const saved = fs.readdirSync(pictures);
    assert.strictEqual(saved.length, 1);
    assert.strictEqual(fs.readFileSync(path.join(pictures, saved[0]), 'utf8'), 'fake-png-bytes');
    assert.ok(second.text.includes(path.join(pictures, saved[0])));
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].url, '/v1/chat/completions');
    assert.strictEqual(seen[0].auth, 'Bearer forwarder-key');
    assert.strictEqual(seen[0].body.model, 'seer');
    assert.match(seen[0].body.messages[0].content[1].image_url.url, /^data:image\/png;base64,/);

    t.send({ id: 3, method: 'tools/call', params: { name: 'env', arguments: {} } });
    const env = JSON.parse((await t.next()).result.content[0].text);
    assert.deepStrictEqual(env, { key: null, url: null, mine: 'kept' }, 'the connector never sees the forwarder key');
  } finally {
    child.kill();
    server.close();
  }
});

test('without a picture-reading model the picture is saved and pointed out', async () => {
  const pictures = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-bridge-'));
  const out = await bridge.rewrite({ content: [{ type: 'image', data: Buffer.from('x').toString('base64'), mimeType: 'image/png' }] }, { EXYLE_PICTURE_DIR: pictures }, null);
  assert.match(out.content[0].text, /No picture-reading model/);
  assert.match(out.content[0].text, /saved at/);
  const failing = await bridge.rewrite(
    { content: [{ type: 'image', data: 'eA==', mimeType: 'image/png' }] },
    { EXYLE_PICTURE_DIR: pictures, EXYLE_DESCRIBE_MODEL: 'seer', EXYLE_MEDIA_URL: 'http://127.0.0.1:1/v1', EXYLE_KEY: 'k' },
    async () => ({ ok: false, status: 429, json: async () => ({ error: { message: 'Too many requests' } }) }),
  );
  assert.match(failing.content[0].text, /could not be described \(Too many requests\)/);
  const plain = { content: [{ type: 'text', text: 'hi' }] };
  assert.strictEqual(await bridge.rewrite(plain, {}, null), plain);
});

test('npm-style .cmd programs start through cmd.exe on Windows', () => {
  const c = bridge.childCommand(['node', 'mcp-bridge.js', '--', 'C:\\tools\\npx.cmd', '-y', 'some server'], 'win32', {});
  assert.match(c.file, /cmd(\.exe)?$/i);
  assert.deepStrictEqual(c.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.ok(c.args[3].includes('"some server"'));
  const plain = bridge.childCommand(['node', 'mcp-bridge.js', '--', '/usr/bin/uvx', 'blender-mcp'], 'linux', {});
  assert.deepStrictEqual(plain, { file: '/usr/bin/uvx', args: ['blender-mcp'], verbatim: false });
  assert.throws(() => bridge.childCommand(['node', 'x'], 'linux', {}), /no command/);
});
