'use strict';
/**
 * Settings > Connectors > "Find in my other apps": the MCP servers the
 * person already set up in Claude Code, Claude Desktop, Codex, Cursor, VS Code and Windsurf, read from those apps' own
 * config files on this computer. Nothing is added until the person clicks Add beside one. Only the server entries are
 * read from those files; their settings (env, headers) stay in the main process and the window sees their names only.
 */
const fs = require('node:fs');
const path = require('node:path');

/** Where each app keeps its servers: [label, file, key holding the servers, format]. */
function sources({ home, appData, platform = process.platform }) {
  const out = [
    ['Claude Code', path.join(home, '.claude.json'), 'mcpServers', 'json'],
    ['Codex', path.join(home, '.codex', 'config.toml'), 'mcp_servers', 'toml'],
    ['Cursor', path.join(home, '.cursor', 'mcp.json'), 'mcpServers', 'json'],
    ['Windsurf', path.join(home, '.codeium', 'windsurf', 'mcp_config.json'), 'mcpServers', 'json'],
  ];
  if (platform === 'win32' && appData) {
    out.push(['Claude Desktop', path.join(appData, 'Claude', 'claude_desktop_config.json'), 'mcpServers', 'json']);
    out.push(['VS Code', path.join(appData, 'Code', 'User', 'mcp.json'), 'servers', 'json']);
  } else if (platform === 'darwin') {
    out.push(['Claude Desktop', path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'), 'mcpServers', 'json']);
    out.push(['VS Code', path.join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json'), 'servers', 'json']);
  } else {
    out.push(['VS Code', path.join(home, '.config', 'Code', 'User', 'mcp.json'), 'servers', 'json']);
  }
  return out;
}

/** JSON with comments and trailing commas (VS Code and Cursor allow both). */
function parseJsonLoose(text) {
  try {
    return JSON.parse(text);
  } catch {}
  let out = '';
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      out += ch;
      if (ch === '\\') out += text[++i] || '';
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
      out += ch;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (ch === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2);
      if (i < 0) break;
      i++;
    } else out += ch;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

/**
 * The small part of TOML that Codex's [mcp_servers.*] tables use: strings, arrays of strings, booleans, numbers and
 * inline tables of strings, in [mcp_servers.<name>] and [mcp_servers.<name>.env] (or .http_headers) sections.
 */
function parseCodexToml(text) {
  const servers = {};
  let cur = null;
  let sub = '';
  const value = (raw) => {
    const v = raw.trim();
    if (/^"(?:[^"\\]|\\.)*"$/.test(v)) return JSON.parse(v);
    if (/^'[^']*'$/.test(v)) return v.slice(1, -1);
    if (v === 'true' || v === 'false') return v === 'true';
    if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
    if (v.startsWith('[')) return [...v.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => (m[1] !== undefined ? JSON.parse(`"${m[1]}"`) : m[2]));
    if (v.startsWith('{')) {
      const o = {};
      for (const m of v.slice(1, -1).matchAll(/([A-Za-z0-9_.-]+|"[^"]+")\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/g)) o[m[1].replace(/^"|"$/g, '')] = value(m[2]);
      return o;
    }
    return undefined;
  };
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].replace(/^\s+/, '');
    if (!line || line.startsWith('#')) continue;
    const head = line.match(/^\[\s*mcp_servers\.("([^"]+)"|[A-Za-z0-9_-]+)(?:\.([A-Za-z_]+))?\s*\]/);
    if (head) {
      const name = head[2] || head[1];
      cur = servers[name] = servers[name] || {};
      sub = head[3] || '';
      if (sub) cur[sub] = cur[sub] || {};
      continue;
    }
    if (line.startsWith('[')) {
      cur = null;
      continue;
    }
    if (!cur) continue;
    const kv = line.match(/^([A-Za-z0-9_.-]+|"[^"]+")\s*=\s*(.*)$/);
    if (!kv) continue;
    let raw = kv[2].replace(/\s+#[^"']*$/, '');
    // An array written over several lines.
    if (raw.trim().startsWith('[') && !raw.includes(']')) {
      while (++i < lines.length) {
        raw += ' ' + lines[i].trim();
        if (lines[i].includes(']')) break;
      }
    }
    const v = value(raw);
    if (v === undefined) continue;
    const key = kv[1].replace(/^"|"$/g, '');
    if (sub) cur[sub][key] = v;
    else cur[key] = v;
  }
  return { mcp_servers: servers };
}

const strings = (o) => {
  const out = {};
  if (!o || typeof o !== 'object' || Array.isArray(o)) return out;
  for (const [k, v] of Object.entries(o)) if (/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(k) && ['string', 'number', 'boolean'].includes(typeof v)) out[k] = String(v);
  return out;
};

/** A name Exyle's connectors accept (connectors.js NAME), made from the app's key for the server. */
const niceName = (key) => String(key).replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) || 'Connector';

/** One app's server entry -> { name, command?: [..], url?, env, headers } or null when it is neither. */
function entry(key, s) {
  if (!s || typeof s !== 'object') return null;
  const name = niceName(key);
  const env = strings(s.env);
  const headers = strings(s.headers || s.http_headers);
  if (typeof s.url === 'string' && s.url) return { name, url: s.url, env: {}, headers };
  if (typeof s.serverUrl === 'string' && s.serverUrl) return { name, url: s.serverUrl, env: {}, headers }; // Windsurf
  if (typeof s.command === 'string' && s.command) {
    const args = Array.isArray(s.args) ? s.args.filter((a) => typeof a === 'string') : [];
    return { name, command: [s.command, ...args], env, headers: {} };
  }
  return null;
}

/**
 * Everything found: [{ key, app, name, command?, url?, env, headers, off? }], `key` unique ("Codex/blender").
 * `read(file)` returns the file's text or throws (tests give their own).
 */
function findElsewhere({ home, appData, platform, read = (f) => fs.readFileSync(f, 'utf8') } = {}) {
  const found = [];
  for (const [app, file, field, format] of sources({ home, appData, platform })) {
    let text;
    try {
      text = read(file);
    } catch {
      continue;
    }
    let data;
    try {
      data = format === 'toml' ? parseCodexToml(text) : parseJsonLoose(text);
    } catch {
      continue;
    }
    const servers = data && data[field];
    if (!servers || typeof servers !== 'object') continue;
    for (const [k, s] of Object.entries(servers)) {
      const e = entry(k, s);
      if (!e) continue;
      found.push({ key: `${app}/${k}`, app, ...e, off: Boolean(s && (s.disabled === true || s.enabled === false)) });
      if (found.length >= 100) return found;
    }
  }
  return found;
}

module.exports = { findElsewhere, parseCodexToml, parseJsonLoose, sources, niceName };
