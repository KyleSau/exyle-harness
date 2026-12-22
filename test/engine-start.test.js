'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { Engine, engineBinary, engineMemory, running, withoutPackageFetch, NO_FETCH } = require('../src/main/engine');

test('Windows tunes the bundled engine without changing explicit runtime settings', () => {
  assert.deepEqual(engineMemory({}, 'win32'), { BUN_JSC_forceRAMSize: '536870912' });
  assert.deepEqual(engineMemory({ bun_jsc_forceramsize: '0' }, 'win32'), {});
  assert.deepEqual(engineMemory({}, 'linux'), {});
  assert.deepEqual(engineMemory({}, 'darwin'), {});
});

const lines = (text, n) => String(text).split('\n').slice(-n).map((l) => l.slice(0, 400)).join('\n');

/** A command's output, or why it gave none. */
function run(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    return `(${cmd}: ${String(e.message).split('\n')[0]})`;
  }
}

/**
 * What a start that does not finish looks like from outside: where the start is, which programs the engine is running,
 * which connections it holds, and the end of its own log. A failed start on another system is only seen in a build log,
 * so everything that explains it has to be printed here.
 */
function picture(engine, dataDir) {
  const out = [`status ${engine.status}, engine process ${engine.pid}, port ${engine.port}, program ${engineBinary()}`];
  if (engine.lastError) out.push(`error: ${engine.lastError}`);
  if (process.platform !== 'win32') {
    const all = run('ps', ['-eo', 'pid,ppid,etime,stat,args']).split('\n');
    out.push('processes:', ...all.filter((l) => /\bPID\b|opencode|playwright|\bbun\b|\brg\b|\bnpm\b|\bgit\b/.test(l)).map((l) => l.slice(0, 240)));
    out.push('connections:', lines(run('ss', ['-tanp']).split('\n').filter((l) => /State|opencode/.test(l)).join('\n'), 30));
  }
  out.push("the engine's output:", lines(engine.log.join(''), 120));
  const logDir = path.join(dataDir, 'data', 'opencode', 'log');
  for (const name of fs.existsSync(logDir) ? fs.readdirSync(logDir) : []) out.push(`${name}:`, lines(fs.readFileSync(path.join(logDir, name), 'utf8'), 80));
  return out.join('\n');
}

test('the engine is kept from fetching by itself: three switches, and a settings folder that already counts as installed', () => {
  assert.deepEqual(NO_FETCH, { OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_LSP_DOWNLOAD: '1' });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-engine-seed-'));
  const dir = path.join(home, 'opencode');
  withoutPackageFetch(home);
  // The engine's own rule for "nothing to install" (its Npm.install): a node_modules folder, and every package named
  // in package.json, or asked for by the engine, named in the lock file's own list too.
  const settled = () => {
    if (!fs.existsSync(path.join(dir, 'node_modules'))) return false;
    const wanted = new Set([...Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).dependencies || {}), '@opencode-ai/plugin']);
    const locked = (JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8')).packages || {})[''] || {};
    return [...wanted].every((name) => name in (locked.dependencies || {}));
  };
  assert.equal(settled(), true);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'node_modules')), [], 'and no package is there: none was fetched, none is shipped');
  // A folder that is already settled is left as it is, whoever settled it.
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"packages":{"":{"dependencies":{"@opencode-ai/plugin":"1.19.6","something-else":"1.0.0"}}}}');
  fs.writeFileSync(path.join(dir, 'node_modules', 'kept.txt'), 'x');
  withoutPackageFetch(home);
  assert.match(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'), /something-else/);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'node_modules')), ['kept.txt']);
  fs.rmSync(home, { recursive: true, force: true });
});

test('the real engine boots with browser, native computer tools and the isolated model route', { timeout: 240000 }, async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(req.url === '/v1/models' ? '{"data":[]}' : '{"choices":[{"message":{"role":"assistant","content":"ok"}}]}');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-engine-start-'));
  const workspace = path.join(root, 'workspace');
  const dataDir = path.join(root, 'data');
  const engine = new Engine({ dataDir });
  const options = { workspace, gatewayURL: `http://127.0.0.1:${upstream.address().port}/v1`, apiKey: 'test-only-key', control: 'ask' };
  // A start takes a few seconds. One that is still going after 20 is worth a look while the engine is still running.
  const slow = setTimeout(() => console.log(`the engine is still starting after 20 seconds\n${picture(engine, dataDir)}`), 20000);
  try {
    const began = Date.now();
    try {
      await engine.start(options);
    } catch (error) {
      console.log(`the engine did not start (${Date.now() - began} ms)\n${picture(engine, dataDir)}`);
      // Once more with the engine's own log in full, which says what it was waiting for.
      process.env.EXYLE_ENGINE_DEBUG = '1';
      const again = Date.now();
      try {
        await engine.start(options);
        console.log(`a second start was ready in ${Date.now() - again} ms`);
      } catch (second) {
        console.log(`a second start failed too (${Date.now() - again} ms)`);
      }
      console.log(`the engine's own log of the second start:\n${lines(engine.log.join(''), 250)}`);
      delete process.env.EXYLE_ENGINE_DEBUG;
      throw error;
    } finally {
      clearTimeout(slow);
    }
    assert.equal(engine.status, 'ready');
    const config = JSON.parse(fs.readFileSync(path.join(dataDir, 'config', 'exyle-engine.json'), 'utf8'));
    assert.ok(config.mcp.web, 'browser tools need Chrome or Edge on this computer');
    // Windows app control exists on Windows only.
    if (process.platform === 'win32') {
      assert.ok(config.mcp.computer);
      assert.equal(config.permission.computer_click, 'ask');
    } else assert.equal(config.mcp.computer, undefined);
    assert.notEqual(config.provider.exyle.options.baseURL, `http://127.0.0.1:${upstream.address().port}/v1`);
    assert.equal(config.permission.web_browser_click, 'ask');
    assert.ok(engine.modelProxy);
    // It has had its settings read (which is when it would start fetching) and a few seconds to itself: it fetched
    // no packages into its settings folder and no list of models. The check on each installed app looks again
    // after a whole task (run-selftest.js), when an engine left to itself has always fetched both.
    await engine.request('GET', '/config');
    await new Promise((resolve) => setTimeout(resolve, 3000));
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'config', 'opencode', 'node_modules')), [], 'no packages were fetched');
    assert.equal(fs.existsSync(path.join(dataDir, 'cache', 'opencode', 'models.json')), false, 'no list of models was fetched');
    const pid = engine.pid;
    assert.equal(running(pid), true);
    const stopping = Date.now();
    await engine.stop();
    assert.equal(engine.modelProxy, null);
    // Stop comes back only when the engine and everything it started are gone, and it does not take long.
    const left = running(pid);
    assert.equal(left, false, left ? `something of the engine is still running after a stop\n${run('ps', ['-eo', 'pid,ppid,pgid,etime,args'])}` : '');
    assert.ok(Date.now() - stopping < 8000, `a stop took ${Date.now() - stopping} ms`);
  } finally {
    await engine.stop();
    await new Promise((resolve) => upstream.close(resolve));
  }
});
