'use strict';
/**
 * Skills, as in OpenCode and Claude Code: a folder with a SKILL.md whose header names the skill and says in one line
 * when to use it, and whose body is the instructions. The engine lists the skills it has to the model (its `skill`
 * tool) and runs one as a command ("/name arguments"); the model reads a skill's instructions only when it uses it.
 *
 * Where they come from (the engine's own pickup of the person's ~/.claude and of a folder's settings is off, see
 * engine.js ISOLATE):
 *   mine    the app's own skills folder (engine/config/opencode/skills), which the engine reads by itself. Added here
 *           from a folder that has a SKILL.md or written new in the window; removed here.
 *   folder  the open project's .opencode/skills, .claude/skills and .agents/skills. Listed, but given to the engine
 *           (config skills.paths) only after the person said "use this folder's skills" for that folder.
 * A skill that is off is denied by name (permission skill), so the model is not offered it, and it is not run as a
 * command. The engine's built-in skill about its own settings files is always off: they are the app's to write.
 * A skill is only instructions; whatever it tells the agent to run still goes through the approval mode.
 */
const fs = require('node:fs');
const path = require('node:path');

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const BUILT_IN_OFF = ['customize-opencode'];
const FOLDER_PLACES = ['.opencode/skills', '.opencode/skill', '.claude/skills', '.agents/skills'];
const LIMITS = { files: 300, bytes: 20 * 1024 * 1024, depth: 6, skillMd: 200 * 1024 };
const SKIP = new Set(['.git', 'node_modules', '__pycache__', '.venv']);

const ownDir = (engineDataDir) => path.join(engineDataDir, 'config', 'opencode', 'skills');

/** The header of a SKILL.md: plain `key: value` lines between --- lines (quotes allowed, `>`/`|` folded text too). */
function parseSkill(text) {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(String(text || ''));
  if (!m) return null;
  const head = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let v = kv[2].trim();
    if (/^[>|][-+]?$/.test(v)) {
      const more = [];
      while (i + 1 < lines.length && /^\s+\S|^\s*$/.test(lines[i + 1])) more.push(lines[++i].trim());
      v = more.join(' ').trim();
    } else if (/^".*"$/.test(v)) {
      try {
        v = JSON.parse(v);
      } catch {
        v = v.slice(1, -1);
      }
    } else if (/^'.*'$/.test(v)) v = v.slice(1, -1).replace(/''/g, "'");
    head[kv[1]] = v;
  }
  return { name: head.name || '', description: head.description || '', body: m[2] };
}

function checkName(name) {
  if (typeof name !== 'string' || name.length < 1 || name.length > 64 || !NAME.test(name)) {
    throw new Error('A skill name is 1 to 64 lowercase letters, digits and single hyphens, like "release-notes".');
  }
  if (BUILT_IN_OFF.includes(name)) throw new Error('That name is taken.');
}
function checkDescription(d) {
  if (typeof d !== 'string' || !d.trim()) throw new Error('Say in one line what the skill is for and when to use it.');
  if (d.length > 1024) throw new Error('Keep the description under 1,024 characters.');
  if (/[\r\n]/.test(d)) throw new Error('Keep the description on one line.');
}

/** Every SKILL.md under dir (not following links), parsed. Broken ones are listed with the reason. */
function scan(dir, source) {
  const out = [];
  const walk = (d, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.isFile() && e.name === 'SKILL.md')) {
      const file = path.join(d, 'SKILL.md');
      let s = null;
      try {
        if (fs.statSync(file).size <= LIMITS.skillMd) s = parseSkill(fs.readFileSync(file, 'utf8'));
      } catch {}
      const ok = s && s.name && s.description;
      out.push({ name: ok ? s.name : path.basename(d), description: ok ? s.description : '', dir: d, source, broken: ok ? '' : 'SKILL.md has no name and description header' });
      return;
    }
    if (depth >= LIMITS.depth || out.length > 200) return;
    for (const e of entries) if (e.isDirectory() && !SKIP.has(e.name)) walk(path.join(d, e.name), depth + 1);
  };
  walk(dir, 0);
  return out;
}

/** The skill folders in a project, by where the other agents keep them. Only ones that exist. */
function folderSkillDirs(workspace) {
  if (!workspace) return [];
  return FOLDER_PLACES.map((p) => path.join(workspace, p)).filter((d) => {
    try {
      return fs.statSync(d).isDirectory();
    } catch {
      return false;
    }
  });
}

const inside = (child, parent) => {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
};
const sameDir = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/** The project's skill folders the person said to use (settings.skillFolders) that are in this project. */
function pathsInUse(workspace, used) {
  const dirs = folderSkillDirs(workspace);
  return dirs.filter((d) => (Array.isArray(used) ? used : []).some((u) => typeof u === 'string' && sameDir(u, d)));
}

/** Permission rules for the skill tool: every skill, minus the ones that are off. */
function skillPermissions(off = []) {
  const rules = { '*': 'allow' };
  for (const n of [...BUILT_IN_OFF, ...(Array.isArray(off) ? off : [])]) if (typeof n === 'string' && n) rules[n] = 'deny';
  return rules;
}
const isOff = (name, off = []) => BUILT_IN_OFF.includes(name) || (Array.isArray(off) && off.includes(name));

