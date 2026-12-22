'use strict';
/**
 * Chats and projects, as in the Claude desktop app.
 *
 *   A chat has no folder. Its engine session runs in the app's own data folder (<userData>/chats), never in the
 *   person's files, so starting one never asks for a folder. Chat mode only: talk, search, pictures, video, voice.
 *   A project is a folder the person opened (Open folder). Code and Plan work there, behind the folder-trust gate
 *   (folder-check.js). The last few opened are kept (settings.projects) so the sidebar can offer them again.
 *
 * One engine serves both: it is started in the open project (or in the chats folder when none is open), and calls
 * for a chat name the chats folder as their directory (engine.request's query), which the engine keeps apart.
 */
const fs = require('node:fs');
const path = require('node:path');

const MAX_PROJECTS = 8;

const chatsDir = (userData) => path.join(userData, 'chats');

/**
 * The same folder, the way the system compares them (no case on Windows and macOS, either slash), after links are
 * followed: on macOS /var and /tmp are links to /private/..., and the engine reports the real path.
 */
function sameDir(a, b, platform = process.platform) {
  if (!a || !b) return false;
  const real = (p) => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return p; // a folder that is gone (or a made-up one in a test): as written
    }
  };
  const norm = (p) => {
    const r = real(path.resolve(String(p))).replace(/[\\/]+$/, '').replace(/\\/g, '/');
    return platform === 'linux' ? r : r.toLowerCase();
  };
  return norm(a) === norm(b);
}

/** The open project: the saved folder, if it still exists. '' means none (only chats). */
function projectOf(settings, exists = fs.existsSync) {
  const w = String(settings.get('workspace') || '');
  return w && exists(w) ? w : '';
}

/** Where the engine is started: the open project, else the chats folder. */
function engineWorkspace(settings, userData, exists = fs.existsSync) {
  return projectOf(settings, exists) || chatsDir(userData);
}

/** The recent projects with `dir` first, without repeats, at most MAX_PROJECTS. */
function remember(list, dir) {
  const out = [String(dir)];
  for (const p of Array.isArray(list) ? list : []) if (typeof p === 'string' && p && !out.some((q) => sameDir(q, p))) out.push(p);
  return out.slice(0, MAX_PROJECTS);
}

/**
 * The engine lists every session of a "project" it knows, and folders that are not in git all count as one: keep
 * only the sessions that were started in `dir`.
 */
function sessionsIn(list, dir) {
  return (Array.isArray(list) ? list : []).filter((s) => s && sameDir(s.directory, dir));
}

/** 'chat' or 'project', from what the window sent: anything else is a project call, as before chats existed. */
const whereOf = (w) => (w === 'chat' ? 'chat' : 'project');

/**
 * Before chats existed, an app with no folder chosen worked in Documents\exyle. Once, on the first start of this
 * version, that folder (if it is there) is put on the list of projects, so the tasks done in it are one click away.
 */
function adoptOldDefault(settings, documentsDir, exists = fs.existsSync) {
  if (settings.get('places') === 1) return false;
  const old = path.join(documentsDir, 'exyle');
  const adopt = !settings.get('workspace') && exists(old);
  const list = Array.isArray(settings.get('projects')) ? settings.get('projects') : [];
  // Last on the list: it is offered, never put ahead of a folder the person opened themselves.
  if (adopt && !list.some((p) => sameDir(p, old))) settings.set({ places: 1, projects: [...list, old].slice(-MAX_PROJECTS) });
  else settings.set({ places: 1 });
  return adopt;
}

module.exports = { chatsDir, sameDir, projectOf, engineWorkspace, remember, sessionsIn, whereOf, adoptOldDefault, MAX_PROJECTS };
