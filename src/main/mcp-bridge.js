'use strict';
/**
 * Stands between the engine and one of the person's own connectors (MCP servers added in Settings > Connectors,
 * main/connectors.js): `node mcp-bridge.js -- <program> [args...]` starts the connector and passes the MCP messages
 * (newline-delimited JSON-RPC over stdio) both ways unchanged, with one exception.
 *
 * A picture in a tool's answer (a Blender viewport screenshot, say) is saved under EXYLE_PICTURE_DIR and, when
 * EXYLE_DESCRIBE_MODEL names a model that reads pictures, replaced by that model's description of it: the fast models
 * read no pictures, so without this they would edit a scene blind. The description is one call
 * through the app's loopback forwarder (EXYLE_MEDIA_URL, EXYLE_KEY), billed to the account like any other.
 * EXYLE_DESCRIBE=0 passes pictures through untouched.
 *
 * Self-contained on purpose: it runs unpacked from the app's archive (electron-builder.yml asarUnpack).
 */
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PROMPT =
  'This picture came from a tool the assistant is using (for example a 3D viewport screenshot or a render). ' +
  'Describe it for an assistant that cannot see it, so it can judge its own work: what objects are there, their ' +
  'shapes, sizes and positions relative to each other, colours and materials, lighting and camera angle, and anything ' +
  'that looks wrong (gaps, intersections, missing faces, odd scale, stretched textures). Plain text, under 250 words.';

/** The program to start: what follows "--". A .cmd or .bat (npm's shims, uvx on some setups) runs through cmd.exe. */
function childCommand(argv, platform = process.platform, env = process.env) {
  const i = argv.indexOf('--');
  const words = i >= 0 ? argv.slice(i + 1) : [];
  if (!words.length) throw new Error('mcp-bridge: no command after "--".');
  // "npx" or "uvx" without an extension: Windows starts an .exe or .com by name, but npm's .cmd shims only through
  // cmd.exe, so look the name up on the PATH the way cmd.exe would.
  if (platform === 'win32' && !path.extname(words[0])) {
    const dirs = path.isAbsolute(words[0]) ? [''] : String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
    find: for (const d of dirs) {
      for (const x of ['.com', '.exe', '.cmd', '.bat']) {
        const f = d ? path.join(d, words[0] + x) : words[0] + x;
        try {
          if (fs.statSync(f).isFile()) {
            words[0] = f;
            break find;
          }
        } catch {}
      }
    }
  }
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(words[0])) {
    const q = (a) => (/^[\w.:\/\\=@+-]+$/.test(a) ? a : `"${String(a).replace(/"/g, '""')}"`);
    return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${words.map(q).join(' ')}"`], verbatim: true };
  }
  return { file: words[0], args: words.slice(1), verbatim: false };
}

/** Saves one picture under dir, named by its content, and returns the path ('' when it could not be saved). */
function savePicture(dir, data, mime) {
  try {
    const ext = /png/i.test(mime) ? 'png' : /jpe?g/i.test(mime) ? 'jpg' : /webp/i.test(mime) ? 'webp' : 'img';
    const buf = Buffer.from(String(data || ''), 'base64');
    const file = path.join(dir, `${crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16)}.${ext}`);
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(file)) fs.writeFileSync(file, buf);
    return file;
  } catch {
    return '';
  }
}

