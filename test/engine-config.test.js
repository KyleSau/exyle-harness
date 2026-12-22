'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const { engineConfig, computerPermissions, INSTRUCTIONS } = require('../src/main/engine-config');

const base = { gatewayURL: 'http://127.0.0.1:8787/v1', dataDir: path.join(os.tmpdir(), 'exyle-config-test'), workspace: os.tmpdir() };

test('read-only mode permits screen reading but no native actions', { skip: process.platform !== 'win32' }, () => {
  const config = engineConfig({ ...base, control: 'off' });
  assert.ok(config.mcp.web);
  assert.ok(config.mcp.computer);
  assert.equal(config.permission.computer_snapshot, 'allow');
  assert.equal(config.permission.computer_list_windows, 'allow');
  for (const action of ['click', 'type_text', 'press_key', 'scroll', 'launch']) assert.equal(config.permission[`computer_${action}`], 'deny');
});

test('ask mode gates each native action without weakening browser approvals', { skip: process.platform !== 'win32' }, () => {
  const config = engineConfig({ ...base, control: 'ask' });
  assert.equal(config.permission.computer_click, 'ask');
  assert.equal(config.permission.computer_type_text, 'ask');
  assert.equal(config.permission.web_browser_click, 'ask');
  assert.equal(config.permission.bash, 'ask');
});

test('unknown computer tools require approval and CAPTCHAs are handed to the person', () => {
  assert.equal(computerPermissions('allow').computer_unlisted, undefined);
  assert.equal(computerPermissions('allow')['computer_*'], 'ask');
  assert.match(INSTRUCTIONS, /CAPTCHA/);
  assert.match(INSTRUCTIONS, /Never claim to have solved/);
});

test('every model carries a size limit, so the engine shortens a long session by itself', () => {
  const { engineConfig, LIMIT } = require('../src/main/engine-config');
  const cfg = engineConfig({ gatewayURL: 'https://exyle.example/v1', browser: false, computer: false, catalog: [{ id: 'deepseek-v4.1-flash-abliterated', name: 'DeepSeek', price: { input: 1, output: 5 } }] });
  const models = cfg.provider.exyle.models;
  assert.ok(Object.keys(models).length >= 3);
  for (const [id, m] of Object.entries(models)) {
    assert.ok(m.limit && m.limit.context > m.limit.output && m.limit.output > 0, id);
    assert.deepEqual(m.limit, LIMIT, id);
  }
  assert.notEqual(cfg.compaction && cfg.compaction.auto, false, 'automatic shortening is not switched off');
});

// The engine's rule order for an agent: its own rules come after the app's, and the last rule that matches wins.
function rulesOf(obj) {
  const out = [];
  for (const [permission, v] of Object.entries(obj || {})) {
    if (typeof v === 'string') out.push({ permission, pattern: '*', action: v });
    else for (const [pattern, action] of Object.entries(v)) out.push({ permission, pattern, action });
  }
  return out;
}
const wild = (s, glob) => new RegExp(`^${glob.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(s);
const effective = (cfg, agent, permission, pattern = '*') => {
  const r = [...rulesOf(cfg.permission), ...rulesOf(cfg.agent[agent].permission)].findLast((x) => wild(permission, x.permission) && wild(pattern, x.pattern));
  return r ? r.action : 'default';
};

test('Swarm: three hidden agents; the planner only reads; workers and the checker follow the app\'s mode but never get helpers, questions, the browser, the mouse or superbot-tools', () => {
  const { SWARM_STEPS } = require('../src/main/engine-config');
  for (const control of ['ask', 'always', 'off']) {
    const cfg = engineConfig({ ...base, control, browser: false, computer: false });
    assert.deepEqual(Object.keys(cfg.agent), ['chat', 'debug', 'loop', 'swarm-plan', 'swarm-worker', 'swarm-check'], control);
    // Debug and Loop have nothing of their own: Code's tools and the app's mode, like the build agent.
    for (const a of ['debug', 'loop']) assert.equal(cfg.agent[a].permission, undefined, a);
    for (const name of ['swarm-plan', 'swarm-worker', 'swarm-check']) {
      assert.equal(cfg.agent[name].hidden, true, `${name} is not in the Mode menu`);
      assert.equal(cfg.agent[name].mode, 'primary', `${name} cannot be started by the task tool`);
      assert.equal(cfg.agent[name].maxSteps, undefined, 'steps, not the old maxSteps');
    }
    assert.deepEqual([cfg.agent['swarm-plan'].steps, cfg.agent['swarm-worker'].steps, cfg.agent['swarm-check'].steps], [SWARM_STEPS.plan, SWARM_STEPS.worker, SWARM_STEPS.check]);
    assert.deepEqual(SWARM_STEPS, { plan: 15, worker: 40, check: 30 });
    // The planner: reads, greps, lists; nothing else, in every mode.
    for (const [perm, pattern, want] of [['read', 'src/a.js', 'allow'], ['read', '.env', 'ask'], ['read', 'x.env.example', 'allow'], ['grep', '*', 'allow'], ['glob', '*', 'allow'], ['list', '*', 'allow'],
      ['edit', 'src/a.js', 'deny'], ['bash', 'npm test', 'deny'], ['task', '*', 'deny'], ['webfetch', '*', 'deny'], ['search_web', '*', 'deny'], ['question', '*', 'deny'], ['web_browser_click', '*', 'deny'], ['computer_click', '*', 'deny'], ['sbt_desktop_write', '*', 'deny']]) {
      assert.equal(effective(cfg, 'swarm-plan', perm, pattern), want, `${control}: planner ${perm} ${pattern}`);
    }
    for (const name of ['swarm-worker', 'swarm-check']) {
      for (const perm of ['task', 'question', 'external_directory', 'doom_loop', 'plan_enter', 'web_browser_click', 'web_browser_navigate', 'computer_click', 'computer_snapshot', 'sbt_desktop_write', 'sbt_web_search', 'media_create_image', 'media_make_video']) {
        assert.equal(effective(cfg, name, perm), 'deny', `${control}: ${name} ${perm}`);
      }
      // Edits and commands: as the app's mode says (the worker's session rule then sends every edit to the controller).
      const mode = { ask: 'ask', always: 'allow', off: 'deny' }[control];
      assert.equal(effective(cfg, name, 'edit', 'src/a.js'), mode, `${control}: ${name} edit`);
      assert.equal(effective(cfg, name, 'bash', 'npm test'), mode, `${control}: ${name} bash`);
      assert.notEqual(effective(cfg, name, 'read', 'src/a.js'), 'deny', `${control}: ${name} reads`);
    }
  }
  const { AGENTS } = require('../src/main/settings');
  assert.deepEqual(AGENTS, ['chat', 'build', 'debug', 'plan', 'loop'], 'the Mode menu: Chat, Code, Debug, Plan, Loop');
});
