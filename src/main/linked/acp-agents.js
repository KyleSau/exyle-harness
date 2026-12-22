'use strict';
/**
 * Coding agents that speak the Agent Client Protocol (agentclientprotocol.com), linked like Claude Code and Codex:
 * the person installs the agent and signs in with the agent's own login; exyle starts it in ACP mode over stdio
 * (acp.js) and never sees or handles its credentials. Each preset below was checked against the agent's own docs on
 * 16 Dec 2026. A field left out was not documented there and is not guessed:
 *
 *   args      the flags that start it as an ACP agent on stdin/stdout
 *   homeVar   the documented variable that moves its config and sign-in folder (one folder per profile); without one
 *             a profile uses this computer's sign-in for that agent
 *   login     the agent's own login, run in a terminal window the person drives ([] = start it and sign in inside)
 *   version   the flag that prints its version
 *   whoami    a command that prints whether it is signed in (text, read for "not logged in")
 *
 * "Other ACP agent" takes a command the person types (for agents not listed, or an adapter such as pi-acp).
 */
const fs = require('node:fs');
const path = require('node:path');

const PRESETS = {
  gemini: { label: 'Gemini', cli: 'Gemini CLI', bin: 'gemini', args: ['--acp'], homeVar: 'GEMINI_CLI_HOME', install: 'https://geminicli.com/docs/', login: [], loginHint: 'Pick "Sign in with Google". When it says you are signed in, type /quit.', version: ['--version'] },
  qwen: { label: 'Qwen', cli: 'Qwen Code', bin: 'qwen', args: ['--acp'], install: 'https://github.com/QwenLM/qwen-code', login: [], loginHint: 'Type /auth and follow it. When it says you are signed in, type /quit.' },
  goose: { label: 'Goose', cli: 'Goose', bin: 'goose', args: ['acp'], homeVar: 'GOOSE_PATH_ROOT', install: 'https://goose-docs.ai/docs/getting-started/installation', login: ['configure'], loginHint: 'Pick a provider and follow the steps.', version: ['--version'] },
  kiro: { label: 'Kiro', cli: 'Kiro CLI', bin: 'kiro-cli', args: ['acp'], homeVar: 'KIRO_HOME', install: 'https://kiro.dev/docs/getting-started/installation', login: ['login'], loginHint: '', version: ['-V'], whoami: ['whoami'] },
  opencode: { label: 'OpenCode', cli: 'OpenCode', bin: 'opencode', args: ['acp'], install: 'https://opencode.ai', login: ['auth', 'login'], loginHint: 'Pick a provider and follow the steps.' },
  grok: { label: 'Grok', cli: 'Grok Build', bin: 'grok', args: ['agent', 'stdio'], install: 'https://docs.grok.com/build/overview', login: [], loginHint: 'It opens your browser to sign in. When it is done, type /quit or close this window.' },
  antigravity: { label: 'Antigravity', cli: 'Antigravity CLI', bin: 'agy', args: ['acp'], install: 'https://antigravity.google/docs/getting-started?tab=cli', login: [], loginHint: 'Sign in when it asks. When it is done, close this window.', version: ['--version'] },
  other: { label: 'ACP agent', cli: 'ACP agent', bin: '', args: [], install: 'https://agentclientprotocol.com/overview/agents', login: null },
};
for (const [key, p] of Object.entries(PRESETS)) p.envBin = `EXYLE_${key.toUpperCase()}_BIN`; // a test's stand-in

/** "npx -y pi-acp --flag" -> ['npx', '-y', 'pi-acp', '--flag']; quotes keep spaces. */
function split(command) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(command || '')))) out.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
  return out;
}

/** The name an "Other" agent goes by: the package or program it runs ("npx -y pi-acp" -> "pi-acp"). */
function otherLabel(command) {
  const runners = /^(npx|bunx|pnpx|uvx|pipx|dlx|pnpm|bun|run|exec|node|python3?|uv)$/i;
  const word = split(command).find((w) => !w.startsWith('-') && !runners.test(path.basename(w).replace(/\.(exe|cmd|bat|js|mjs|py)$/i, '')));
  const name = path.basename(word || 'ACP agent').replace(/\.(exe|cmd|bat|js|mjs|py)$/i, '').replace(/@[^@/]*$/, '');
  return name.slice(0, 24) || 'ACP agent';
}

/** Checks a typed command: one line, a program and its flags. */
function checkCommand(command) {
  const c = String(command || '').trim();
  if (!c || c.length > 300 || /[\r\n\u0000]/.test(c)) throw new Error('Type the command that starts the agent in ACP mode, like: my-agent acp');
  if (/[|&;<>`$]/.test(c)) throw new Error('Type a plain command (a program and its flags), without pipes or other shell symbols.');
  return c;
}

/**
 * The program and arguments a profile's agent starts with, and its path ('' when not installed).
 * find(name, envVar, env) is cli.findBin.
 */
function command(p, env, find) {
  const preset = PRESETS[p.agent];
  if (!preset) return { bin: '', args: [] };
  if (p.agent !== 'other') return { bin: find(preset.bin, preset.envBin, env), args: preset.args.slice() };
  const words = split(p.command);
  const prog = words[0] || '';
  let bin = '';
  if (path.isAbsolute(prog) || /[\\/]/.test(prog)) bin = fs.existsSync(prog) ? path.resolve(prog) : '';
  else if (prog) bin = find(prog, '', env);
  return { bin, args: words.slice(1) };
}

module.exports = { PRESETS, split, otherLabel, checkCommand, command };
