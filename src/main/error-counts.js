'use strict';
/**
 * "Send error counts to exyle" (Settings; OFF unless the person turns it on). While it is on, the app counts how its
 * agent's tool calls end and sends the counts to exyle.ai (POST /v1/events) every ten minutes:
 * per tool name, worked or failed, the kind of failure, the average time and how many times, with the app's version
 * and the operating system. Nothing else: no arguments, no results, no file names or paths, no text of any error.
 * A failure's kind is worked out here from its message (timeout, not_found, permission...) and only that word leaves.
 *
 * While it is off nothing is counted and nothing is sent. Counts that cannot be sent are dropped, not kept.
 * It stays off by default unless the privacy page says otherwise.
 */
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;
const EVERY_MS = 10 * 60_000;
const MAX_EVENTS = 50; // the gateway takes at most 50 lines in one report

/** A failure's kind, from its message. The message itself never leaves this computer. */
function errorKind(message) {
  const m = String(message || '');
  if (/timed?\s*out|timeout|ETIMEDOUT/i.test(m)) return 'timeout';
  if (/abort|cancel|interrupt/i.test(m)) return 'cancelled';
  if (/ENOENT|not found|no such file|does not exist|cannot find/i.test(m)) return 'not_found';
  if (/reject|declin|not allowed|denied by|refused/i.test(m)) return 'refused';
  if (/EACCES|EPERM|permission|access is denied|not permitted/i.test(m)) return 'permission';
  if (/ECONN|ENOTFOUND|EAI_AGAIN|network|fetch failed|socket/i.test(m)) return 'network';
  if (/invalid|schema|parse|expected|required/i.test(m)) return 'bad_input';
  if (/exit code|exited with|non-zero/i.test(m)) return 'exit_code';
  return 'error';
}

class ErrorCounts {
  /**
   * enabled(): the setting. post(body): sends one report (resolves or throws). version / platform: the app's.
   */
  constructor({ enabled, post, version, platform, every = EVERY_MS, now = () => Date.now() }) {
    this.enabled = enabled;
    this.post = post;
    this.version = /^[0-9A-Za-z.+-]{1,32}$/.test(String(version)) ? String(version) : '0.0.0';
    this.platform = ['win32', 'darwin', 'linux'].includes(platform) ? platform : 'linux';
    this.now = now;
    this.counts = new Map(); // "tool|ok|kind" -> { tool, ok, error, ms, count }
    this.seen = new Set(); // tool parts already counted (the engine sends a part again as it changes)
    this.timer = every > 0 ? setInterval(() => this.flush().catch(() => {}), every) : null;
    if (this.timer && this.timer.unref) this.timer.unref();
  }

  /** One engine event. Only a tool part that has just finished (completed or error) is counted, once. */
  note(ev) {
    if (!this.enabled()) return;
    const part = ev && ev.type === 'message.part.updated' && ev.properties && ev.properties.part;
    if (!part || part.type !== 'tool') return;
    const st = part.state || {};
    if (st.status !== 'completed' && st.status !== 'error') return;
    const id = String(part.id || part.callID || '');
    if (!id || this.seen.has(id)) return;
    this.seen.add(id);
    if (this.seen.size > 5000) this.seen = new Set([...this.seen].slice(-2000));
    const tool = TOOL_NAME.test(String(part.tool || '')) ? String(part.tool) : 'other';
    const ok = st.status === 'completed';
    const error = ok ? '' : errorKind(st.error);
    const t = st.time || {};
    const ms = Number.isFinite(t.end - t.start) && t.end >= t.start ? Math.min(3_600_000, Math.round(t.end - t.start)) : 0;
    const key = `${tool}|${ok}|${error}`;
    const c = this.counts.get(key) || { tool, ok, error, msTotal: 0, count: 0 };
    c.msTotal += ms;
    c.count += 1;
    this.counts.set(key, c);
  }

  /** The report as it would be sent: counts only. */
  report() {
    const events = [...this.counts.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, MAX_EVENTS)
      .map((c) => ({ tool: c.tool, ok: c.ok, ...(c.ok ? {} : { error: c.error }), ms: Math.round(c.msTotal / c.count), count: Math.min(1000, c.count) }));
    return { app_version: this.version, os: this.platform, events };
  }

  /** Send what has been counted, then forget it (sent or not). With the setting off, nothing is sent. */
  async flush() {
    if (!this.enabled()) {
      this.counts.clear();
      return false;
    }
    if (!this.counts.size) return false;
    const body = this.report();
    this.counts.clear();
    await this.post(body);
    return true;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

module.exports = { ErrorCounts, errorKind, EVERY_MS };
