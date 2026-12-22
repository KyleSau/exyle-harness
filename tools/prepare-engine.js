'use strict';
/**
 * Puts the one agent engine program an installer carries into desktop/engine, for the system this runs on:
 *
 *   node tools/prepare-engine.js [--arch x64|arm64]
 *
 * npm installs the engine as one package per system and processor (opencode-windows-x64, opencode-darwin-arm64, ...),
 * each about 200 MB. An installer must carry exactly one, so they are left out of the app and this one file is
 * shipped beside it (electron-builder.yml, extraResources; src/main/engine.js looks there first).
 *
 * On Intel and AMD processors the "baseline" build is the one shipped: it runs on every 64-bit processor. The
 * other build needs AVX2 and stops with "illegal instruction" on a processor without it.
 *
 * Nothing is downloaded: the program comes from node_modules as `npm ci` left it, and its version is checked
 * against the version the lockfile names. The program is run once (--version) when it is for this processor.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const want = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : '';
};
const system = { win32: 'windows', darwin: 'darwin', linux: 'linux' }[process.platform];
const arch = want('arch') || process.arch;
if (!system) throw new Error(`No engine is published for ${process.platform}.`);
if (!['x64', 'arm64'].includes(arch)) throw new Error('--arch must be x64 or arm64');

const expected = require(path.join(root, 'node_modules', 'opencode-ai', 'package.json')).version;
const file = process.platform === 'win32' ? 'opencode.exe' : 'opencode';
const names = arch === 'x64' ? [`opencode-${system}-x64-baseline`, `opencode-${system}-x64`] : [`opencode-${system}-${arch}`];

let found = null;
for (const name of names) {
  const dir = path.join(root, 'node_modules', name);
  const program = path.join(dir, 'bin', file);
  if (!fs.existsSync(program)) continue;
  const version = require(path.join(dir, 'package.json')).version;
  if (version !== expected) throw new Error(`${name} is ${version}, but opencode-ai is ${expected}.`);
  found = { name, program, version };
  break;
}
if (!found) throw new Error(`No engine program for ${system} ${arch} in node_modules (looked for ${names.join(', ')}). Run npm ci first.`);

const out = path.join(root, 'engine');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const target = path.join(out, file);
fs.copyFileSync(found.program, target);
fs.chmodSync(target, 0o755);
// The engine is MIT licensed: its notice travels with the program.
fs.copyFileSync(path.join(root, 'node_modules', 'opencode-ai', 'LICENSE'), path.join(out, 'LICENSE-engine.txt'));

let ran = 'not run (built for another processor)';
if (arch === process.arch) {
  ran = execFileSync(target, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 60000 }).trim();
  if (!ran.includes(expected)) throw new Error(`The engine answered "${ran}" to --version; ${expected} was expected.`);
}
const note = { package: found.name, version: found.version, system, arch, bytes: fs.statSync(target).size };
fs.writeFileSync(path.join(out, 'engine.json'), `${JSON.stringify(note, null, 2)}\n`);
console.log(`engine: ${found.name} ${found.version}, ${Math.round(note.bytes / 1024 / 1024)} MB, --version: ${ran}`);
