'use strict';
/**
 * Pictures and video for the agent: a small MCP server (stdio) with two tools, create_image and make_video, which
 * the engine names media_create_image and media_make_video. Each asks exyle's own gateway (POST /images, POST
 * /videos then GET /videos/:id) through the app's loopback forwarder, which adds the account key: this program only
 * holds the forwarder's disposable key (EXYLE_KEY). The gateway does the work with the website's own checks, limits
 * and prices; nothing is checked or decided here.
 *
 * What is made is saved under the app's data folder (--output-dir, <userData>/media), never in the person's files,
 * and the tool's answer names it on a line of its own, "exyle-media: <file name>", which the window turns into the
 * picture or the video in the conversation (renderer/app.js, mediaHtml).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MARK = 'exyle-media:';
const NAME = /^(img|vid)-[\w-]{6,80}\.(png|jpe?g|webp|mp4)$/;
const PICTURE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

const TOOLS = [
  {
    name: 'create_image',
    description: 'Make one picture from a description, with exyle. Use it whenever the person asks for a picture, drawing, photo or image. Describe the picture in detail in prompt; pass the person\'s own words in request. The picture is shown to the person in the conversation; you do not need to describe it back. Pictures count against the person\'s exyle allowance (the first ones of a day are free).',
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        prompt: { type: 'string', minLength: 3, maxLength: 2000, description: 'A full description of the picture.' },
        style: { type: 'string', enum: ['realistic', 'anime'], description: 'realistic (photo-like, the usual) or anime (drawn).' },
        request: { type: 'string', maxLength: 2000, description: 'What the person asked for, in their own words.' },
        reference: { type: 'string', description: 'Only to change a picture or make a new one from it: the file name of a picture create_image made in this conversation, or the full path of a PNG, JPEG or WebP picture on this computer (at most 5 MB). Describe the whole new picture in prompt.' },
      },
    },
  },
  {
    name: 'make_video',
    description: 'Make a short video (5 or 8 seconds) that starts from a picture made earlier in this conversation, with exyle. Paid plans only. Pass the picture\'s file name (the exyle-media name create_image gave) and say what moves. Takes a few minutes.',
    inputSchema: {
      type: 'object',
      required: ['picture', 'prompt'],
      properties: {
        picture: { type: 'string', description: 'The file name of a picture create_image made, e.g. img-20261216-101500-ab12.png' },
        prompt: { type: 'string', minLength: 3, maxLength: 2000, description: 'What moves, and how.' },
        duration: { type: 'integer', enum: [5, 8], description: 'Seconds. Default 5.' },
      },
    },
  },
];

const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
const fileName = (kind, ext) => `${kind}-${stamp()}-${crypto.randomBytes(3).toString('hex')}.${ext}`;

/** A file the tools made, by its name only: never a path, never anything outside the folder. */
function mediaPath(outDir, name) {
  const n = path.basename(String(name || '').trim());
  if (!NAME.test(n)) throw new Error('Name a picture this conversation made, such as img-20261216-101500-ab12.png.');
  const p = path.join(outDir, n);
  if (!fs.existsSync(p)) throw new Error(`There is no picture called ${n}.`);
  return p;
}

/**
 * The picture to start from, as a data: address: one this conversation made (by its file name), or a picture file
 * on this computer (a full path). exyle's gateway shows it to its safety check before the picture service gets it.
 */
const REFERENCE_BYTES = 5 * 1024 * 1024;
function referencePicture(outDir, ref) {
  const file = path.isAbsolute(ref) ? ref : mediaPath(outDir, ref);
  const ext = path.extname(file).slice(1).toLowerCase();
  if (!PICTURE_TYPES[ext]) throw new Error('A picture to start from must be a PNG, JPEG or WebP.');
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    throw new Error(`There is no picture at ${file}.`);
  }
  if (size > REFERENCE_BYTES) throw new Error('A picture to start from can be up to 5 MB.');
  return `data:${PICTURE_TYPES[ext]};base64,${fs.readFileSync(file).toString('base64')}`;
}

