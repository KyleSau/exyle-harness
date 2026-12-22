'use strict';
/**
 * Puts the search program the agent engine uses (ripgrep) into desktop/engine/bin, for the system this runs on:
 *
 *   node tools/prepare-search.js [--arch x64|arm64]
 *
 * Why: on a computer that has no `rg` on its search path, the engine downloads this same file from this same
 * address the first time a task starts, and checks nothing. An installer carries it instead, checked here against
 * the sum written below, and src/main/engine.js puts the folder first on the engine's search path. So an installed
 * app fetches nothing, and every customer runs the same version.
 *
 * Unlike tools/prepare-engine.js, this one downloads: one file of about 2 MB from ripgrep's own releases on GitHub.
 * The build machines run it (.github/workflows/desktop-build.yml) after prepare-engine.js, which empties the engine
 * folder first. Run on a person's own computer it downloads that file there.
 *
 * The version and the file names are the ones engine 1.19.6 asks for itself. When the engine is updated, look at
 * what the new one asks for (its log says "downloading ripgrep" with the address) and change both here.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const VERSION = '15.1.0';
const SOURCE = `https://github.com/BurntSushi/ripgrep/releases/download/${VERSION}/`;
// The SHA-256 of each release file, as GitHub's own record of the release gives it (each file's "digest", read on
// 14 Dec 2026). A file that does not match is not unpacked.
const FILES = {
  'windows-x64': { file: `ripgrep-${VERSION}-x86_64-pc-windows-msvc.zip`, sha256: '124510b94b6baa3380d051fdf4650eaa80a302c876d611e9dba0b2e18d87493a' },
  'linux-x64': { file: `ripgrep-${VERSION}-x86_64-unknown-linux-musl.tar.gz`, sha256: '1c9297be4a084eea7ecaedf93eb03d058d6faae29bbc57ecdaf5063921491599' },
  'darwin-arm64': { file: `ripgrep-${VERSION}-aarch64-apple-darwin.tar.gz`, sha256: '378e973289176ca0c6054054ee7f631a065874a352bf43f0fa60ef079b6ba715' },
  'darwin-x64': { file: `ripgrep-${VERSION}-x86_64-apple-darwin.tar.gz`, sha256: '64811cb24e77cac3057d6c40b63ac9becf9082eedd54ca411b475b755d334882' },
};
// No file is larger than about 2.3 MB. Anything far above that is not a ripgrep release.
const MAX_BYTES = 20 * 1024 * 1024;

/** The release file for a system and processor, with its address. */
function pick(system, arch) {
  const found = FILES[`${system}-${arch}`];
  if (!found) throw new Error(`No search program is listed for ${system} ${arch}.`);
  return { ...found, url: SOURCE + found.file };
}

/** The bytes, if their SHA-256 is the expected one. */
function checked(bytes, sha256, name = 'The file') {
  const got = crypto.createHash('sha256').update(bytes).digest('hex');
  if (got !== sha256) throw new Error(`${name} is not the file that was expected: its SHA-256 is ${got}, not ${sha256}. Nothing was unpacked.`);
  return bytes;
}

/** Unpack a release file (.zip or .tar.gz) into `dir`, with the tar this system has. */
function unpack(archive, dir) {
  fs.mkdirSync(dir, { recursive: true });
  // Windows has a tar of its own that reads zip files. The tar that comes with Git does not, and is often found
  // first, so the system's own is named in full.
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  execFileSync(tar, ['-xf', archive, '-C', dir], { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true });
  return dir;
}

/** The program inside an unpacked release: one folder down, as ripgrep packs it, or at the top. */
function programIn(dir, name) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const candidate = entry.isDirectory() ? path.join(dir, entry.name, name) : path.join(dir, entry.name);
    if (path.basename(candidate) === name && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`No ${name} in the unpacked file.`);
}

async function main() {
  const want = (name) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : '';
  };
  const system = { win32: 'windows', darwin: 'darwin', linux: 'linux' }[process.platform];
  const arch = want('arch') || process.arch;
  const target = pick(system, arch);
  const engineDir = path.join(root, 'engine');
  if (!fs.existsSync(engineDir)) throw new Error('desktop/engine is not there. Run tools/prepare-engine.js first.');

  const response = await fetch(target.url, { redirect: 'follow', signal: AbortSignal.timeout(120000) });
  if (!response.ok) throw new Error(`${target.url} answered ${response.status}.`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_BYTES) throw new Error(`${target.file} is ${bytes.length} bytes: too large to be a ripgrep release.`);
  checked(bytes, target.sha256, target.file);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-search-'));
  try {
    const archive = path.join(tmp, target.file);
    fs.writeFileSync(archive, bytes);
    const name = process.platform === 'win32' ? 'rg.exe' : 'rg';
    const program = programIn(unpack(archive, path.join(tmp, 'out')), name);
    const bin = path.join(engineDir, 'bin');
    fs.rmSync(bin, { recursive: true, force: true });
    fs.mkdirSync(bin, { recursive: true });
    const out = path.join(bin, name);
    fs.copyFileSync(program, out);
    fs.chmodSync(out, 0o755);
    // ripgrep may be used under the MIT licence or the Unlicense: its notice travels with the program.
    const notice = ['LICENSE-MIT', 'UNLICENSE', 'COPYING'].map((f) => path.join(path.dirname(program), f)).find((f) => fs.existsSync(f));
    if (!notice) throw new Error('The release carries no licence notice.');
    fs.copyFileSync(notice, path.join(engineDir, 'LICENSE-ripgrep.txt'));

    let ran = 'not run (built for another processor)';
    if (arch === process.arch) {
      ran = execFileSync(out, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 60000 }).split('\n')[0].trim();
      if (!ran.includes(`ripgrep ${VERSION}`)) throw new Error(`The search program answered "${ran}" to --version; ripgrep ${VERSION} was expected.`);
    }
    const note = { program: 'ripgrep', version: VERSION, file: target.file, sha256: target.sha256, system, arch, bytes: fs.statSync(out).size };
    fs.writeFileSync(path.join(engineDir, 'search.json'), `${JSON.stringify(note, null, 2)}\n`);
    console.log(`search: ${target.file}, sum as expected, ${Math.round(note.bytes / 1024)} KB, --version: ${ran}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}

module.exports = { pick, checked, unpack, programIn, VERSION, FILES };
