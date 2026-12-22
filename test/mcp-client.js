'use strict';

const { spawn } = require('node:child_process');

class McpClient {
  constructor(config, env = {}) {
    const [command, ...args] = config.command;
    this.child = spawn(command, args, { cwd: config.cwd, env: { ...process.env, ...config.environment, ...env }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.buffer = '';
    this.error = '';
    this.pending = new Map();
    this.nextId = 1;
    this.child.stdout.on('data', (chunk) => this.read(chunk));
    this.child.stderr.on('data', (chunk) => { this.error += String(chunk); });
    this.child.on('exit', (code) => {
      for (const pending of this.pending.values()) pending.reject(new Error(`MCP stopped (${code}): ${this.error.slice(-800)}`));
      this.pending.clear();
    });
  }

  read(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const pending = this.pending.get(message.id);
      if (!pending) continue;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message || JSON.stringify(message.error)));
      else pending.resolve(message.result);
    }
  }

  request(method, params = {}, timeoutMs = 30000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP ${method} timed out: ${this.error.slice(-800)}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async start() {
    const result = await this.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'exyle-selftest', version: '1.0.0' },
    });
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
    return result;
  }

  call(name, args = {}) {
    return this.request('tools/call', { name, arguments: args }, 45000);
  }

  async stop() {
    if (this.child.exitCode != null || this.child.killed) return;
    this.child.stdin.end();
    this.child.kill();
  }
}

function contentText(result) {
  return (result && result.content || []).filter((item) => item.type === 'text').map((item) => item.text).join('\n');
}

module.exports = { McpClient, contentText };
