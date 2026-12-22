'use strict';
// node tools/benchmark/first-call.js <control Exyle.exe> <trial Exyle.exe>
// The Windows worker enumerates window metadata in memory. Only timing data is emitted.
// The browser worker lists tabs in a separate, empty, headless Edge profile.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { McpClient, contentText } = require('../../test/mcp-client');

function command(exe, tool, trial, folder) {
  const files = path.join(path.dirname(exe), 'resources', 'app.asar.unpacked');
  const worker = name => path.join(files, 'src', 'main', name + '-mcp.js');
  if (tool === 'list_windows') return [exe, worker('computer'), '--output-dir', path.join(folder, 'computer-output')];
  // Use each package's production command. The control runs the CLI directly.
  return [exe, ...(trial ? [worker('browser')] : []),
    path.join(files, 'node_modules', '@playwright', 'mcp', 'cli.js'),
    '--browser', 'msedge', '--user-data-dir', path.join(folder, 'browser-profile'),
    '--output-dir', path.join(folder, 'browser-output'), '--image-responses', 'omit',
    '--timeout-navigation', '30000', '--headless'];
}

async function check(client, tool) {
  const browser = tool === 'browser_tabs';
  const result = await client.call(tool, browser ? { action: 'list' } : {});
  if (result.isError) throw new Error(`${tool} failed`);
  const text = contentText(result);
  if (browser ? !/about:blank|no open tabs/i.test(text) : !/"windows"\s*:/.test(text)) {
    throw new Error(`Unexpected ${tool} reply`);
  }
}

async function run(exe, tool, trial) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-first-call-'));
  let client;
  let closeBrowser = false;
  try {
    const args = command(exe, tool, trial, folder);
    for (const file of args.slice(0, args.indexOf(tool === 'list_windows' ? '--output-dir' : '--browser'))) fs.accessSync(file);
    const start = performance.now();
    client = new McpClient({ cwd: folder, command: args, environment: { ELECTRON_RUN_AS_NODE: '1' } });
    await client.start();
    const list = await client.request('tools/list');
    if (!list.tools.some(t => t.name === tool)) throw new Error(`Missing ${tool}`);
    const discovered = performance.now();
    closeBrowser = tool === 'browser_tabs';
    await check(client, tool);
    const first = performance.now();
    await check(client, tool);
    const second = performance.now();
    return { discovery: discovered - start, first: first - discovered, warm: second - first, throughFirst: first - start };
  } finally {
    try {
      if (closeBrowser && client.child.exitCode == null && (await client.call('browser_close')).isError) {
        throw new Error('browser_close failed');
      }
    } finally {
      if (client && client.child.exitCode == null) {
        const exited = once(client.child, 'exit');
        client.child.stdin.end();
        // The original computer server does not stop on EOF. Closing its pipe also lets its PowerShell host exit.
        const timeout = setTimeout(() => client.child.kill(), 1000);
        try { await exited; } finally { clearTimeout(timeout); }
      }
      fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
}

async function main() {
  if (process.platform !== 'win32' || process.argv.length !== 4) throw new Error('Expected control and trial Exyle.exe paths on Windows');
  // Disallow environment overrides such as an existing browser endpoint or storage state.
  for (const key of Object.keys(process.env)) if (/^(PLAYWRIGHT_|PW_|DEBUG$|NODE_OPTIONS$)/i.test(key)) delete process.env[key];
  const files = process.argv.slice(2).map(file => path.resolve(file));
  const samples = {};
  for (let i = 0; i < 3; i++) {
    for (const tool of ['list_windows', 'browser_tabs']) {
      for (const trial of i % 2 ? [1, 0] : [0, 1]) {
        const name = tool + (trial ? ' trial' : ' control');
        let result;
        try { result = await run(files[trial], tool, trial); }
        catch { throw new Error(`${name}, run ${i + 1} failed`); } // Never log raw MCP errors.
        (samples[name] ||= []).push(result);
        console.log(name, i + 1, JSON.stringify(result, round));
      }
    }
  }
  for (const [name, runs] of Object.entries(samples)) {
    const median = {};
    for (const key of Object.keys(runs[0])) median[key] = runs.map(row => row[key]).sort((a, b) => a - b)[1];
    console.log(name, 'median ms', JSON.stringify(median, round));
  }
}
const round = (_, value) => typeof value === 'number' ? Math.round(value * 10) / 10 : value;
main().catch(e => {
  console.error('Benchmark failed:', e.message);
  process.exitCode = 1;
});