async function ask(fetchImpl, base, key, method, route, body, timeoutMs) {
  const res = await fetchImpl(base + route, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  return res;
}

async function failure(res, what) {
  const data = await res.json().catch(() => null);
  const msg = (data && data.error && data.error.message) || `exyle answered ${res.status}`;
  return Object.assign(new Error(`${what}: ${msg}`), { status: res.status, code: data && data.error && data.error.code });
}

const settings = (env) => {
  const base = String(env.EXYLE_MEDIA_URL || '').replace(/\/$/, '');
  if (!base || !env.EXYLE_KEY) throw new Error('Pictures are not set up in this app.');
  return { base, key: env.EXYLE_KEY };
};

/** One picture: asked of exyle, saved under outDir. -> { name, file, width, height, style, free, credits } */
async function createImage(args, { outDir, env = process.env, fetchImpl = fetch, timeoutMs = 180000 } = {}) {
  const { base, key } = settings(env);
  const prompt = String((args && args.prompt) || '').trim();
  if (prompt.length < 3) throw new Error('Describe the picture in a few words.');
  const body = { prompt: prompt.slice(0, 2000) };
  if (args.style === 'realistic' || args.style === 'anime') body.style = args.style;
  if (typeof args.request === 'string' && args.request.trim()) body.request = args.request.trim().slice(0, 2000);
  if (typeof args.reference === 'string' && args.reference.trim()) body.reference = referencePicture(outDir, args.reference.trim());
  const res = await ask(fetchImpl, base, key, 'POST', '/images', body, timeoutMs);
  if (!res.ok) throw await failure(res, 'No picture');
  const data = await res.json();
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(data && data.image));
  if (!m) throw new Error('No picture: exyle sent something that is not a picture.');
  fs.mkdirSync(outDir, { recursive: true });
  const name = fileName('img', EXT[m[1]]);
  const file = path.join(outDir, name);
  fs.writeFileSync(file, Buffer.from(m[2], 'base64'));
  return { name, file, width: data.width, height: data.height, style: data.style, free: Boolean(data.exyle && data.exyle.free), credits: data.exyle ? data.exyle.credits : undefined, ...(data.blurred === true ? { blurred: true } : {}) };
}

/** A video from a picture made earlier: started at exyle, waited for, saved under outDir. -> { name, file, seconds } */
async function makeVideo(args, { outDir, env = process.env, fetchImpl = fetch, pollMs = 3000, limitMs = 420000 } = {}) {
  const { base, key } = settings(env);
  const picture = mediaPath(outDir, args && args.picture);
  const ext = path.extname(picture).slice(1).toLowerCase();
  if (!PICTURE_TYPES[ext]) throw new Error('A video starts from a picture (PNG, JPEG or WebP).');
  const prompt = String((args && args.prompt) || '').trim();
  if (prompt.length < 3) throw new Error('Say in a few words what moves.');
  const seconds = args.duration === 8 ? 8 : 5;
  const image = `data:${PICTURE_TYPES[ext]};base64,${fs.readFileSync(picture).toString('base64')}`;
  // The forwarder preserves the body. Reuse one request ID across transport
  // failures so a lost 202 can never submit a second paid job.
  const body = { image, prompt: prompt.slice(0, 2000), duration: seconds, requestId: crypto.randomUUID() };
  let started;
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await ask(fetchImpl, base, key, 'POST', '/videos', body, 60000);
      if (res.ok) started = await res.json();
    } catch (error) {
      if (attempt) throw error;
      continue;
    }
    if (!res.ok) throw await failure(res, 'No video');
    break;
  }
  if (!started || !/^vid_[\w-]{8,40}$/.test(String(started.id))) throw new Error('No video: exyle did not start one.');
  const end = Date.now() + limitMs;
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, pollMs));
    const r = await ask(fetchImpl, base, key, 'GET', `/videos/${started.id}`, null, 120000).catch(() => null);
    if (!r || [502, 503, 504].includes(r.status)) continue;
    if (!r.ok) throw await failure(r, 'No video');
    if (/video\/mp4/.test(r.headers.get('content-type') || '')) {
      const data = await r.arrayBuffer().catch(() => null);
      const expected = Number(r.headers.get('content-length'));
      if (!data?.byteLength || (expected && expected !== data.byteLength)) continue;
      const bytes = Buffer.from(data);
      fs.mkdirSync(outDir, { recursive: true });
      const name = fileName('vid', 'mp4');
      const file = path.join(outDir, name);
      fs.writeFileSync(file, bytes);
      return { name, file, seconds };
    }
    const j = await r.json().catch(() => ({}));
    if (j.status === 'failed') throw new Error(`No video: ${(j.error && j.error.message) || j.error || 'it could not be made'}`);
  }
  throw new Error('No video: the download timed out. Check your media before starting another video.');
}

