'use strict';
/**
 * One task on the person's own Claude Code: their installed `claude`, run in the task's folder with their own sign-in,
 * speaking Claude Code's stream-json over stdin and stdout (the same messages the Claude Agent SDK exchanges with it):
 *
 *   claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages
 *          --permission-prompt-tool stdio --permission-mode <mode> [--resume <session id>]
 *
 * Each message the person sends is a `user` line on stdin; Claude Code answers with `system`/`stream_event`/
 * `assistant`/`user` (tool results)/`result` lines. With --permission-prompt-tool stdio, every tool use its own rules
 * would ask about arrives as a `control_request` (can_use_tool), answered with a `control_response` (allow or deny):
 * that is where exyle's approval cards and Read only / Ask first / Don't ask come in. Stop is an `interrupt` control
 * request. The process stays up between messages, so a message sent while it works is queued by Claude Code (steering),
 * and a task picks up again later with --resume and the session id Claude Code gave.
 *
 * T3 Code (github.com/pingdotgg/t3code, MIT) drives the same CLI through the Agent SDK's query() with
 * pathToClaudeCodeExecutable, canUseTool, includePartialMessages and resume (ClaudeAdapter.ts); exyle speaks the
 * protocol directly so it needs no extra package. This file is exyle's own.
 */
const { EventEmitter } = require('node:events');
const readline = require('node:readline');
const cli = require('./cli');

/** Claude Code's tool names, as the window names tools (app.js toolLabel), and the input fields it shows. */
const TOOLS = { Bash: 'bash', Edit: 'edit', MultiEdit: 'edit', Write: 'write', NotebookEdit: 'edit', Read: 'read', Glob: 'glob', Grep: 'grep', LS: 'glob', WebFetch: 'webfetch', WebSearch: 'websearch', TodoWrite: 'todowrite', Task: 'task', Agent: 'task' };
function toolOf(name, input = {}) {
  const tool = TOOLS[name] || String(name || 'tool').replace(/^mcp__/, '').replace(/__/g, '_').toLowerCase();
  const i = input || {};
  return {
    tool,
    input: {
      command: i.command,
      filePath: i.file_path || i.notebook_path || i.path,
      pattern: i.pattern,
      url: i.url || i.query,
      description: i.description || i.prompt,
    },
    raw: i,
  };
}
/** What a permission card asks about: bash, edit (a file change) or the tool's own name. */
const askKind = (tool) => (tool === 'bash' ? 'bash' : ['edit', 'write'].includes(tool) ? 'edit' : tool === 'webfetch' || tool === 'websearch' ? tool : tool);

const MODES = new Set(['default', 'plan', 'acceptEdits']);

