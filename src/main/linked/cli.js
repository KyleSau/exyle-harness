'use strict';
/**
 * Finding and running the vendors' own command-line tools: Claude Code (`claude`) and OpenAI Codex (`codex`).
 * exyle only ever runs the copy the person installed, with their own sign-in. It asks the tool whether it is signed in
 * (`claude auth status --json`, `codex login status`), which answers yes or no without printing credentials, and for
 * sign-in it opens a terminal window running the tool's own login command, which the person drives themselves.
 * exyle reads no credential file and handles no password, code or token.
 *
 * As in T3 Code (github.com/pingdotgg/t3code, MIT): the same status commands (ClaudeAuth.ts), and the Claude Code
 * session variables a parent Claude Code exports are removed so a child does not think it is part of that session
 * (ClaudeHome.ts). The terminal window for sign-in is exyle's own choice: T3 pipes the login through its server.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const BIN = {
  'claude-code': { name: 'claude', env: 'EXYLE_CLAUDE_BIN', install: 'https://docs.claude.com/en/docs/claude-code/setup' },
  codex: { name: 'codex', env: 'EXYLE_CODEX_BIN', install: 'https://developers.openai.com/codex/cli' },
};

// A Claude Code session that started exyle exports these; a claude started with them acts as part of that session.
const HOST_VARS = ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_HOST_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_DESKTOP_APP_VERSION', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_EFFORT', 'CLAUDE_PID', 'CLAUDE_AGENT_SDK_VERSION'];

/** The environment a vendor CLI runs with: the app's own, less Electron's switch and a parent Claude Code session. */
function cleanEnv(base = process.env) {
  const env = { ...base };
  for (const k of HOST_VARS) delete env[k];
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

/** Places installers put the tools that a desktop app's PATH may not have (macOS apps get a short PATH). */
function extraDirs(home = os.homedir()) {
  const dirs = [path.join(home, '.local', 'bin'), path.join(home, '.claude', 'local'), path.join(home, '.npm-global', 'bin'), path.join(home, '.bun', 'bin')];
  if (process.platform === 'win32') {
    if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
    if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'claude'));
  } else dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin');
  return dirs;
}

/**
 * Files under root along segs, newest first: a string segment is a folder or file name, a RegExp any entry it matches
 * (a version folder). Only existing files come back.
 */
function globFiles(root, segs) {
  let cur = [root];
  for (const s of segs) {
    const next = [];
    for (const d of cur) {
      if (typeof s === 'string') next.push(path.join(d, s));
      else {
        let names = [];
        try {
          names = fs.readdirSync(d);
        } catch {}
        for (const n of names) if (s.test(n)) next.push(path.join(d, n));
      }
    }
    cur = next;
  }
  const found = [];
  for (const f of cur) {
    try {
      const st = fs.statSync(f);
      if (st.isFile()) found.push({ f, t: st.mtimeMs });
    } catch {}
  }
  return found.sort((a, b) => b.t - a.t).map((x) => x.f);
}

/**
 * Copies of a tool that the vendors' own apps and editor extensions keep outside the PATH, as seen on Windows:
 * %LOCALAPPDATA%\OpenAI\Codex\bin\<id>\codex.exe (the ChatGPT / Codex app) and
 * ~/.vscode/extensions/anthropic.claude-code-<version>/resources/native-binary/claude.exe (Claude Code for VS Code).
 * The other editors use the same extension layout. Nothing is run here: only files are looked for.
 */
