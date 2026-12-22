'use strict';
/**
 * A voice call inside the conversation (selftest-voice-inline.js), off-screen, with nothing real:
 *   - the call is pretend: voice-core's start is replaced in the window and the call's events are made up there, so
 *     no microphone is opened, no sound is played and no voice service is reached
 *   - the app runs with its own new data folder, and its server is a stand-in on this computer (127.0.0.1) that
 *     answers only the picture request (a small PNG made here) and keeps a list of every request it got: the result
 *     fails if anything else was asked for
 *   - after the first picture the stand-in puts a placeholder character file (not a real model) in the data folder,
 *     so the second call offers "Show Exa" and the first does not
 * Screenshots (Matrix and Daylight, 1280x800 and 960x640) go to the out folder.
 *
 *   node test/run-voice-inline-selftest.js [outDir]
 */
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-voice-inline-'));
const out = path.resolve(process.argv[2] || path.join(root, 'out'));
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const data = path.join(root, 'data');
fs.mkdirSync(data, { recursive: true });

/** A small PNG: a sky at dusk over dark water, so the picture in the screenshots looks like one. */
function picture(w = 120, h = 80) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    for (let x = 0; x < w; x++) {
      const t = y / h;
      const sea = y > h * 0.68;
      const glow = Math.max(0, 1 - Math.abs(x - w * 0.62) / (w * 0.5));
      const rgb = sea ? [18 + 40 * glow * (1 - t), 30, 58] : [40 + 200 * t + 15 * glow, 40 + 90 * t * t + 30 * glow, 110 - 40 * t];
      rgb.forEach((v, i) => (raw[row + 1 + x * 3 + i] = Math.max(0, Math.min(255, Math.round(v)))));
    }
  }
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, body) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    const typed = Buffer.concat([Buffer.from(type, 'ascii'), body]);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc(typed));
    return Buffer.concat([head, typed, tail]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // 8 bits a channel
  ihdr[9] = 2; // RGB
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const PNG = picture().toString('base64');

const requests = [];
const server = http.createServer((req, res) => {
  let size = 0;
  req.on('data', (c) => (size += c.length));
  req.on('end', () => {
    requests.push({ method: req.method, url: req.url, bytes: size });
    if (req.method === 'POST' && req.url === '/v1/images') {
      const avatars = path.join(data, 'avatars');
      if (!fs.existsSync(avatars)) {
        fs.mkdirSync(avatars);
        fs.writeFileSync(path.join(avatars, 'default.vrm'), 'a placeholder, not a model');
      }
      // A real picture takes seconds; a short wait lets the test see the card that waits for it.
      return setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ image: `data:image/png;base64,${PNG}`, width: 120, height: 80, style: 'realistic' }));
      }, 700);
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'not_found', message: 'The stand-in answers pictures only.' } }));
  });
});

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  // Signed out, with this stand-in as the server: the agent engine is not started, and nothing leaves the PC.
  // Someone who accepted the older voice notice ("Nothing of the call is saved in this app"): asked once more.
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ gatewayURL: `http://127.0.0.1:${port}/v1`, voiceConsent: 'voice-v1' }));
  // EXYLE_TEST_MEDIA_KEY: the pictures tool may call the stand-in while signed out (read in self-tests only).
  const env = { ...process.env, EXYLE_SELFTEST: path.join(__dirname, 'selftest-voice-inline.js'), EXYLE_SELFTEST_OUT: out, EXYLE_DATA_DIR: data, EXYLE_TEST_MEDIA_KEY: 'selftest-stand-in' };
  for (const k of ['ELECTRON_RUN_AS_NODE', 'EXYLE_TEST_APP', 'EXYLE_UPDATE_TEST', 'EXYLE_TEST_VOICE', 'EXYLE_TEST_VOICE_TOOL']) delete env[k];
  const child = spawn(require('electron'), [path.join(__dirname, '..')], { env, stdio: 'inherit' });
  child.on('error', (e) => {
    console.error(`The app could not be started: ${e.message}`);
    process.exit(1);
  });
  const timer = setTimeout(() => child.kill(), 120000);
  child.on('exit', (status) => {
    clearTimeout(timer);
    server.close();
    const file = path.join(out, 'result.json');
    const result = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { ok: false, error: `Electron exited ${status} without a result` };
    // The stand-in was asked for the two pictures of the two calls and for nothing else.
    result.requests = requests;
    result.onlyPictures = requests.length === 2 && requests.every((r) => r.method === 'POST' && r.url === '/v1/images');
    result.ok = Boolean(result.ok && result.onlyPictures);
    let saved = [];
    try {
      saved = fs.readdirSync(path.join(data, 'voice-log'));
    } catch {}
    result.voiceLogFiles = saved;
    fs.writeFileSync(file, JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
    console.log(`screenshots: ${out}\ndata folder: ${data}`);
    process.exit(result.ok && status === 0 ? 0 : 1);
  });
});
