'use strict';
// Linked accounts in the real desktop window, off-screen, against stand-ins for `claude` and `codex` (test/fakes):
// two linked accounts in Settings, a task on "Claude · Work" that asks to run a command (the approval card, allowed),
// and a task on "ChatGPT · Plus" that answers. No exyle account, model or network is involved: the window is told the
// agent is ready so its message box shows, and the exyle engine itself is not used by these tasks.
//
//   node test/run-linked-selftest.js [outDir]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-linked-ui-'));
const out = path.resolve(process.argv[2] || path.join(root, 'out'));
fs.mkdirSync(out, { recursive: true });
const data = path.join(root, 'data');
const project = path.join(root, 'shop-site');
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(project, 'README.md'), '# Shop site\n');

// Two linked accounts, both signed in (the stand-ins look for fake-login.json in their home).
const profiles = [
  { id: 'lp_aaaaaaaaaaaa', vendor: 'claude-code', name: 'Work', useDefault: false, created: Date.now() },
  { id: 'lp_bbbbbbbbbbbb', vendor: 'codex', name: 'Plus', useDefault: false, created: Date.now() },
];
for (const p of profiles) {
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
  EXYLE_SELFTEST: path.join(__dirname, 'selftest-linked.js'),
  EXYLE_SELFTEST_OUT: out,
  EXYLE_DATA_DIR: data,
  EXYLE_CLAUDE_BIN: path.join(__dirname, 'fakes', 'fake-claude.js'),
  EXYLE_CODEX_BIN: path.join(__dirname, 'fakes', 'fake-codex.js'),
  EXYLE_OPENCODE_BIN: path.join(__dirname, 'fakes', 'fake-acp.js'), // connected and disconnected in Settings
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
  const ran = { claude: log.some((l) => l.cli === 'claude' && l.args[0] === '-p'), codex: log.some((l) => l.cli === 'codex' && l.args[0] === 'app-server') };
  // Nothing may start an agent before the first click (Settings > Coding agents): every start comes after quietUntil.
  const early = log.filter((l) => !(l.t >= result.quietUntil));
  console.log(`started before the first click: ${early.length}${early.length ? ` ${JSON.stringify(early)}` : ''}`);
  console.log(`stand-ins started: ${JSON.stringify(ran)}`);
  process.exit(code === 0 && result.ok && result.quietUntil && !early.length && ran.claude && ran.codex ? 0 : 1);
});
