'use strict';
/**
 * Linked accounts in the app: the profiles (profiles.js), the tasks that run on them (tasks.js) and the window's calls
 * for Settings > Linked accounts. Their traffic goes from this computer straight to Anthropic, OpenAI or the ACP
 * agent's own provider through the person's own CLI: exyle's server never sees it and never bills it.
 */
const fs = require('node:fs');
const path = require('node:path');
const cli = require('./cli');
const { Profiles, label, kind } = require('./profiles');
const acpAgents = require('./acp-agents');
const { LinkedTasks } = require('./tasks');

/**
 * @param {{ app: any, ipcMain: any, shell: any, settings: any, send: Function, link?: any, chatsDir: () => string,
 *   checkpoints?: any, test?: boolean }} o
 */
function createLinked({ app, ipcMain, shell, settings, send, link, chatsDir, checkpoints, test = false }) {
  const data = app.getPath('userData');
  const profiles = new Profiles({ dir: data });
  const tasks = new LinkedTasks({ dir: data, profiles, chatsDir, control: () => settings.get('control'), checkpoints, version: app.getVersion() });
  tasks.on('event', (ev, where) => {
    send('engine:event', { ...ev, where });
    if (link) link.event(ev);
  });

  const status = new Map(); // profile id -> what its CLI said (cli.check)
  const env = (p) => profiles.env(p, cli.cleanEnv());
  /** Where a profile's tool is: { bin, args } (ACP agents) or the vendor's CLI. */
  const binOf = (p) => (p.vendor === 'acp' ? acpAgents.command(p, process.env, cli.findBin) : { bin: cli.locate(p.vendor), args: [] });
  async function check(p) {
    const r = p.vendor === 'acp' ? await cli.checkAcp(kind(p).preset, binOf(p).bin, env(p)) : await cli.check(p.vendor, env(p));
    status.set(p.id, { ...r, checked: Date.now() });
    return r;
  }
  const view = () =>
    profiles.all().map((p) => {
      const k = kind(p);
      const acp = p.vendor === 'acp' ? { agentKey: p.agent, ownFolder: Boolean(profiles.home(p)), canSignIn: Boolean(k.preset && k.preset.login), install: k.preset && k.preset.install } : {};
      return { ...p, label: label(p), cli: k.cli, ...acp, status: status.get(p.id) || null };
    });
  const changed = () => send('linked:changed', view());
  const get = (id) => {
    const p = profiles.get(String(id));
    if (!p) throw new Error('That account is not linked.');
    return p;
  };

  ipcMain.handle('linked:list', () => view());
  ipcMain.handle('linked:check', async (_e, id) => {
    await Promise.all((id ? [get(id)] : profiles.all()).map(check));
    return view();
  });
  ipcMain.handle('linked:add', (_e, o = {}) => {
    const p = profiles.add({ vendor: o.vendor, name: o.name, useDefault: !!o.useDefault, agent: o.agent, command: o.command });
    check(p).then(changed, changed);
    return view();
  });
  ipcMain.handle('linked:rename', (_e, id, name) => {
    profiles.rename(get(id).id, name);
    return view();
  });
  ipcMain.handle('linked:remove', (_e, id) => {
    const p = get(id);
    if (settings.get('model') === `linked:${p.id}`) settings.set({ model: 'exyle' });
    profiles.remove(p.id);
    status.delete(p.id);
    return view();
  });
  // Sign-in is the vendor's own login, in a terminal window the person sees and drives (cli.openLogin).
  ipcMain.handle('linked:signin', (_e, id) => {
    const p = get(id);
    const k = kind(p);
    const bin = binOf(p).bin;
    const install = p.vendor === 'acp' ? k.preset.install : cli.BIN[p.vendor].install;
    if (!bin) {
      if (!test) shell.openExternal(install);
      return { install };
    }
    // "Other ACP agent": exyle does not know its login; the person signs in the way its docs say.
    if (p.vendor === 'acp' && !k.preset.login) throw new Error(`Sign in to ${k.cli} the way its own docs say, in a terminal. Exyle does not know its login command.`);
    const acp = p.vendor === 'acp' ? { vendor: `acp-${p.agent}`, args: k.preset.login, who: k.cli, hint: k.preset.loginHint } : { vendor: p.vendor };
    const r = cli.openLogin({ ...acp, bin, homeVar: k.homeVar, home: profiles.home(p), dir: path.join(data, 'linked', 'sign-in'), opener: test ? null : (f) => shell.openPath(f) });
    return { opened: !test, script: test ? r.script : undefined };
  });
  // Detect: Detect only looks for files; a copy is used
  // once the person clicks Connect beside it. The pick is kept in linked/bins.json, written here only, and only with a
  // path Detect itself found, so the window can't make exyle start any other program.
  const binsFile = path.join(data, 'linked', 'bins.json');
  const readBins = () => {
    try {
      const v = JSON.parse(fs.readFileSync(binsFile, 'utf8'));
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch {
      return {};
    }
  };
  cli.setChosen(readBins());
  /** Each row of Settings: the tool name it runs, its profile shape and the env var a test sets. */
  const tools = () => [
    { key: 'claude-code', vendor: 'claude-code', name: cli.BIN['claude-code'].name, envVar: cli.BIN['claude-code'].env },
    { key: 'codex', vendor: 'codex', name: cli.BIN.codex.name, envVar: cli.BIN.codex.env },
    ...Object.entries(acpAgents.PRESETS)
      .filter(([k, p]) => k !== 'other' && p.bin)
      .map(([k, p]) => ({ key: `acp:${k}`, vendor: 'acp', agent: k, name: p.bin, envVar: p.envBin })),
  ];
  const sameFile = (a, b) => (process.platform === 'win32' ? String(a).toLowerCase() === String(b).toLowerCase() : a === b);
  ipcMain.handle('linked:detect', () =>
    tools().map((t) => ({ key: t.key, found: cli.detect(t.name), current: cli.findBin(t.name, t.envVar) })),
  );
  ipcMain.handle('linked:use', async (_e, key, file) => {
    const t = tools().find((x) => x.key === String(key));
    if (!t) throw new Error('Unknown agent.');
    const hit = cli.detect(t.name).find((f) => sameFile(f.path, file));
    if (!hit) throw new Error('That copy is no longer there. Click Detect again.');
    const bins = { ...readBins(), [t.name]: hit.path };
    fs.mkdirSync(path.dirname(binsFile), { recursive: true });
    fs.writeFileSync(binsFile, JSON.stringify(bins, null, 2));
    cli.setChosen(bins);
    const rowOf = (p) => (p.vendor === 'acp' ? `acp:${p.agent}` : p.vendor);
    let mine = profiles.all().filter((p) => rowOf(p) === t.key);
    if (!mine.length) mine = [profiles.add({ vendor: t.vendor, agent: t.agent, useDefault: true })];
    await Promise.all(mine.map(check));
    return view();
  });
  ipcMain.handle('linked:install', (_e, vendor) => {
    const m = /^acp:(\w+)$/.exec(String(vendor));
    const url = m ? acpAgents.PRESETS[m[1]] && acpAgents.PRESETS[m[1]].install : cli.BIN[vendor] && cli.BIN[vendor].install;
    if (!url) throw new Error('Unknown tool.');
    if (!test) shell.openExternal(url);
    return url;
  });

  return {
    profiles,
    tasks,
    view,
    owns: (method, p, body) => tasks.owns(method, p, body, settings.get('model')),
    call: (method, p, body, ws) => tasks.call(method, p, body, ws, settings.get('model')),
    merge: (method, p, result, ws) => tasks.merge(method, p, result, ws),
    close: () => tasks.closeAll(),
  };
}

module.exports = { createLinked };