class ClaudeCodeRun extends EventEmitter {
  /**
   * @param {{ bin: string, env: object, cwd: string, resume?: string, mode?: string, model?: string }} o
   */
  constructor({ bin, env, cwd, resume = '', mode = 'default', model = '' }) {
    super();
    this.mode = MODES.has(mode) ? mode : 'default';
    this.native = resume;
    this.streamed = new Set(); // content blocks already sent as deltas
    this.seq = 0;
    this.dead = false;
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-prompt-tool', 'stdio', '--permission-mode', this.mode];
    if (/^[\w-]{8,80}$/.test(resume)) args.push('--resume', resume);
    if (/^[\w.:\[\]-]{1,80}$/.test(model)) args.push('--model', model);
    this.child = cli.start(bin, args, { env, cwd });
    this.pid = this.child.pid;
    this.stderr = '';
    this.child.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-4000); });
    this.child.stdin.on('error', () => {});
    this.child.on('error', (e) => this.end(e.message));
    this.child.on('close', (code) => this.end(code ? `Claude Code stopped (exit ${code}). ${this.stderr.trim().split('\n').pop() || ''}`.trim() : ''));
    readline.createInterface({ input: this.child.stdout }).on('line', (line) => this.line(line));
    this.control({ subtype: 'initialize', hooks: null });
  }

  write(obj) {
    if (this.dead) return false;
    try {
      this.child.stdin.write(`${JSON.stringify(obj)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  control(request) {
    return this.write({ type: 'control_request', request_id: `exyle_${++this.seq}`, request });
  }

  /** A message from the person: the task's first, a follow-up, or (while it works) steering. */
  send(text) {
    return this.write({ type: 'user', session_id: this.native || '', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: String(text) }] } });
  }

  setMode(mode) {
    if (!MODES.has(mode) || mode === this.mode) return;
    this.mode = mode;
    this.control({ subtype: 'set_permission_mode', mode });
  }

  interrupt() {
    this.stopping = true;
    return this.control({ subtype: 'interrupt' });
  }

  /** The person's answer to a can_use_tool request: 'once', 'always' or 'reject'. */
  answer(id, reply, input, message) {
    const response = reply === 'reject' ? { behavior: 'deny', message: message || 'The person declined this in Exyle.' } : { behavior: 'allow', updatedInput: input || {} };
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
  }

  line(line) {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    // A helper agent's own messages (Task) carry parent_tool_use_id: the task shows the helper as one tool step.
    if (m.parent_tool_use_id && (m.type === 'stream_event' || m.type === 'assistant' || m.type === 'user')) return;
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init' && m.session_id) {
          this.native = m.session_id;
          this.emit('native', m.session_id, { model: m.model });
        }
        break;
      case 'stream_event': {
        const ev = m.event || {};
        if (ev.type === 'message_start') this.msgId = (ev.message && ev.message.id) || `m${++this.seq}`;
        if (ev.type === 'content_block_delta' && ev.delta) {
          const id = `${this.msgId}:${ev.index}`;
          if (ev.delta.type === 'text_delta') {
            this.streamed.add(id);
            this.emit('text', { id, delta: ev.delta.text || '' });
          } else if (ev.delta.type === 'thinking_delta') {
            this.streamed.add(id);
            this.emit('reasoning', { id, delta: ev.delta.thinking || '' });
          }
        }
        break;
      }
      case 'assistant': {
        const msg = m.message || {};
        (msg.content || []).forEach((b, i) => {
          const id = `${msg.id}:${i}`;
          if (b.type === 'text' && !this.streamed.has(id) && b.text) this.emit('text', { id, delta: b.text });
          else if (b.type === 'thinking' && !this.streamed.has(id) && b.thinking) this.emit('reasoning', { id, delta: b.thinking });
          else if (b.type === 'tool_use') this.emit('tool', { id: b.id, ...toolOf(b.name, b.input), status: 'running' });
        });
        break;
      }
      case 'user': {
        const content = (m.message && m.message.content) || [];
        for (const b of Array.isArray(content) ? content : []) {
          if (b.type !== 'tool_result') continue;
          const out = Array.isArray(b.content) ? b.content.map((c) => c.text || '').join('\n') : String(b.content || '');
          this.emit('tool', { id: b.tool_use_id, status: b.is_error ? 'error' : 'completed', output: out, error: b.is_error ? out : undefined });
        }
        break;
      }
      case 'control_request': {
        const r = m.request || {};
        if (r.subtype === 'can_use_tool') {
          const t = toolOf(r.tool_name, r.input);
          this.emit('ask', { id: m.request_id, kind: askKind(t.tool), tool: t.tool, input: t.input, raw: r.input || {}, callID: r.tool_use_id || '' });
        } else {
          // Hook callbacks and MCP messages: exyle registered none, so it has nothing to say.
          this.write({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: `Exyle does not handle ${r.subtype}.` } });
        }
        break;
      }
      case 'result': {
        if (m.session_id) this.native = m.session_id;
        const interrupted = m.subtype === 'error_during_execution' && this.stopping;
        const error = m.is_error && !interrupted ? String(m.result || m.subtype || 'Claude Code reported an error.') : '';
        this.stopping = false;
        this.emit('turn-end', { error, cost: m.total_cost_usd, interrupted });
        break;
      }
      default:
        break;
    }
  }

  end(error) {
    if (this.dead) return;
    this.dead = true;
    this.emit('exit', { error });
  }

  /** Ends the process (its whole tree). The session stays in Claude Code's own history for --resume. */
  async close() {
    if (this.dead && !this.child.pid) return;
    this.dead = true;
    try {
      this.child.stdin.end();
    } catch {}
    const { killTree } = require('../engine');
    await killTree(this.child.pid, { graceMs: 1500 });
  }
}

module.exports = { ClaudeCodeRun, toolOf };
