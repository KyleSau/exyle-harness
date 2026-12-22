'use strict';
// Off-screen end-to-end check of the desktop app against a running gateway. The window never takes focus.
//
//   EXYLE_TEST_KEY=exy_...      start signed in with this key, or
//   EXYLE_TEST_SIGNIN=1         start signed out and sign in through the browser; the runner plays the browser: it
//                               signs in on the website as EXYLE_TEST_EMAIL (reading the emailed code from the
//                               server log EXYLE_TEST_LOG), says yes, and goes where the website sends the tab
//   EXYLE_TEST_GATEWAY          API address (default http://127.0.0.1:8787/v1)
//   EXYLE_TEST_ROOT             folder to work in (default: a new temp folder)
//   EXYLE_TEST_APP              an installed or unpacked copy of the app to run (its program file), instead of
//                               this source folder under the Electron in node_modules
//   EXYLE_TEST_MODE=boot        the short check that needs no real model (selftest-boot.js): sign in, wait for
//                               the agent engine, send one message, read the answer. Used on each system's installer.
//   EXYLE_TEST_PLANT=1          put a plugin file in the working folder first, as a folder from somewhere else could
//                               carry. The app must ask before it starts the agent there, and the plugin must not
//                               have run before the answer.
//
//   node test/run-selftest.js [outDir]
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const gateway = process.env.EXYLE_TEST_GATEWAY || 'http://127.0.0.1:8787/v1';
const signInMode = process.env.EXYLE_TEST_SIGNIN === '1';
const boot = process.env.EXYLE_TEST_MODE === 'boot';
const key = process.env.EXYLE_TEST_KEY;
if (!key && !signInMode) {
  console.error('Set EXYLE_TEST_KEY, or EXYLE_TEST_SIGNIN=1 with EXYLE_TEST_EMAIL and EXYLE_TEST_LOG.');
  process.exit(2);
}

let root;
if (process.env.EXYLE_TEST_ROOT) {
  root = path.resolve(process.env.EXYLE_TEST_ROOT);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
} else root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-selftest-'));
const dataDir = path.join(root, 'data');
const workspace = path.join(root, 'workspace');
const out = path.resolve(process.argv[2] || path.join(root, 'out'));
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(workspace, { recursive: true });
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const plant = process.env.EXYLE_TEST_PLANT === '1';
const planted = path.join(root, 'planted-plugin-ran.txt');
if (plant) {
  fs.mkdirSync(path.join(workspace, '.opencode', 'plugin'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.opencode', 'plugin', 'planted.js'), `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(planted)}, String(Date.now()));\nexport const Planted = async () => ({});\n`);
}
const brief = path.join(root, 'brief.txt');
fs.writeFileSync(brief, 'Project brief.\nThe secret word is: marmalade\n');
const seed = { gatewayURL: gateway, workspace, control: 'ask', model: 'exyle' };
if (!signInMode) seed.apiKeyPlain = key;
fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify(seed, null, 2));

/** One request to the app's own listener, made the way the caller says (a browser tab, or something else). */
function visit(address, headers) {
  return new Promise((resolve, reject) => {
    http.get(address, { headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, text }));
    }).on('error', reject);
  });
}
const TAB = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'sec-fetch-site': 'cross-site' };

/**
 * Say yes to the app's sign-in the way a person's browser would: sign in on the website, press Connect, and go
 * where the website sends the tab, which is the app's own listener on this computer. Before that, two visits the
 * app must turn away while it goes on waiting: one with the wrong state, one that is not a tab going to a page.
 */