/** One call to the picture-reading model. Returns its text, or throws with a short reason. */
async function describe({ url, key, model, data, mime, fetchImpl = fetch, timeoutMs = 60000 }) {
  const res = await fetchImpl(`${String(url).replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      max_tokens: 700,
      messages: [{ role: 'user', content: [{ type: 'text', text: PROMPT }, { type: 'image_url', image_url: { url: `data:${mime || 'image/png'};base64,${data}` } }] }],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error((body && body.error && body.error.message) || `the model server answered ${res.status}`);
  const text = body && body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content;
  if (!text || typeof text !== 'string') throw new Error('the picture-reading model gave no answer');
  return text.trim();
}

/** A tool answer with its pictures turned into text (see the top). Other content is kept as it is. */
async function rewrite(result, env, fetchImpl) {
  if (!result || !Array.isArray(result.content) || !result.content.some((c) => c && c.type === 'image')) return result;
  const dir = env.EXYLE_PICTURE_DIR || '';
  const model = env.EXYLE_DESCRIBE_MODEL || '';
  const content = [];
  for (const c of result.content) {
    if (!c || c.type !== 'image') {
      content.push(c);
      continue;
    }
    const saved = dir ? savePicture(dir, c.data, c.mimeType) : '';
    const where = saved ? ` It is saved at ${saved}.` : '';
    let text;
    if (!model || !env.EXYLE_MEDIA_URL || !env.EXYLE_KEY) {
      text = `[The tool returned a picture.${where} No picture-reading model is available on this account, so it could not be described: ask the person to look at it.]`;
    } else {
      try {
        const d = await describe({ url: env.EXYLE_MEDIA_URL, key: env.EXYLE_KEY, model, data: c.data, mime: c.mimeType, fetchImpl });
        text = `[The tool returned a picture.${where} A picture-reading model describes it:]\n${d}`;
      } catch (e) {
        text = `[The tool returned a picture.${where} It could not be described (${String((e && e.message) || e).slice(0, 160)}): ask the person to look at it.]`;
      }
    }
    content.push({ type: 'text', text });
  }
  return { ...result, content };
}

/**
 * Runs the bridge: engine <-> connector. Lines from the connector go out in the order they came, a rewritten tool
 * answer included (the next line waits for it).
 */
function run({ argv = process.argv, env = process.env, stdin = process.stdin, stdout = process.stdout, fetchImpl = fetch } = {}) {
  const cmd = childCommand(argv, process.platform, env);
  // The connector is someone else's program: it gets the person's environment, not the forwarder's key or the
  // bridge's own settings.
  const childEnv = { ...env };
  for (const k of ['EXYLE_KEY', 'EXYLE_MEDIA_URL', 'EXYLE_DESCRIBE_MODEL', 'EXYLE_DESCRIBE', 'EXYLE_PICTURE_DIR', 'ELECTRON_RUN_AS_NODE']) delete childEnv[k];
  const child = spawn(cmd.file, cmd.args, { stdio: ['pipe', 'pipe', 'inherit'], env: childEnv, windowsHide: true, windowsVerbatimArguments: cmd.verbatim });
  const calls = new Set(); // ids of tools/call requests whose answers may hold pictures
  const describeOn = env.EXYLE_DESCRIBE !== '0';

  lines(stdin, (line) => {
    try {
      const m = JSON.parse(line);
      if (m && m.method === 'tools/call' && m.id !== undefined) calls.add(String(m.id));
    } catch {}
    child.stdin.write(`${line}\n`);
  });

  let chain = Promise.resolve();
  lines(child.stdout, (line) => {
    chain = chain.then(async () => {
      let out = line;
      if (describeOn && line.includes('"image"')) {
        try {
          const m = JSON.parse(line);
          if (m && m.id !== undefined && calls.has(String(m.id)) && m.result) {
            calls.delete(String(m.id));
            out = JSON.stringify({ ...m, result: await rewrite(m.result, env, fetchImpl) });
          }
        } catch {}
      }
      stdout.write(`${out}\n`);
    });
  });

  stdin.on('end', () => child.stdin.end());
  child.on('error', (e) => {
    process.stderr.write(`mcp-bridge: could not start ${cmd.file}: ${e.message}\n`);
    process.exitCode = 1;
  });
  child.on('exit', (code) => chain.then(() => process.exit(code === null ? 1 : code)));
  return child;
}

/** Calls fn with each complete line of a stream. */
function lines(stream, fn) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (s) => {
    buf += s;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line.trim()) fn(line);
    }
  });
}

if (require.main === module) run();

module.exports = { childCommand, savePicture, describe, rewrite, run, PROMPT };