/** What the /skills panel shows. */
function list({ engineDataDir, workspace, used = [], off = [] }) {
  const mine = scan(ownDir(engineDataDir), 'mine');
  const dirs = folderSkillDirs(workspace);
  const inUse = pathsInUse(workspace, used);
  const folder = [];
  for (const d of dirs) for (const s of scan(d, 'folder')) folder.push({ ...s, where: path.relative(workspace, d).replace(/\\/g, '/'), inUse: inUse.some((u) => sameDir(u, d)) });
  const names = new Set();
  const skills = [...mine, ...folder].map((s) => {
    const dup = names.has(s.name);
    names.add(s.name);
    return { name: s.name, description: s.description, source: s.source, where: s.where || '', inUse: s.source === 'mine' || !!s.inUse, on: !isOff(s.name, off), broken: s.broken || (dup ? 'Another skill has the same name; the first one is used.' : '') };
  });
  return { skills, folder: dirs.length ? { dirs: dirs.map((d) => path.relative(workspace, d).replace(/\\/g, '/')), inUse: inUse.length > 0, count: folder.length } : null };
}

function existsName(engineDataDir, name, workspace, used) {
  const all = [...scan(ownDir(engineDataDir), 'mine'), ...pathsInUse(workspace, used).flatMap((d) => scan(d, 'folder'))];
  return all.some((s) => s.name === name);
}

/** A new skill written in the window. */
function create(engineDataDir, { name, description, instructions } = {}, { workspace, used } = {}) {
  checkName(name);
  checkDescription(description);
  const body = String(instructions || '').trim();
  if (!body) throw new Error('Write the instructions: what the agent should do when it uses this skill.');
  if (body.length > LIMITS.skillMd - 2000) throw new Error('The instructions are too long for one skill.');
  if (existsName(engineDataDir, name, workspace, used)) throw new Error(`There is already a skill called ${name}.`);
  const dir = path.join(ownDir(engineDataDir), name);
  fs.mkdirSync(dir, { recursive: true });
  const desc = JSON.stringify(description.trim());
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---\n\n${body}\n`);
  return { name };
}

/** Copy a skill folder (one with a SKILL.md at its top) into the app's skills folder, scripts and all. */
function importFolder(engineDataDir, src, { workspace, used } = {}) {
  const file = path.join(src, 'SKILL.md');
  if (!fs.existsSync(file)) throw new Error('That folder has no SKILL.md. Choose the folder of one skill (the one with SKILL.md in it).');
  if (fs.statSync(file).size > LIMITS.skillMd) throw new Error('That SKILL.md is too big.');
  const s = parseSkill(fs.readFileSync(file, 'utf8'));
  if (!s || !s.name || !s.description) throw new Error('That SKILL.md has no header with a name and a description.');
  checkName(s.name);
  checkDescription(s.description);
  if (existsName(engineDataDir, s.name, workspace, used)) throw new Error(`There is already a skill called ${s.name}.`);
  // Count first, so a huge folder copies nothing.
  let files = 0;
  let bytes = 0;
  const plan = [];
  const walk = (from, rel, depth) => {
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
      if (SKIP.has(e.name) || e.isSymbolicLink()) continue;
      const a = path.join(from, e.name);
      const r = path.join(rel, e.name);
      if (e.isDirectory()) {
        if (depth < LIMITS.depth) walk(a, r, depth + 1);
      } else if (e.isFile()) {
        files += 1;
        bytes += fs.statSync(a).size;
        if (files > LIMITS.files || bytes > LIMITS.bytes) throw new Error('That folder is too big for a skill (300 files or 20 MB at most).');
        plan.push(r);
      }
    }
  };
  walk(src, '', 0);
  const dest = path.join(ownDir(engineDataDir), s.name);
  if (inside(dest, src) || inside(src, dest)) throw new Error('Choose a skill folder outside exyle\'s own skills.');
  for (const r of plan) {
    fs.mkdirSync(path.dirname(path.join(dest, r)), { recursive: true });
    fs.copyFileSync(path.join(src, r), path.join(dest, r));
  }
  return { name: s.name, files: plan.length };
}

/** Remove one of the app's own skills (a folder's skills are the folder's: they can only be turned off). */
function remove(engineDataDir, name) {
  checkName(name);
  const root = ownDir(engineDataDir);
  const hit = scan(root, 'mine').find((s) => s.name === name);
  if (!hit || !inside(hit.dir, root) || sameDir(hit.dir, root)) throw new Error('Only skills you added to exyle can be removed here.');
  fs.rmSync(hit.dir, { recursive: true, force: true });
  return true;
}

module.exports = { parseSkill, scan, list, create, importFolder, remove, ownDir, folderSkillDirs, pathsInUse, skillPermissions, isOff, checkName, BUILT_IN_OFF, FOLDER_PLACES };
