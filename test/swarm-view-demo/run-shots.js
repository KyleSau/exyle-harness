'use strict';
/*
 * Screenshots of the Swarm viewer demo, rendered off-screen by the Electron in node_modules (shoot.js).
 * Nothing shows on screen and nothing takes focus: the windows are show:false + offscreen, with a new temp profile
 * that is deleted afterwards. No network, no clipboard, no sound.
 *
 *   node test/swarm-view-demo/run-shots.js <outDir> [--themes matrix,graphite,light] [--sizes 1280x800,960x640]
 *        [--scenes running,review,...] [--views board,time,graph] [--still] [--frames N --every MS --live] [--wait MS]
 *        [--checks]          also run checks.js in each page (synthetic events) and fail on any failed check
 *        [--script file.js]  run this page script before the shot (named -<file> in the PNG name)
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const flag = (name) => argv.includes(`--${name}`);
const out = path.resolve(argv[0] && !argv[0].startsWith('--') ? argv[0] : path.join(os.tmpdir(), 'swarm-view-shots'));
const themes = opt('themes', 'matrix,graphite,light').split(',');
const sizes = opt('sizes', '1280x800,960x640').split(',').map((s) => s.split('x').map(Number));
const scenes = opt('scenes', 'planning,review,running,running-drawer,running-approval,many,replanning,follow,checking,done,done-report,stopped,capped,failed,chat,cards').split(',');
const views = opt('views', 'board').split(',');
const frames = Number(opt('frames', '1'));
const every = Number(opt('every', '250'));
const wait = Number(opt('wait', '1400'));
const still = flag('still');
const live = flag('live');
const checks = flag('checks');
const scriptFile = opt('script', '');
const script = checks ? fs.readFileSync(path.join(__dirname, 'checks.js'), 'utf8') : scriptFile ? fs.readFileSync(path.resolve(scriptFile), 'utf8') : '';
const tag = checks ? '-checks' : scriptFile ? `-${path.basename(scriptFile, '.js')}` : '';

const jobs = [];
for (const theme of themes) {
  for (const [w, h] of sizes) {
    for (const [scene, view] of scenes.flatMap((x) => views.map((v) => [x, v]))) {
      const name = `${theme}-${w}x${h}-${scene}${view === 'board' ? '' : `-${view}`}${still ? '-still' : ''}${live ? '-live' : ''}${tag}.png`;
      const job = { scene, view, theme, w, h, file: path.join(out, name), wait, still, live, frames, every };
      if (script) job.script = script;
      if (checks) job.probe = 'JSON.stringify(window.__checks || { fail: ["no result"] })';
      else if (script) job.probe = 'JSON.stringify(window.__checks || null)';
      jobs.push(job);
    }
  }
}

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-view-electron-'));
const env = { ...process.env, SWV_DATA: data, SWV_JOBS: JSON.stringify(jobs) };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(require('electron'), [path.join(__dirname, 'shoot.js')], { env, stdio: 'inherit', windowsHide: true });
const limit = setTimeout(() => {
  console.error('timed out: stopping the Electron this script started');
  child.kill();
}, 60000 + jobs.length * (wait + frames * every + 2500));
child.on('exit', (code) => {
  clearTimeout(limit);
  try {
    fs.rmSync(data, { recursive: true, force: true });
  } catch {}
  console.log(`done (${code}): ${jobs.length} job(s) in ${out}`);
  process.exit(code || 0);
});
