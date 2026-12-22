'use strict';
/**
 * What a folder brings with it that the agent engine would load and run.
 *
 * The engine reads settings and code from the folder it works in and from every folder above it: opencode.json and
 * opencode.jsonc (which can name plugins to load) and .opencode folders (plugin files, tools, commands, skills). It
 * also reads .opencode in the person's home folder, whichever folder it works in. A plugin is a program. It runs when
 * the engine starts its first task in the folder (seen in 1.19.6: not when the folder is merely opened), without
 * anything being asked, and it can answer the approval questions itself.
 *
 * The engine's own switch (OPENCODE_DISABLE_PROJECT_CONFIG, set in engine.js) keeps permissions, tool servers and
 * instructions from being taken from such files. It does not stop plugins: a second loader inside the engine reads
 * the same places and ignores the switch (seen in engine 1.19.6: a plugin file planted in a folder ran with the switch
 * on). So the app looks first, and starts the engine in such a folder only after the person has said they trust
 * what is there. Trust is kept per file or folder found, so a home .opencode is asked about once, and a new one in
 * another project is asked about again.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const NAMES = ['.opencode', 'opencode.json', 'opencode.jsonc'];

/** Where a path really leads, if it is a link or passes through one. A path that is not there stays as written. */
function realPath(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

/** One spelling of a path, for telling whether two are the same: names are compared as the system compares them. */
const spelled = (p) => (process.platform === 'win32' || process.platform === 'darwin' ? path.resolve(p).toLowerCase() : path.resolve(p));

/**
 * Every such file or folder the engine would read for this working folder, nearest first. Where the chosen folder is
 * a link, the folders above the place it really is are looked at as well: the engine may walk up from either. A file
 * reached both ways is named once, as the chosen folder spells it.
 */
function folderSettings(workspace, { home = os.homedir(), exists = fs.existsSync, real = realPath } = {}) {
  const found = [];
  const seen = new Set();
  const look = (p) => {
    if (!exists(p)) return;
    const which = spelled(real(p));
    if (seen.has(which)) return;
    seen.add(which);
    found.push(p);
  };
  const chosen = path.resolve(String(workspace));
  for (const start of [chosen, path.resolve(real(chosen))]) {
    for (let dir = start; ; ) {
      for (const name of NAMES) look(path.join(dir, name));
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  const own = path.resolve(String(home));
  for (const h of [own, path.resolve(real(own))]) look(path.join(h, '.opencode'));
  return found;
}

/** The ones the person has not said yes to. */
function untrusted(found, trusted = []) {
  const ok = new Set((Array.isArray(trusted) ? trusted : []).map(spelled));
  return found.filter((p) => !ok.has(spelled(p)));
}

/**
 * The working folder's own notes for an agent (AGENTS.md, or CLAUDE.md where there is no AGENTS.md), which the engine
 * reads by default and no longer finds once its switch is set. The app hands that one file over itself: it is text the
 * agent reads, not a program, and it is the chosen folder's own, never a parent folder's.
 */
function folderNotes(workspace, { exists = fs.existsSync } = {}) {
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const p = path.join(path.resolve(String(workspace)), name);
    if (exists(p)) return p;
  }
  return null;
}

module.exports = { folderSettings, untrusted, folderNotes, NAMES };