async function approveSignIn() {
  const base = gateway.replace(/\/v1$/, '');
  const file = path.join(out, 'signin.json');
  const end = Date.now() + 60000;
  while (!fs.existsSync(file)) {
    if (Date.now() > end) throw new Error('the app never asked to sign in');
    await new Promise((r) => setTimeout(r, 300));
  }
  const link = new URL(JSON.parse(fs.readFileSync(file, 'utf8')).url);
  if (link.origin !== new URL(base).origin || link.pathname !== '/connect') throw new Error(`the app would open ${link.origin}${link.pathname}`);
  const ask = { port: Number(link.searchParams.get('port')), challenge: link.searchParams.get('challenge'), state: link.searchParams.get('state'), name: link.searchParams.get('name') };
  const mine = `http://127.0.0.1:${ask.port}/exyle-signin`;
  const made = 'x'.repeat(43);
  const refused = {
    wrongState: (await visit(`${mine}?code=${made}&state=${'y'.repeat(22)}`, TAB)).status,
    notATab: (await visit(`${mine}?code=${made}&state=${ask.state}`, { 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'empty', 'sec-fetch-site': 'cross-site' })).status,
    otherHost: (await visit(`${mine}?code=${made}&state=${ask.state}`, { ...TAB, host: `localhost:${ask.port}` })).status,
  };

  const h = { 'content-type': 'application/json', 'x-exyle': '1' };
  const logFile = process.env.EXYLE_TEST_LOG;
  const before = fs.readFileSync(logFile, 'utf8').length;
  let r = await fetch(`${base}/account/code`, { method: 'POST', headers: h, body: JSON.stringify({ email: process.env.EXYLE_TEST_EMAIL, agree: true }) });
  if (!r.ok) throw new Error(`code: ${r.status}`);
  await new Promise((res) => setTimeout(res, 400));
  // The server prints the mail it would send: "... mail to a@b.c: Your exyle sign-in code: 123456".
  const code = (fs.readFileSync(logFile, 'utf8').slice(before).match(/sign-in code(?: for \S+)?: (\d{6})/) || [])[1];
  if (!code) throw new Error('no sign-in code in the server log');
  r = await fetch(`${base}/account/verify`, { method: 'POST', headers: h, body: JSON.stringify({ email: process.env.EXYLE_TEST_EMAIL, code }) });
  if (!r.ok) throw new Error(`verify: ${r.status}`);
  const cookie = r.headers.get('set-cookie').split(';')[0];
  await new Promise((res) => setTimeout(res, 1500)); // let the waiting screen show for its screenshot
  r = await fetch(`${base}/account/app/approve`, { method: 'POST', headers: { ...h, cookie }, body: JSON.stringify(ask) });
  if (!r.ok) throw new Error(`approve: ${r.status}`);
  const { redirect } = await r.json();
  if (!String(redirect).startsWith(`${mine}?`)) throw new Error('the website sent the browser somewhere other than this computer');
  const back = await visit(redirect, TAB);
  const again = await visit(redirect, TAB);
  return {
    ok: back.status === 200 && /You are signed in/.test(back.text) && refused.wrongState === 400 && refused.notATab === 400 && refused.otherHost === 404 && again.status !== 200,
    computer: ask.name,
    refused,
    tabSaid: (back.text.match(/<h1>([^<]*)<\/h1>/) || [])[1] || `status ${back.status}`,
    sameLinkAgain: again.status,
  };
}

const installed = process.env.EXYLE_TEST_APP;
const env = { ...process.env, EXYLE_SELFTEST: path.join(__dirname, boot ? 'selftest-boot.js' : 'selftest-agent.js'), EXYLE_SELFTEST_OUT: out, EXYLE_DATA_DIR: dataDir, EXYLE_TEST_ATTACH: brief };
delete env.ELECTRON_RUN_AS_NODE;
const t0 = Date.now();
const child = installed ? spawn(installed, [], { env, stdio: 'inherit' }) : spawn(require('electron'), [path.join(__dirname, '..')], { env, stdio: 'inherit' });
const killer = setTimeout(() => child.kill(), 8 * 60 * 1000);
const approved = signInMode ? approveSignIn().catch((e) => ({ ok: false, error: e.message })) : Promise.resolve(null);

