'use strict';
// Compare the same five installed MCP scripts under Exyle's Node mode and standalone Node.
// Only initialize and list tools. Never call one or launch a browser.
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { McpClient } = require('../../test/mcp-client');
const config = require('../../src/main/engine-config');

async function main() {
  const [mode, exe] = process.argv.slice(2);
  const files = path.join(path.dirname(exe), 'resources', 'app.asar.unpacked');
  const options = {
    workspace: process.cwd(), dataDir: process.env.EXYLE_DATA_DIR,
    nodePath: mode === 'tools-node' ? process.execPath : exe,
    gatewayURL: 'http://127.0.0.1:1/v1',
  };
  const script = name => ({ ...options, cliPath: path.join(files, 'src', 'main', name + '-mcp.js') });
  const servers = [
    config.searchServer(script('search')),
    config.mediaServer(script('media')),
    config.computerServer(script('computer')),
    config.superbotToolsServer(script('superbot')),
    config.browserServer({ ...options, cliPath: path.join(files, 'node_modules', '@playwright', 'mcp', 'cli.js') }),
  ];
  // Test the packaged entry point, including older releases without the lazy worker.
  const browserProxy = script('browser').cliPath;
  servers.at(-1).command.splice(1, 1, ...(fs.existsSync(browserProxy) ? [browserProxy] : []));
  const clients = [];
  const marks = {};
  const info = { runtime: mode === 'tools-node' ? process.version : 'Electron as Node' };
  try {
    for (const server of servers) {
      fs.accessSync(server.command[1]);
      if (mode === 'tools-node') delete server.environment.ELECTRON_RUN_AS_NODE;
      clients.push(new McpClient(server, { EXYLE_KEY: 'benchmark' }));
    }
    info.tools = await Promise.all(clients.map(async client => {
      await client.start();
      return (await client.request('tools/list')).tools.length;
    }));
    marks.loaded = Date.now();
    await sleep(4500);
    marks.idle = Date.now();
    await sleep(6000);
    marks.idleEnd = Date.now();
    if (clients.some(c => c.child.exitCode !== null)) throw new Error('A worker exited early');
    fs.writeFileSync(path.join(process.env.EXYLE_SELFTEST_OUT, 'result.json'), JSON.stringify({ ok: true, marks, info }));
  } finally {
    // EOF lets the computer worker stop its PowerShell child before exiting.
    for (const c of clients) c.child.stdin.end();
    await sleep(500);
    await Promise.all(clients.map(c => c.stop()));
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
