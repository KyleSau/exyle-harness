'use strict';
/**
 * Swarm mode in the app: the window's calls (preload: window.exyle.swarm), and the wiring of the controller
 * (swarm.js) to this computer's engine, its model-call gate (model-proxy.js), the checkpoints and the account.
 *
 *   swarm:start {sessionId, text, where, agent?, model?, approval?, limits?} -> snapshot
 *   swarm:approve (swarmId) / swarm:cancel (swarmId) / swarm:stop (swarmId) -> snapshot
 *   swarm:stopAgent (swarmId, agentId) -> snapshot
 *   swarm:tell (swarmId, agentId | '', text) -> snapshot : a message to one agent, or to the whole swarm
 *   swarm:retry (swarmId, agentId) -> snapshot : a part that failed, was stopped or was skipped, once more
 *   swarm:answer (swarmId, permissionId, 'once'|'reject') -> snapshot
 *   swarm:allowCommands (swarmId, on) -> snapshot
 *   swarm:get (swarmId) -> snapshot | null ; swarm:list (sessionId?) -> [snapshot]
 *   'swarm:update' (main -> window) { swarmId, snapshot }, at most 10 a second per swarm
 *
 * A swarm stops when the app quits, the engine restarts (a folder switch, a setting that needs it, a crash) or the
 * person signs out; its snapshot keeps the reason. One that stopped with work left can go on where it was:
 *   swarm:resume (swarmId) -> snapshot
 *   swarm:detail (swarmId, agentId, {at, text, msg?, part?}) -> what that step did | null
 */
const path = require('node:path');
const places = require('./places');
const { SwarmController, approvalOf } = require('./swarm');
const { findBrowser } = require('./engine-config');

/** The account's kind for Swarm, from GET /v1/me: 'unlimited', 'paid' (a plan that is on), 'free' or 'unknown'. */
function tierOf(me) {
  if (!me || typeof me !== 'object') return 'unknown';
  if (me.unlimited === true) return 'unlimited';
  const plan = String(me.plan || 'free');
  if (plan !== 'free' && !['canceled', 'incomplete_expired'].includes(String(me.plan_status || ''))) return 'paid';
  return 'free';
}

/**
 * The limits the model gate keeps for the account. The gateway also gives a free plan that bought allowance the
 * paid limits (it keys them on having paid, which /v1/me does not show), so bought allowance left counts as paid
 * here: the gate never holds anyone below what the gateway allows them.
 */
function gateTierOf(me) {
  const t = tierOf(me);
  return t === 'free' && Number(me.extra_credits) > 0 ? 'paid' : t;
}

const within = (p, ms) => {
  let timer = null;
  return Promise.race([p, new Promise((_, no) => { timer = setTimeout(() => no(new Error('timeout')), ms); })]).finally(() => clearTimeout(timer));
};

/**
 * @param {{ app: any, ipcMain: any, engine: any, settings: any, send: Function, checkpoints?: any,
 *   gateway: (method: string, path: string) => Promise<any>, dirFor: (where: string) => string,
 *   project: () => string, chatsDir: () => string, onOther?: () => boolean }} o
 */