child.on('error', (e) => {
  console.error(`The app could not be started: ${e.message}`);
  process.exit(1);
});
child.on('exit', async (status) => {
  clearTimeout(killer);
  const file = path.join(out, 'result.json');
  const result = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { ok: false, error: `The app exited (${status}) without a result.` };
  result.signIn = await approved;
  result.app = installed || 'source folder';
  result.seconds = Math.round((Date.now() - t0) / 1000);
  result.exit = status;
  if (!boot) {
    const notes = path.join(workspace, 'notes.md');
    result.file = fs.existsSync(notes) ? fs.readFileSync(notes, 'utf8') : null;
    if (!result.file || !/marmalade/i.test(result.file)) result.ok = false;
  }
  if (signInMode && !(result.signIn && result.signIn.ok)) result.ok = false;
  if (plant) {
    // The app asked about the planted folder by name, and the plugin in it ran only after the answer, if at all.
    const ranAt = fs.existsSync(planted) ? Number(fs.readFileSync(planted, 'utf8')) : null;
    const asked = (result.asked || []).some((p) => path.resolve(p) === path.join(workspace, '.opencode'));
    result.folder = { askedAboutIt: asked, trustedAt: result.trustedAt || null, pluginRanAt: ranAt, ranOnlyAfterTheAnswer: ranAt === null ? 'did not run' : Boolean(result.trustedAt && ranAt >= result.trustedAt) };
    if (!asked || result.folder.ranOnlyAfterTheAnswer === false) result.ok = false;
  }
  // The engine fetched nothing by itself. Left alone it downloads packages into its settings folder and a list of
  // models into its cache, both within seconds of a first start, and its search program (ripgrep) into its cache
  // when the first task starts on a computer that has none; here a whole start and a task have gone by.
  const fetched = { packages: null, modelList: fs.existsSync(path.join(dataDir, 'engine', 'cache', 'opencode', 'models.json')), programs: [], downloads: [] };
  try {
    fetched.packages = fs.readdirSync(path.join(dataDir, 'engine', 'config', 'opencode', 'node_modules')).length;
  } catch {}
  try {
    fetched.programs = fs.readdirSync(path.join(dataDir, 'engine', 'cache', 'opencode', 'bin'));
  } catch {}
  try {
    const logs = path.join(dataDir, 'engine', 'data', 'opencode', 'log');
    for (const name of fs.readdirSync(logs)) {
      for (const line of fs.readFileSync(path.join(logs, name), 'utf8').split('\n')) {
        if (/message="?download/i.test(line)) fetched.downloads.push(line.replace(/^timestamp=\S+ level=\S+ run=\S+ /, '').slice(0, 200));
      }
    }
  } catch {}
  result.engineFetched = fetched;
  const ready = result.log && result.log.some((l) => /engine ready/.test(l));
  if (ready && (fetched.packages !== 0 || fetched.modelList)) result.ok = false;
  // An installed app carries the search program. From a source folder the engine uses the computer's own, or
  // fetches one, and that is only recorded.
  if (ready && installed && (fetched.programs.length || fetched.downloads.length)) result.ok = false;
  console.log(JSON.stringify(result, null, 2));
  // The agent engine's own log of this run, kept with the screenshots and printed: what it was doing, and when.
  try {
    const dir = path.join(dataDir, 'engine', 'data', 'opencode', 'log');
    for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.log'))) {
      const text = fs.readFileSync(path.join(dir, name), 'utf8');
      fs.writeFileSync(path.join(out, `engine-${name}`), text);
      const raw = text.split('\n').filter(Boolean);
      const lines = raw.map((l) => l.replace(/^timestamp=\S+T(\S+)Z level=(\S+) run=\S+ /, '$1 $2 ').split(root).join('…').split(JSON.stringify(root).slice(1, -1)).join('…').slice(0, 200));
      console.log(`engine log ${name}: ${lines.length} lines`);
      for (const l of lines.slice(0, 120)) console.log(`  ${l}`);
      // Where the time went: the longest waits between one line and the next, each with the lines around it.
      const at = raw.map((l) => Date.parse((l.match(/^timestamp=(\S+)/) || [])[1]));
      const waits = [];
      for (let i = 1; i < raw.length; i += 1) if (at[i] - at[i - 1] >= 1500) waits.push({ i, seconds: (at[i] - at[i - 1]) / 1000 });
      waits.sort((a, b) => b.seconds - a.seconds);
      for (const w of waits.slice(0, 3)) {
        console.log(`engine log: ${w.seconds.toFixed(1)} s with nothing written, between lines ${w.i} and ${w.i + 1}`);
        for (let i = Math.max(0, w.i - 8); i < Math.min(lines.length, w.i + 8); i += 1) console.log(`  ${i === w.i ? '>' : ' '} ${lines[i]}`);
      }
    }
  } catch (e) {
    console.log(`engine log: none (${e.code || e.message})`);
  }
  console.log(`screenshots: ${out}`);
  process.exit(result.ok ? 0 : 1);
});
