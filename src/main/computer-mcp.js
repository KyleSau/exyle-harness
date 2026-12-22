'use strict';

/**
 * A small stdio MCP server for Windows computer control.
 *
 * The PowerShell host keeps one DPI-aware input process alive, uses UI Automation for names and coordinates, and writes
 * screenshots into exyle's own data folder. Nothing is sent to another service. Node only translates MCP JSON messages.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { createInterface } = require('node:readline');

const HOST = path.join(__dirname, 'computer-host.ps1');
const TOOLS = [
  {
    name: 'snapshot',
    description: 'Capture the whole Windows desktop as a PNG and list visible UI Automation controls with physical-pixel centre coordinates. Read this before clicking.',
    inputSchema: {
      type: 'object',
      properties: {
        includeImage: { type: 'boolean', description: 'Also return the screenshot as an MCP image. False by default; the file is still saved.' },
        controls: { type: 'boolean', description: 'Include named visible controls. Default true.' },
        pid: { type: 'integer', description: 'Only inspect controls in this process, from list_windows.' },
      },
    },
  },
  { name: 'list_windows', description: 'List visible and off-screen desktop windows with process names, titles and bounds.', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'click', description: 'Click a physical screen coordinate after taking a computer snapshot. Left click unless right or double is requested.',
    inputSchema: {
      type: 'object', required: ['x', 'y'],
      properties: { x: { type: 'number' }, y: { type: 'number' }, right: { type: 'boolean' }, twice: { type: 'boolean' } },
    },
  },
  {
    name: 'type_text', description: 'Type Unicode text into the currently focused control. Click the destination and inspect it first.',
    inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string', maxLength: 10000 } } },
  },
  {
    name: 'press_key', description: 'Send a Windows Forms SendKeys chord, for example ^a for Ctrl+A, ^v for Ctrl+V, {ENTER}, {TAB} or %{F4}.',
    inputSchema: { type: 'object', required: ['keys'], properties: { keys: { type: 'string', maxLength: 80 } } },
  },
  {
    name: 'scroll',
    description: 'Scroll at a physical screen coordinate. Positive delta scrolls up, negative down; 120 is one wheel notch.',
    inputSchema: {
      type: 'object',
      required: ['x', 'y', 'delta'],
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        delta: { type: 'integer' },
      },
    },
  },
  {
    name: 'launch', description: 'Launch an application or open a file with its default Windows application.',
    inputSchema: { type: 'object', required: ['path'], properties: { path: { type: 'string' }, arguments: { type: 'string' } } },
  },
];

function spawnHost(outputDir) {
  if (process.platform !== 'win32') throw new Error('Native computer control is available on Windows only.');
  fs.mkdirSync(outputDir, { recursive: true });
  return spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', HOST, '-OutputDir', outputDir], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

class ComputerHost {
  constructor(outputDir, launch = spawnHost) {
    this.outputDir = outputDir;
    this.launch = launch;
    this.child = null;
    this.ready = null;
    this.stopped = false;
    this.buffer = '';
    this.pending = null;
    this.queue = Promise.resolve();
    this.events = new EventEmitter();
  }

  async start() {
    if (this.stopped) throw new Error('The computer-control host was stopped.');
    if (this.ready) return this.ready;
    const child = this.child = this.launch(this.outputDir);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (this.child === child) this.read(chunk);
    });
    child.stderr.on('data', (chunk) => this.events.emit('log', String(chunk)));
    child.on('exit', (code) => this.disconnect(child, new Error(`The computer-control host stopped (code ${code}).`)));
    child.on('error', (error) => this.disconnect(child, error));
    child.stdin.on('error', (error) => this.disconnect(child, error));
    // Multiple first calls share one handshake. A failed launch can be retried by a later request.
    this.ready = this.request(child, 'ping', {}).then(() => child).catch((error) => {
      this.disconnect(child, error);
      throw error;
    });
    return this.ready;
  }

  disconnect(child, error) {
    if (!child || child !== this.child) return;
    this.child = this.ready = null;
    this.buffer = '';
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(error);
      this.pending = null;
    }
    child.stdin.end();
    if (child.exitCode == null) child.kill();
  }

  read(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line || !this.pending) continue;
      const pending = this.pending;
      this.pending = null;
      clearTimeout(pending.timer);
      try {
        const reply = JSON.parse(line);
        if (reply.ok) pending.resolve(reply.result);
        else pending.reject(new Error(reply.error || 'Computer control failed.'));
      } catch (error) {
        pending.reject(error);
      }
    }
  }

  request(child, op, args) {
    return new Promise((resolve, reject) => {
      if (child !== this.child || !child.stdin.writable) return reject(new Error('The computer-control host is not running.'));
      // Replies have no IDs. After a timeout, discard the pipe rather than mistake a late reply for the next one.
      const timer = setTimeout(() => this.disconnect(child, new Error(`Computer operation ${op} timed out.`)), 20000);
      this.pending = { resolve, reject, timer };
      child.stdin.write(JSON.stringify({ op, ...args }) + '\n');
    });
  }

  async call(op, args = {}, signal) {
    signal?.throwIfAborted();
    const child = await this.start();
    const run = () => {
      signal?.throwIfAborted();
      return this.request(child, op, args);
    };
    this.queue = this.queue.then(run, run);
    return this.queue;
  }

  async stop() {
    this.stopped = true;
    this.disconnect(this.child, new Error('The computer-control host was stopped.'));
  }
}

const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });

function response(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function serve(host, input = process.stdin, output = process.stdout) {
  const lines = createInterface({ input, terminal: false });
  const calls = new Map();
  lines.on('close', () => {
    for (const call of calls.values()) call.abort();
    host.stop();
  });
  lines.on('line', async (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || !message.method) return;
    const { method, id } = message;
    const params = message.params || {};
    if (method === 'notifications/cancelled') {
      calls.get(params.requestId)?.abort();
      return;
    }
    if (id == null) return;
    let call;
    try {
      let result;
      if (method === 'initialize') {
        result = { protocolVersion: params.protocolVersion || '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'exyle-computer', version: '1.0.0' } };
      } else if (method === 'ping') {
        result = {};
      } else if (method === 'tools/list') {
        result = { tools: TOOLS };
      } else if (method === 'tools/call') {
        // Read cancellations even while PowerShell is warming up. Never replay a dispatched input action.
        call = new AbortController();
        calls.set(id, call);
        const target = { call: (op, args) => host.call(op, args, call.signal) };
        result = await callTool(target, params.name, params.arguments || {});
      } else {
        throw new Error(`Unsupported method: ${method}`);
      }
      if (!call?.signal.aborted) output.write(JSON.stringify(response(id, result)) + '\n');
    } catch (error) {
      if (!call?.signal.aborted) output.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: String(error.message || error) } }) + '\n');
    } finally {
      if (call) calls.delete(id);
    }
  });
}

async function callTool(host, name, args) {
  let result;
  if (name === 'snapshot') {
    result = await host.call('snapshot', { controls: args.controls !== false, pid: Number(args.pid) || 0 });
    const summary = {
      screenshot: result.screenshot,
      coordinates: result.coordinates,
      width: result.width,
      height: result.height,
      controls: result.controls,
    };
    const content = [{ type: 'text', text: JSON.stringify(summary, null, 2) }];
    if (args.includeImage) content.push({ type: 'image', data: fs.readFileSync(result.screenshot).toString('base64'), mimeType: 'image/png' });
    return { content };
  }
  if (name === 'list_windows') result = await host.call('windows');
  else if (name === 'click') {
    for (const axis of ['x', 'y']) if (!Number.isFinite(Number(args[axis]))) throw new Error(`Click ${axis} must be a finite screen coordinate.`);
    result = await host.call('click', { x: Number(args.x), y: Number(args.y), right: !!args.right, twice: !!args.twice });
  }
  else if (name === 'type_text') result = await host.call('type', { text: String(args.text || '') });
  else if (name === 'press_key') result = await host.call('key', { keys: String(args.keys || '') });
  else if (name === 'scroll') {
    if (!Number.isFinite(Number(args.x)) || !Number.isFinite(Number(args.y)) || !Number.isFinite(Number(args.delta))) throw new Error('Scroll needs finite coordinates and a delta.');
    result = await host.call('scroll', { x: Number(args.x), y: Number(args.y), delta: Math.max(-1200, Math.min(1200, Number(args.delta) | 0)) });
  } else if (name === 'launch') {
    if (!String(args.path || '').trim()) throw new Error('Launch needs an application or file path.');
    result = await host.call('launch', { path: String(args.path), arguments: String(args.arguments || '') });
  }
  else throw new Error(`Unknown computer tool: ${name}`);
  return text(result);
}

if (require.main === module) {
  const outputDir = path.resolve(process.argv.includes('--output-dir') ? process.argv[process.argv.indexOf('--output-dir') + 1] : path.join(process.cwd(), 'computer-output'));
  const host = new ComputerHost(outputDir);
  if (process.argv.includes('--self-test')) {
    host.start().then(() => {
      console.log(JSON.stringify({ ok: true, tools: TOOLS.map((tool) => tool.name), input: 'SendInput', accessibility: 'UIAutomation', screenshotOutput: outputDir }));
      return host.stop();
    }).catch((error) => {
      console.error(JSON.stringify({ ok: false, error: String(error.message || error) }));
      process.exit(1);
    });
  } else {
    serve(host);
  }
  process.on('SIGTERM', () => host.stop().finally(() => process.exit(0)));
  process.on('SIGINT', () => host.stop().finally(() => process.exit(0)));
}

module.exports = { ComputerHost, TOOLS, callTool, serve };