function appCopies(name, { home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const exe = platform === 'win32' ? '.exe' : '';
  const editors = ['.vscode', '.vscode-insiders', '.cursor', '.windsurf'].map((d) => path.join(home, d, 'extensions'));
  const out = [];
  if (name === 'claude') {
    for (const e of editors) out.push(...globFiles(e, [/^anthropic\.claude-code-/, 'resources', 'native-binary', `claude${exe}`]));
  } else if (name === 'codex') {
    if (platform === 'win32' && env.LOCALAPPDATA) out.push(...globFiles(path.join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin'), [/./, 'codex.exe']));
  } else if (name === 'opencode') {
    out.push(...globFiles(path.join(home, '.opencode', 'bin'), [`opencode${exe}`]));
  } else if (name === 'grok') {
    out.push(...globFiles(path.join(home, '.grok', 'bin'), [`grok${exe}`]));
  }
  const mtime = (f) => {
    try {
      return fs.statSync(f).mtimeMs;
    } catch {
      return 0;
    }
  };
  return out.map((f) => ({ f, t: mtime(f) })).sort((a, b) => b.t - a.t).map((x) => x.f); // newest first, across editors
}

/** Where a found copy came from, in words for Settings. */
function describe(file) {
  const f = String(file).replace(/\\/g, '/');
  if (/\/OpenAI\/Codex\/bin\//i.test(f)) return 'inside the ChatGPT / Codex app';
  const ext = /\/\.(vscode-insiders|vscode|cursor|windsurf)\/extensions\/anthropic\.claude-code-([^/]+)\//i.exec(f);
  if (ext) return `inside ${{ vscode: 'VS Code', 'vscode-insiders': 'VS Code Insiders', cursor: 'Cursor', windsurf: 'Windsurf' }[ext[1].toLowerCase()]}'s Claude Code extension`;
  if (/\/npm\/|\/\.npm-global\//i.test(f)) return 'from npm';
  return 'on this computer';
}

/**
 * Every copy of a tool on this computer: the PATH, the usual install folders and the vendors' apps (appCopies).
 * [{ path, where }], nothing run. Detect in Settings shows these, and the person picks one (use()).
 */
function detect(name, opts = {}) {
  if (!/^[\w.@+-]{1,80}$/.test(String(name || ''))) return [];
  const env = opts.env || process.env;
  const exts = (opts.platform || process.platform) === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  const dirs = [...String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean), ...extraDirs(opts.home)];
  const files = [];
  for (const d of dirs) for (const x of exts) files.push(...globFiles(d, [name + x]));
  files.push(...appCopies(name, opts));
  const seen = new Set();
  const out = [];
  for (const f of files) {
    const k = process.platform === 'win32' ? f.toLowerCase() : f;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ path: f, where: describe(f) });
  }
  return out;
}

/** The copy the person picked for each tool name (Settings > Coding agents > Detect), used before the PATH. */
const chosen = new Map();
function setChosen(map) {
  chosen.clear();
  for (const [k, v] of Object.entries(map || {})) if (typeof v === 'string' && v) chosen.set(k, v);
}

/** The installed tool's path, or '' when it is not installed. An EXYLE_*_BIN path is used as given (tests). */
function locate(vendor, env = process.env) {
  const b = BIN[vendor];
  return b ? findBin(b.name, b.env, env) : '';
}

/** A program on the PATH (or where installers put it), or the path in env[envVar] when that is set. */
function findBin(name, envVar, env = process.env) {
  if (envVar && env[envVar]) return fs.existsSync(env[envVar]) ? env[envVar] : '';
  if (!/^[\w.@+-]{1,80}$/.test(String(name || ''))) return '';
  const picked = chosen.get(name);
  if (picked) {
    try {
      if (fs.statSync(picked).isFile()) return picked;
    } catch {}
  }
  const b = { name };
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const dirs = [...String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean), ...extraDirs()];
  for (const d of dirs) {
    for (const x of exts) {
      const f = path.join(d, b.name + x);
      try {
        if (fs.statSync(f).isFile()) return f;
      } catch {}
    }
  }
  return '';
}

const quoteWin = (a) => (/^[\w.:\/\\=@+-]+$/.test(a) ? a : `"${String(a).replace(/"/g, '""')}"`);

/**
 * Starts the tool. A .js file runs under this program's Node (the tests' stand-ins); a .cmd or .bat (npm's shims on
 * Windows) runs through cmd, as Node no longer starts those directly. Arguments here are fixed flags, ids and model
 * names, never text the person typed: that goes on stdin.
 */
function start(bin, args, { env, cwd } = {}) {
  const opts = { cwd, env: env || cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true };
  if (/\.(c?js|mjs)$/i.test(bin)) return spawn(process.execPath, [bin, ...args], { ...opts, env: { ...opts.env, ELECTRON_RUN_AS_NODE: '1' } });
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) return spawn(`"${bin}" ${args.map(quoteWin).join(' ')}`, { ...opts, shell: true });
  return spawn(bin, args, opts);
}

/** Runs the tool to the end: { code, out } (out capped at 64 kB). */
function run(bin, args, { env, cwd, timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = start(bin, args, { env, cwd });
    } catch (e) {
      return resolve({ code: -1, out: '', error: e.message });
    }
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d) => { if (out.length < 65536) out += d; });
    child.stderr.on('data', () => {});
    child.stdin.end();
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out, error: e.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
}

/**
 * What a profile's tool says about itself: { installed, version, signedIn, how, bin }.
 * signedIn is true, false, or null when the tool's answer could not be read.
 */
