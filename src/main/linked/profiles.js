'use strict';
/**
 * Linked accounts: the person's own Claude (through the Claude Code CLI) and ChatGPT plan (through OpenAI's Codex
 * CLI), several of each. A profile is a name and a folder of its own under the app's data folder, which the vendor's
 * CLI uses as its home (CLAUDE_CONFIG_DIR for Claude Code, CODEX_HOME for Codex): the CLI signs in there and keeps its
 * own credentials there. exyle never reads that folder's credentials, never asks for a password or token, and never
 * sends anything from it anywhere. A profile may instead use the CLI's usual home (the login the person already has
 * in a terminal): then no folder of exyle's is involved at all.
 *
 * The idea of one config folder per account is T3 Code's (github.com/pingdotgg/t3code, MIT): ClaudeHome.ts and
 * CodexHomeLayout.ts. This file is exyle's own.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { PRESETS, otherLabel, checkCommand } = require('./acp-agents');

const VENDORS = {
  'claude-code': { label: 'Claude', cli: 'Claude Code', homeVar: 'CLAUDE_CONFIG_DIR' },
  codex: { label: 'ChatGPT', cli: 'Codex', homeVar: 'CODEX_HOME' },
  acp: { label: 'ACP agent', cli: 'ACP agent', homeVar: '' }, // an agent from acp-agents.js: see kind()
};

/**
 * What a profile runs on: its label ("Gemini"), the tool's name ("Gemini CLI") and the variable that moves the tool's
 * home ('' when the tool documents none: such a profile always uses this computer's sign-in).
 */
function kind(p) {
  if (p.vendor !== 'acp') return VENDORS[p.vendor] || { label: p.vendor, cli: p.vendor, homeVar: '' };
  const preset = PRESETS[p.agent] || PRESETS.other;
  if (p.agent === 'other') {
    const name = otherLabel(p.command);
    return { label: name, cli: name, homeVar: '', preset };
  }
  return { label: preset.label, cli: preset.cli, homeVar: preset.homeVar || '', preset };
}
const valid = (p) => p && VENDORS[p.vendor] && /^lp_[a-z0-9]{8,32}$/.test(p.id) && (p.vendor !== 'acp' || (PRESETS[p.agent] && (p.agent !== 'other' || typeof p.command === 'string')));
const NAME = /^[^\u0000-\u001f<>]{1,40}$/;

class Profiles {
  /** @param {{ dir: string }} opts dir: the app's data folder; profiles live in dir/linked */
  constructor({ dir }) {
    this.root = path.join(dir, 'linked');
    this.file = path.join(this.root, 'profiles.json');
    fs.mkdirSync(this.root, { recursive: true });
    this.list = [];
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(data)) this.list = data.filter(valid);
    } catch {}
  }

  save() {
    fs.writeFileSync(this.file, JSON.stringify(this.list, null, 2));
  }

  all() {
    return this.list.map((p) => ({ ...p }));
  }

  get(id) {
    return this.list.find((p) => p.id === id) || null;
  }

  /** The folder the vendor's CLI uses for this profile, or '' for the CLI's usual home. */
  home(p) {
    return p.useDefault || !kind(p).homeVar ? '' : path.join(this.root, 'homes', p.id);
  }

  /**
   * A new profile. useDefault: the CLI's usual home (~/.claude, ~/.codex), only one such profile per vendor.
   * @returns the profile
   */
  add({ vendor, name, useDefault = false, agent = '', command = '' }) {
    if (!VENDORS[vendor]) throw new Error('Pick Claude, ChatGPT or an agent.');
    const extra = {};
    if (vendor === 'acp') {
      if (!PRESETS[agent]) throw new Error('Pick an agent from the list.');
      extra.agent = agent;
      if (agent === 'other') extra.command = checkCommand(command);
    }
    const k = kind({ vendor, ...extra });
    if (vendor === 'acp' && !k.homeVar) useDefault = true; // the agent has no documented folder of its own to move
    // Profiles of the same agent: same vendor, and for ACP the same preset (and the same command for "Other").
    const same = (p) => p.vendor === vendor && (vendor !== 'acp' || (p.agent === extra.agent && (agent !== 'other' || p.command === extra.command)));
    const clean = String(name || '').trim() || (useDefault ? 'My usual sign-in' : `${k.label} account`);
    if (!NAME.test(clean)) throw new Error('Give the account a short name (up to 40 characters).');
    if (useDefault && this.list.some((p) => same(p) && p.useDefault)) throw new Error(k.homeVar || vendor !== 'acp' ? `Your usual ${k.cli} sign-in is already linked.` : `${k.cli} is already linked. It uses this computer's sign-in, so one is enough.`);
    if (this.list.some((p) => same(p) && p.name.toLowerCase() === clean.toLowerCase())) throw new Error(`There is already a ${k.label} account called "${clean}".`);
    if (this.list.length >= 20) throw new Error('At most 20 linked accounts.');
    const p = { id: `lp_${crypto.randomBytes(6).toString('hex')}`, vendor, ...extra, name: clean, useDefault: Boolean(useDefault), created: Date.now() };
    if (this.home(p)) fs.mkdirSync(this.home(p), { recursive: true });
    this.list.push(p);
    this.save();
    return { ...p };
  }

  rename(id, name) {
    const p = this.get(id);
    const clean = String(name || '').trim();
    if (!p) throw new Error('That account is not linked.');
    if (!NAME.test(clean)) throw new Error('Give the account a short name (up to 40 characters).');
    p.name = clean;
    this.save();
    return { ...p };
  }

  /**
   * Unlinks a profile. Its own folder (and the CLI's sign-in in it) is deleted; a profile on the CLI's usual home
   * leaves that home alone (the person signs out in their terminal if they want to).
   */
  remove(id) {
    const p = this.get(id);
    if (!p) return false;
    this.list = this.list.filter((x) => x.id !== id);
    this.save();
    if (this.home(p)) fs.rmSync(this.home(p), { recursive: true, force: true });
    return true;
  }

  /** The environment for the vendor's CLI with this profile: only its home changes. */
  env(p, base = process.env) {
    const env = { ...base };
    const home = this.home(p);
    if (!home) return env;
    env[kind(p).homeVar] = home;
    return env;
  }
}

/** "Claude · Work", the Model menu's name for a profile. */
const label = (p) => `${kind(p).label} · ${p.name}`;

module.exports = { Profiles, VENDORS, label, kind };
