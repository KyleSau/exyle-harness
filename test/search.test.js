'use strict';

// The search program the engine uses (ripgrep). Left alone, the engine downloads it when the first task starts on a
// computer that has none. An installer carries it (tools/prepare-search.js) and the app puts it first on the
// engine's search path (src/main/engine.js). Nothing here downloads anything.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { pick, checked, unpack, programIn, VERSION, FILES } = require('../tools/prepare-search');
const { searchDir, withSearchFirst } = require('../src/main/engine');

test('a search program is listed for every system an installer is built for, each with a sum of its own', () => {
  for (const key of ['windows-x64', 'linux-x64', 'darwin-arm64', 'darwin-x64']) {
    assert.ok(FILES[key], key);
    assert.match(FILES[key].sha256, /^[0-9a-f]{64}$/, key);
    assert.ok(FILES[key].file.startsWith(`ripgrep-${VERSION}-`), key);
  }
  assert.equal(new Set(Object.values(FILES).map((f) => f.sha256)).size, Object.keys(FILES).length);
  // The same files, from the same place, that engine 1.19.6 asks for itself.
  assert.equal(pick('windows', 'x64').url, 'https://github.com/BurntSushi/ripgrep/releases/download/15.1.0/ripgrep-15.1.0-x86_64-pc-windows-msvc.zip');
  assert.equal(pick('linux', 'x64').file, 'ripgrep-15.1.0-x86_64-unknown-linux-musl.tar.gz');
  assert.equal(pick('darwin', 'arm64').file, 'ripgrep-15.1.0-aarch64-apple-darwin.tar.gz');
  assert.equal(pick('darwin', 'x64').file, 'ripgrep-15.1.0-x86_64-apple-darwin.tar.gz');
  assert.throws(() => pick('linux', 'riscv64'), /No search program is listed for linux riscv64/);
});

test('a file whose sum is not the expected one is refused before anything is unpacked', () => {
  const bytes = Buffer.from('a release file');
  const sum = crypto.createHash('sha256').update(bytes).digest('hex');
  assert.equal(checked(bytes, sum), bytes);
  assert.throws(() => checked(Buffer.from('a release file, changed'), sum, 'ripgrep.zip'), /ripgrep\.zip is not the file that was expected.*Nothing was unpacked/);
});

test('a release file is unpacked with what this system has, and the program is found one folder down', () => {
  // Packed the way ripgrep packs its releases: one folder holding the program and its licence. A .zip on Windows,
  // a .tar.gz elsewhere.
  const win = process.platform === 'win32';
  const name = win ? 'rg.exe' : 'rg';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-search-test-'));
  const inner = `ripgrep-${VERSION}-pretend`;
  fs.mkdirSync(path.join(tmp, 'src', inner), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'src', inner, name), 'a pretend program');
  fs.writeFileSync(path.join(tmp, 'src', inner, 'LICENSE-MIT'), 'a pretend licence');
  const tar = win ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  const archive = path.join(tmp, win ? 'release.zip' : 'release.tar.gz');
  execFileSync(tar, win ? ['-a', '-cf', archive, '-C', path.join(tmp, 'src'), inner] : ['-czf', archive, '-C', path.join(tmp, 'src'), inner], { windowsHide: true });
  if (win) assert.equal(fs.readFileSync(archive).subarray(0, 2).toString('latin1'), 'PK', 'the test file really is a zip');

  const out = unpack(archive, path.join(tmp, 'out'));
  const program = programIn(out, name);
  assert.equal(fs.readFileSync(program, 'utf8'), 'a pretend program');
  assert.ok(fs.existsSync(path.join(path.dirname(program), 'LICENSE-MIT')), 'its licence notice is beside it');
  assert.throws(() => programIn(out, 'something-else'), /No something-else in the unpacked file/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('an installed app finds the search program it carries; a source folder has none and changes nothing', () => {
  const resources = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-search-res-'));
  assert.equal(searchDir({ resources, platform: 'win32' }), null);
  assert.equal(searchDir({ resources: undefined }), null);
  fs.mkdirSync(path.join(resources, 'engine', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(resources, 'engine', 'bin', 'rg.exe'), 'x');
  assert.equal(searchDir({ resources, platform: 'win32' }), path.join(resources, 'engine', 'bin'));
  assert.equal(searchDir({ resources, platform: 'linux' }), null, 'a Windows program is not taken for a Linux one');
  fs.writeFileSync(path.join(resources, 'engine', 'bin', 'rg'), 'x');
  assert.equal(searchDir({ resources, platform: 'darwin' }), path.join(resources, 'engine', 'bin'));
  fs.rmSync(resources, { recursive: true, force: true });
});

test("the carried search program comes first on the engine's search path, under the name the path already has", () => {
  // Windows: the variable is usually spelled Path.
  assert.deepEqual(withSearchFirst({ Path: 'C:\\Windows;C:\\Tools', OTHER: '1' }, 'C:\\App\\resources\\engine\\bin', 'win32'), {
    OTHER: '1',
    Path: 'C:\\App\\resources\\engine\\bin;C:\\Windows;C:\\Tools',
  });
  // Two spellings: Windows takes the first in sorting order, so that one is kept and it is the only one left.
  assert.deepEqual(withSearchFirst({ Path: 'B', PATH: 'A' }, 'D', 'win32'), { PATH: 'D;A' });
  // Elsewhere only PATH is the search path; a variable named Path is something else and is left alone.
  assert.deepEqual(withSearchFirst({ PATH: '/usr/bin:/bin', Path: 'kept' }, '/opt/Exyle/resources/engine/bin', 'linux'), {
    PATH: '/opt/Exyle/resources/engine/bin:/usr/bin:/bin',
    Path: 'kept',
  });
  assert.deepEqual(withSearchFirst({}, '/x', 'darwin'), { PATH: '/x' });
  // Nothing carried: the environment is handed back as it was.
  const env = { PATH: '/usr/bin' };
  assert.equal(withSearchFirst(env, null, 'linux'), env);
});