async function check(vendor, env) {
  const bin = locate(vendor, env);
  if (!bin) return { installed: false, bin: '', version: '', signedIn: false, install: BIN[vendor].install };
  const v = await run(bin, ['--version'], { env, timeoutMs: 15000 });
  const version = (String(v.out).match(/\d+\.\d+\.\d+[\w.-]*/) || [''])[0];
  let signedIn = null;
  let how = '';
  if (vendor === 'claude-code') {
    const s = await run(bin, ['auth', 'status', '--json'], { env });
    try {
      const j = JSON.parse(String(s.out).trim().split('\n').pop());
      signedIn = Boolean(j.loggedIn);
      how = j.authMethod || j.subscriptionType || '';
    } catch {
      signedIn = s.code === 0 ? null : false;
    }
  } else {
    const s = await run(bin, ['login', 'status'], { env });
    signedIn = s.code === 0;
    how = /chatgpt/i.test(s.out) ? 'ChatGPT' : /api key/i.test(s.out) ? 'API key' : '';
  }
  return { installed: v.code === 0, bin, version, signedIn, how: String(how).slice(0, 40), install: BIN[vendor].install };
}

/** The tool's own login command, as the person would type it. */
const loginArgs = (vendor) => (vendor === 'claude-code' ? ['auth', 'login'] : ['login']);

/**
 * What an ACP agent's profile says about itself: installed (found), its version where the agent documents a version
 * flag, and signed in only where it documents a command that says so (Kiro's whoami); otherwise null, and a task
 * that needs sign-in says so when it starts.
 */
async function checkAcp(preset, bin, env) {
  if (!bin) return { installed: false, bin: '', version: '', signedIn: false, install: preset.install };
  let version = '';
  let installed = true;
  if (preset.version) {
    const v = await run(bin, preset.version, { env, timeoutMs: 15000 });
    version = (String(v.out).match(/\d+\.\d+\.\d+[\w.-]*/) || [''])[0];
    installed = v.code === 0 || Boolean(version);
  }
  let signedIn = null;
  if (installed && preset.whoami) {
    const s = await run(bin, preset.whoami, { env });
    signedIn = /not (logged|signed) in/i.test(s.out) ? false : s.code === 0 ? true : null;
  }
  return { installed, bin, version, signedIn, how: '', install: preset.install };
}

/**
 * Writes a small script that sets the profile's home and runs the tool's login, and opens it in a terminal window
 * the person sees and drives. opener(file) does the opening (Electron's shell.openPath, or nothing in a test).
 * @returns {{ script: string }}
 */
function openLogin({ vendor, bin, homeVar, home, dir, opener, args: given, who: name, hint = '' }) {
  fs.mkdirSync(dir, { recursive: true });
  const args = (given || loginArgs(vendor)).map(quoteWin).join(' ');
  const who = name || (vendor === 'claude-code' ? 'Claude Code' : 'Codex');
  let script;
  if (process.platform === 'win32') {
    script = path.join(dir, `sign-in-${vendor}.cmd`);
    const lines = ['@echo off', `title Sign in to ${who} for Exyle`, `echo Signing in with ${who}'s own login. Exyle never sees your password or token.`, 'echo.'];
    if (home) lines.push(`set "${homeVar}=${home}"`);
    for (const k of HOST_VARS) lines.push(`set "${k}="`);
    if (hint) lines.push(`echo ${hint.replace(/[&|<>^%]/g, '')}`, 'echo.');
    lines.push(`call "${bin}" ${args}`, 'echo.', 'echo When it says you are signed in, close this window and press "Check again" in Exyle.', 'pause');
    fs.writeFileSync(script, lines.join('\r\n') + '\r\n');
  } else {
    script = path.join(dir, `sign-in-${vendor}.command`);
    const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
    const lines = ['#!/bin/sh', `echo "Signing in with ${who}'s own login. Exyle never sees your password or token."`];
    if (home) lines.push(`export ${homeVar}=${q(home)}`);
    if (hint) lines.push(`echo ${q(hint)}`);
    lines.push(`unset ${HOST_VARS.join(' ')}`, `${q(bin)} ${args}`, 'echo', 'echo "When it says you are signed in, close this window and press Check again in Exyle."', 'read -r _');
    fs.writeFileSync(script, lines.join('\n') + '\n', { mode: 0o700 });
  }
  if (opener) opener(script);
  return { script };
}

module.exports = { BIN, HOST_VARS, cleanEnv, locate, findBin, detect, appCopies, describe, setChosen, start, run, check, checkAcp, openLogin, loginArgs };
