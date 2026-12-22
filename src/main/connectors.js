'use strict';
/**
 * Settings > Connectors: the person's own MCP servers, added by the command that starts one on
 * this computer or by the URL of one on the web, each switched on or off. They are kept in settings.connectors and
 * given to the engine as its `mcp` entries (engine-config.js). A command runs through mcp-bridge.js, which turns the
 * pictures a tool returns into text for models that read none. A connector's tools follow the app's permission
 * mode: Read only turns them off, Ask first asks before each call, Don't ask runs them.
 *
 * PRESETS are one-click additions with the steps the person still has to take themselves.
 */
const path = require('node:path');

// None at present (the Blender preset was taken out on 17 Dec 2026); a preset is { name, command, source, steps }.
const PRESETS = {};

const MAX = 20;
const NAME = /^[\p{L}\p{N} ._-]{1,40}$/u;

/** "uvx blender-mcp --flag" -> ['uvx', 'blender-mcp', '--flag']; quotes keep spaces. */
function split(command) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(command || '')))) out.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
  return out;
}

/** A short id for the engine's entry and the tool names (x_<id>_<tool>): letters and digits from the name. */
function idFor(name, taken) {
  const base = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 16) || 'connector';
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}${n}`;
  return id;
}

/** A connector's own settings: env for a command, headers for a URL. Names and string values only, at most 30. */
function settingsOf(o) {
  const out = {};
  if (!o || typeof o !== 'object' || Array.isArray(o)) return out;
  for (const [k, v] of Object.entries(o)) {
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(k) || typeof v !== 'string' || v.length > 4000 || /[\r\n\u0000]/.test(v)) continue;
    out[k] = v;
    if (Object.keys(out).length >= 30) break;
  }
  return out;
}

/**
 * Checks what the window sent for a new connector and returns the one to keep:
 * { id, name, command: [..], env? } or { id, name, url, headers? }, switched on. `command` is typed text, or a list of
 * words when it comes from another app's config (connector-import.js), with that app's env or headers.
 */
function make({ name, command, url, env, headers } = {}, existing = []) {
  const n = String(name || '').trim();
  if (!NAME.test(n)) throw new Error('Give it a short name (letters, numbers, spaces).');
  if (existing.length >= MAX) throw new Error(`Up to ${MAX} connectors.`);
  if (existing.some((c) => c.name.toLowerCase() === n.toLowerCase())) throw new Error(`There is already a connector named ${n}.`);
  const taken = new Set(existing.map((c) => c.id));
  const u = String(url || '').trim();
  const c = String(command || '').trim();
  if (u && c) throw new Error('Give a command or a URL, not both.');
  if (u) {
    let parsed;
    try {
      parsed = new URL(u);
    } catch {
      throw new Error('That URL is not valid.');
    }
    if (u.length > 500 || !/^https?:$/.test(parsed.protocol)) throw new Error('A connector URL starts with https:// (or http:// on this computer).');
    if (parsed.protocol === 'http:' && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(parsed.hostname)) throw new Error('Use https:// for a connector on the web.');
    const h = settingsOf(headers);
    return { id: idFor(n, taken), name: n, url: parsed.toString(), ...(Object.keys(h).length ? { headers: h } : {}), on: true };
  }
  if (Array.isArray(command)) {
    const words = command.map(String);
    if (!words.length || !words[0] || words.length > 60 || words.some((w) => w.length > 300 || /[\r\n\u0000]/.test(w))) throw new Error('That command is too long or not valid.');
    // Windows runs .cmd programs (npx, uvx shims) through cmd.exe, where these symbols would start other commands.
    if (words.some((w) => /[|&;<>`]/.test(w) || /\$\{/.test(w))) throw new Error('Its command uses shell symbols or ${...} placeholders Exyle does not run. Add it by hand without them.');
    const e = settingsOf(env);
    return { id: idFor(n, taken), name: n, command: words, ...(Object.keys(e).length ? { env: e } : {}), on: true };
  }
  if (!c || c.length > 300 || /[\r\n\u0000]/.test(c)) throw new Error('Type the command that starts it, like: npx -y some-mcp-server');
  if (/[|&;<>`$]/.test(c)) throw new Error('Type a plain command (a program and its arguments), without pipes or other shell symbols.');
  const words = split(c);
  if (!words.length) throw new Error('Type the command that starts it, like: npx -y some-mcp-server');
  return { id: idFor(n, taken), name: n, command: words, on: true };
}

/** The stored list, with anything malformed left out (a hand-edited settings file). */
function clean(list) {
  const out = [];
  const ids = new Set();
  for (const c of Array.isArray(list) ? list : []) {
    if (!c || typeof c !== 'object' || !/^[a-z0-9]{1,20}$/.test(String(c.id)) || ids.has(c.id) || !NAME.test(String(c.name || ''))) continue;
    const command = Array.isArray(c.command) && c.command.length && c.command.every((w) => typeof w === 'string' && w.length <= 300) ? c.command : null;
    const url = typeof c.url === 'string' && /^https?:\/\//.test(c.url) ? c.url : null;
    if (!command === !url) continue;
    ids.add(c.id);
    const extra = command ? settingsOf(c.env) : settingsOf(c.headers);
    const more = Object.keys(extra).length ? { [command ? 'env' : 'headers']: extra } : {};
    out.push({ id: c.id, name: c.name, ...(command ? { command } : { url }), ...more, on: c.on !== false });
    if (out.length >= MAX) break;
  }
  return out;
}

/**
 * The engine's `mcp` entries for the connectors: x_<id>. A command starts through mcp-bridge.js (see the top);
 * `describeModel` is a model of this account that reads pictures ('' when there is none).
 */
function engineEntries(list, { nodePath = process.execPath, bridgePath, gatewayURL, describeModel = '', describe = true, pictureDir, workspace } = {}) {
  const bridge = bridgePath || path.join(__dirname, 'mcp-bridge.js').replace('app.asar', 'app.asar.unpacked');
  const mcp = {};
  for (const c of clean(list)) {
    const key = `x_${c.id}`;
    if (c.url) {
      mcp[key] = { type: 'remote', url: c.url, ...(c.headers ? { headers: c.headers } : {}), enabled: c.on };
      continue;
    }
    mcp[key] = {
      type: 'local',
      command: [nodePath, bridge, '--', ...c.command],
      ...(workspace ? { cwd: workspace } : {}),
      environment: {
        ...(c.env || {}), // the connector's own settings; Exyle's below always win
        ELECTRON_RUN_AS_NODE: '1',
        EXYLE_MEDIA_URL: String(gatewayURL || '').replace(/\/$/, ''),
        EXYLE_KEY: '{env:EXYLE_KEY}',
        EXYLE_DESCRIBE_MODEL: describe ? describeModel || '' : '',
        EXYLE_DESCRIBE: describe ? '1' : '0',
        ...(pictureDir ? { EXYLE_PICTURE_DIR: pictureDir } : {}),
      },
      enabled: c.on,
      timeout: 120000,
    };
  }
  return mcp;
}

/** The model that describes pictures: the first model this account lists that reads them, else ''. */
function describeModelOf(catalog) {
  const m = (Array.isArray(catalog) ? catalog : []).find((x) => x && x.images && typeof x.id === 'string');
  return m ? m.id : '';
}

module.exports = { PRESETS, MAX, split, make, clean, engineEntries, describeModelOf, settingsOf };
