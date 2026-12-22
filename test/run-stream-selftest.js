'use strict';
/** Streaming leaves older messages alone: selections survive, a drag holds the stream (selftest-stream.js). */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-stream-'));
const out = path.resolve(process.argv[2] || path.join(root, 'out'));
fs.mkdirSync(out, { recursive: true });
// Nothing leaves the PC: the window's server is a closed local port.
const data = path.join(root, 'data');
fs.mkdirSync(data, { recursive: true });
fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ gatewayURL: 'http://127.0.0.1:9/v1' }));
// EXYLE_TEST_APP: an installed or unpacked copy of the app to run instead of this source folder.
const installed = process.env.EXYLE_TEST_APP;
const env = {
  ...process.env,
  EXYLE_SELFTEST: path.join(__dirname, 'selftest-stream.js'),
  EXYLE_SELFTEST_OUT: out,
  EXYLE_DATA_DIR: data,
};
delete env.ELECTRON_RUN_AS_NODE;
const child = installed ? spawn(installed, [], { env, stdio: 'inherit' }) : spawn(require('electron'), [path.join(__dirname, '..')], { env, stdio: 'inherit' });
child.on('error', (e) => {
  console.error(`The app could not be started: ${e.message}`);
  process.exit(1);
});
const timer = setTimeout(() => child.kill(), 60000);
child.on('exit', (status) => {
  clearTimeout(timer);
  const file = path.join(out, 'result.json');
  const result = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { ok: false, error: `Electron exited ${status} without a result` };
  console.log(JSON.stringify(result, null, 2));
  console.log(`screenshots: ${out}`);
  process.exit(result.ok && status === 0 ? 0 : 1);
});