function registerSwarm({ app, ipcMain, engine, settings, send, checkpoints, gateway, dirFor, project, chatsDir, onOther = () => false }) {
  let account = { tier: 'unknown', gate: 'unknown', at: 0, key: '' };
  /**
   * What GET /v1/me says, at most this old, for the account signed in now (another sign-in asks again: what one
   * account may do says nothing about the next); until it has answered once, the model gate keeps the paid limits.
   */
  async function tier(maxAge = 60000) {
    const key = String(settings.apiKey() || '');
    if (account.key !== key) account = { tier: 'unknown', gate: 'unknown', at: 0, key };
    if (!account.at || Date.now() - account.at > maxAge) {
      try {
        const me = await within(gateway('GET', '/me'), 8000);
        if (String(settings.apiKey() || '') === key) account = { tier: tierOf(me), gate: gateTierOf(me), at: Date.now(), key };
      } catch {}
    }
    if (engine.gate) engine.gate.setTier(account.gate);
    return account.tier;
  }

  const controller = new SwarmController({
    engine: { request: (method, p, body, query) => engine.request(method, p, body, query) },
    events: engine,
    gate: {
      markSwarm: (sid) => engine.gate && engine.gate.markSwarm(sid),
      stop: (sid) => engine.gate && engine.gate.stop(sid),
      resume: (sid) => engine.gate && typeof engine.gate.resume === 'function' && engine.gate.resume(sid),
    },
    // One checkpoint for the swarm (projects only: a chat's swarm keeps its files in a new folder of its own).
    checkpoint: async (dir, sid) => {
      if (!checkpoints || path.resolve(dir).toLowerCase() === path.resolve(chatsDir()).toLowerCase()) return false;
      await checkpoints.dropRedo(dir, sid).catch(() => {});
      return Boolean(await checkpoints.before(dir, sid).catch(() => null));
    },
    tier: () => tier(),
    // What a part can be given here, as engine-config.js sets the engine up: the browser when Edge or Chrome is there,
    // the apps on Windows, pictures and video everywhere.
    can: () => ({ browser: Boolean(findBrowser()), apps: process.platform === 'win32', pictures: true }),
    dataDir: path.join(app.getPath('userData'), 'swarms'),
  });
  controller.on('update', (snapshot) => send('swarm:update', { swarmId: snapshot.id, snapshot }));

  // The engine going away ends every swarm on it: a restart (folder, settings, skills, trust), a crash, a sign-out.
  let up = engine.status === 'ready';
  engine.on('status', ({ status } = {}) => {
    if (status === 'ready') {
      up = true;
      tier(5 * 60000).catch(() => {});
      return;
    }
    if (!up) return;
    up = false;
    controller.closeAll(status === 'crashed' ? 'engine stopped' : settings.apiKey() ? 'engine restarted' : 'signed out', { engine: false });
  });
  // Quitting (closing the window quits too): ahead of main's own handler, which stops the engine.
  const onQuit = () => controller.closeAll('app closed', { engine: false });
  if (typeof app.prependListener === 'function') app.prependListener('before-quit', onQuit);
  else app.on('before-quit', onQuit);

  const here = () => {
    if (onOther()) throw new Error('Swarm runs on this computer only. Switch to This computer first.');
  };

  ipcMain.handle('swarm:start', async (_e, o = {}) => {
    here();
    const where = places.whereOf(o.where);
    if (where === 'project' && !project()) throw new Error('Open a folder first.');
    if (engine.status !== 'ready') throw new Error('The agent engine is not running yet.');
    const control = settings.get('control');
    return controller.start({
      sessionId: o.sessionId,
      text: o.text,
      where,
      dir: dirFor(where),
      agent: o.agent || settings.get('agent'),
      model: o.model || settings.get('model'),
      // The app's approval mode; Read only in the app keeps every swarm read only.
      approval: control === 'off' ? 'read' : o.approval ? approvalOf(o.approval) : approvalOf(control),
      limits: o.limits || {},
    });
  });
  ipcMain.handle('swarm:approve', (_e, id) => controller.approve(id));
  ipcMain.handle('swarm:cancel', (_e, id) => controller.cancel(id));
  ipcMain.handle('swarm:stop', (_e, id) => controller.stop(id));
  // Continue a swarm that stopped (Stop, quit, an engine restart, a failure) where it was.
  ipcMain.handle('swarm:resume', async (_e, id) => {
    here();
    if (engine.status !== 'ready') throw new Error('The agent engine is not running yet.');
    const snap = controller.get(id);
    const where = places.whereOf(snap && snap.where);
    return controller.resume(id, { dir: where === 'project' && !project() ? '' : dirFor(where) });
  });
  ipcMain.handle('swarm:stopAgent', (_e, id, agentId) => controller.stopAgent(id, agentId));
  ipcMain.handle('swarm:tell', (_e, id, agentId, text) => controller.tell(id, agentId, text));
  ipcMain.handle('swarm:retry', (_e, id, agentId) => controller.retry(id, agentId));
  // A row the person opened in the viewer: the whole command and what came back. Reads only.
  ipcMain.handle('swarm:detail', async (_e, id, agentId, item) => {
    if (engine.status !== 'ready') throw new Error('The agent engine is not running yet.');
    const snap = controller.get(id);
    const where = places.whereOf(snap && snap.where);
    return controller.detail(id, agentId, item, { dir: where === 'project' && !project() ? '' : dirFor(where) });
  });
  // Never 'always' to the engine: an "Always allow" from the window is a yes this once (allowCommands covers the rest).
  ipcMain.handle('swarm:answer', (_e, id, permissionId, reply) => controller.answer(id, permissionId, reply === 'once' || reply === 'always' ? 'once' : 'reject'));
  ipcMain.handle('swarm:allowCommands', (_e, id, on) => controller.allowCommands(id, on === true));
  ipcMain.handle('swarm:get', (_e, id) => controller.get(id));
  ipcMain.handle('swarm:list', (_e, sessionId) => controller.list(typeof sessionId === 'string' ? sessionId : ''));

  return {
    controller,
    /** Engine events the window and phones should not get: swarm agents' approvals (the controller answers them) and live text. */
    hides: (ev) => controller.hides(ev),
    /**
     * The open approvals the window and phones may list (GET /permission): not a swarm agent's, as they never get
     * those events either. Listed, the window would answer them itself (it says yes to every open one when "Don't
     * ask" is picked while a task works), past the swarm's own approval and its split of the files.
     */
    shown: (list) => (Array.isArray(list) ? list.filter((r) => !controller.hides({ type: 'permission.asked', properties: r || {} })) : list),
  };
}

module.exports = { registerSwarm, tierOf, gateTierOf };
