'use strict';
// Linked ACP agents in the real desktop window, off-screen, against the stand-in ACP agent (test/fakes/fake-acp.js):
// Gemini, Kiro and an "Other" agent in Settings, a task on "Gemini · Work" that asks to edit a file (the approval
// card, allowed, the file written through exyle), and a task on "Kiro · Team" that answers. No exyle account, model or network is involved: the window is told the
// agent is ready so its message box shows, and the exyle engine itself is not used by these tasks.
//
//   node test/run-acp-selftest.js [outDir]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-acp-ui-'));
const out = path.resolve(process.argv[2] || path.join(root, 'out'));
fs.mkdirSync(out, { recursive: true });
const data = path.join(root, 'data');
const project = path.join(root, 'shop-site');
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(project, 'README.md'), '# Shop site\n');

const FAKE = path.join(__dirname, 'fakes', 'fake-acp.js');
const profiles = [
  { id: 'lp_aaaaaaaaaaaa', vendor: 'acp', agent: 'gemini', name: 'Work', useDefault: false, created: Date.now() },
  { id: 'lp_bbbbbbbbbbbb', vendor: 'acp', agent: 'kiro', name: 'Team', useDefault: false, created: Date.now() },
  { id: 'lp_cccccccccccc', vendor: 'acp', agent: 'other', command: `"${FAKE}" --acp`, name: 'Mine', useDefault: true, created: Date.now() },
];
for (const p of profiles.filter((x) => !x.useDefault)) {
  const home = path.join(data, 'linked', 'homes', p.id);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'fake-login.json'), '{}');
}
fs.writeFileSync(path.join(data, 'linked', 'profiles.json'), JSON.stringify(profiles));
// The window is told the agent is ready, so it asks for the account after each task; with no exyle account here
// that address is a closed port on this computer, and nothing is sent to exyle.ai.
fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ gatewayURL: 'http://127.0.0.1:9/v1', workspace: project, projects: [project], places: 1, modelMenu: 1, model: 'linked:lp_aaaaaaaaaaaa', control: 'ask', agent: 'build' }));

const env = {
  ...process.env,
  EXYLE_SELFTEST: path.join(__dirname, 'selftest-acp.js'),
  EXYLE_SELFTEST_OUT: out,
  EXYLE_DATA_DIR: data,
  EXYLE_GEMINI_BIN: FAKE,
  EXYLE_KIRO_BIN: FAKE,
  FAKE_CLI_LOG: path.join(root, 'cli.log'),
};
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(require('electron'), [path.join(__dirname, '..')], { env, stdio: 'inherit' });
const timer = setTimeout(() => child.kill(), 90000);
child.on('exit', (code) => {
  clearTimeout(timer);
  let result = {};
  try {
    result = JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8'));
  } catch {}
  console.log(JSON.stringify(result, null, 2));
  console.log(`pictures: ${out}`);
  const log = fs.existsSync(env.FAKE_CLI_LOG) ? fs.readFileSync(env.FAKE_CLI_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const ran = { gemini: log.some((l) => l.cli === 'acp' && l.args && l.args.includes('--acp') && /lp_a/.test(l.home)), kiro: log.some((l) => l.cli === 'acp' && l.args && l.args.includes('acp') && /lp_b/.test(l.home)) };
  const written = fs.existsSync(path.join(project, 'site.txt')) && fs.readFileSync(path.join(project, 'site.txt'), 'utf8');
  // Nothing may start an agent before the first click (Settings > Coding agents): every start comes after quietUntil.
  const early = log.filter((l) => !(l.t >= result.quietUntil));
  console.log(`started before the first click: ${early.length}${early.length ? ` ${JSON.stringify(early)}` : ''}`);
  console.log(`stand-ins started: ${JSON.stringify(ran)}; site.txt: ${JSON.stringify(written)}`);
  process.exit(code === 0 && result.ok && result.quietUntil && !early.length && ran.gemini && ran.kiro && written === 'hello world' ? 0 : 1);
});
