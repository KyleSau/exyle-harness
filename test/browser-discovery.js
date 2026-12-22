'use strict';
// Run `node test/browser-discovery.js` after a Playwright upgrade. Ask the pinned CLI directly, with the same
// options as the app. Discovery does not open a browser or make any tool calls.
const fs = require('node:fs');
const path = require('node:path');
const { browserServer } = require('../src/main/engine-config');
const { McpClient } = require('./mcp-client');

async function discover(options = {}) {
  const config = browserServer({ dataDir: __dirname, workspace: __dirname, ...options });
  config.command.splice(1, 1); // skip the proxy
  const client = new McpClient(config);
  try {
    // An unknown revision negotiates the SDK's current protocol. Check the older revisions it still accepts.
    const versions = [];
    let initialize;
    for (const protocolVersion of ['9999-12-31', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07']) {
      const answer = await client.request('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'exyle-selftest', version: '1' } });
      initialize ||= answer;
      if (!versions.includes(answer.protocolVersion)) versions.push(answer.protocolVersion);
    }
    client.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return { packageVersion: require('@playwright/mcp/package.json').version, versions, initialize, list: await client.request('tools/list') };
  } finally {
    await client.stop();
  }
}

if (require.main === module) {
  discover().then((snapshot) => fs.writeFileSync(path.join(__dirname, '../src/main/browser-discovery.json'), JSON.stringify(snapshot, null, 2) + '\n'));
}
module.exports = { discover };