/** The tool's answer: words for the model, and the line the window shows the file from. */
function said(made, kind) {
  if (kind === 'image') {
    const cost = made.free ? 'It was one of today\'s free pictures.' : Number.isFinite(made.credits) ? 'It used the person\'s exyle allowance.' : '';
    // EXYLE_ADULT_PREVIEW=blur on the server: an adult picture on an account without a plan comes blurred.
    const veil = made.blurred ? ' It is an adult picture and this account has no plan, so exyle sent only a blurred copy; tell the person they can see it in full with a plan (exyle.ai/pricing).' : '';
    return `The picture is made and is shown to the person in the conversation. ${cost}${veil}\n${MARK} ${made.name}`;
  }
  return `The ${made.seconds} second video is made and is shown to the person in the conversation.\n${MARK} ${made.name}`;
}

/** The file names a tool's output shows, in order (the window's half of MARK). */
function mediaNames(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = line.trim().startsWith(MARK) && line.trim().slice(MARK.length).trim();
    if (m && NAME.test(m)) out.push(m);
  }
  return out;
}

function serve() {
  const i = process.argv.indexOf('--output-dir');
  const outDir = i > 0 ? process.argv[i + 1] : path.join(process.cwd(), 'media');
  let input = '';
  const write = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async (chunk) => {
    input += chunk;
    let n;
    while ((n = input.indexOf('\n')) >= 0) {
      const line = input.slice(0, n).trim();
      input = input.slice(n + 1);
      if (!line) continue;
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      if (!m || !m.method) continue;
      handle(m, outDir).then((result) => m.id != null && result !== undefined && write({ jsonrpc: '2.0', id: m.id, result }), (e) => m.id != null && write({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: String(e.message || e) } }));
    }
  });
}

async function handle(m, outDir, deps = {}) {
  if (m.method === 'initialize') return { protocolVersion: (m.params && m.params.protocolVersion) || '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'exyle-media', version: '1.0.0' } };
  if (m.method === 'ping') return {};
  if (m.method === 'tools/list') return { tools: TOOLS };
  if (m.method === 'tools/call') {
    const p = m.params || {};
    try {
      if (p.name === 'create_image') return { content: [{ type: 'text', text: said(await createImage(p.arguments || {}, { outDir, ...deps }), 'image') }] };
      if (p.name === 'make_video') return { content: [{ type: 'text', text: said(await makeVideo(p.arguments || {}, { outDir, ...deps }), 'video') }] };
    } catch (e) {
      return { content: [{ type: 'text', text: String(e.message || e) }], isError: true };
    }
    throw new Error(`Unknown media tool: ${p.name}`);
  }
  if (m.id != null) throw new Error(`Unsupported method: ${m.method}`);
  return undefined;
}

if (require.main === module) serve();

module.exports = { TOOLS, MARK, NAME, createImage, makeVideo, mediaPath, mediaNames, said, handle };
