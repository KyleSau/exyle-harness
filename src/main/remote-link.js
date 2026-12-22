'use strict';
/**
 * Remote control, the desktop's end. While switched on (settings.remote), the app keeps one stream open to
 * exyle.ai (GET /v1/remote/listen with its own key). A phone signed in to the same account sends calls down that
 * stream; each is run through `call` (the same allow-list and checkpoints as the window's own requests) and the
 * answer goes back with POST /v1/remote/answer. While a phone watches, the engine's events go up in small batches
 * (POST /v1/remote/events), so the phone sees the task move as the window does.
 *
 * The key never leaves the main process. Nothing listens on this computer: the link dials out.
 */
const { EventEmitter } = require('node:events');

const BATCH_MS = 150;
const BIG_EVENT = 256 * 1024; // an event this large (a long tool output) goes as "look again" instead
const MAX_BATCH = 400;

class RemoteLink extends EventEmitter {
  /**
   * @param {object} o
   * @param {() => string} o.base         gateway /v1 address, e.g. https://exyle.ai/v1
   * @param {() => string} o.key          the account's key (main process only)
   * @param {string} o.device             this computer's id
   * @param {string} o.name               shown on the phone
   * @param {string} o.platform
   * @param {(method: string, path: string, body: any) => Promise<any>} o.call
   * @param {typeof fetch} [o.fetchImpl]
   */
  constructor({ base, key, device, name, platform, call, fetchImpl = fetch, log = () => {} }) {
    super();
    Object.assign(this, { base, key, device, name, platform, call, fetchImpl, log });
    this.on_ = false;
    this.ctl = null;
    this.phones = 0;
    this.linked = false;
    this.queue = [];
    this.timer = null;
    this.retry = 1000;
    this.error = '';
  }

  state() {
    return { on: this.on_, linked: this.linked, phones: this.phones, error: this.error };
  }

  publish() {
    this.emit('state', this.state());
  }

  start() {
    if (this.on_) return;
    this.on_ = true;
    this.retry = 1000;
    this.loop();
    this.publish();
  }

  stop() {
    this.on_ = false;
    this.linked = false;
    this.phones = 0;
    this.queue = [];
    clearTimeout(this.timer);
    this.timer = null;
    clearTimeout(this.wait);
    if (this.ctl) this.ctl.abort();
    this.ctl = null;
    this.publish();
  }

  /** Reconnects after the key or address changed. */
  restart() {
    if (!this.on_) return;
    this.stop();
    this.start();
  }

  url(path) {
    return String(this.base()).replace(/\/+$/, '') + path;
  }

  async loop() {
    while (this.on_) {
      const ctl = (this.ctl = new AbortController());
      try {
        const q = new URLSearchParams({ device: this.device, name: this.name, platform: this.platform });
        const res = await this.fetchImpl(this.url(`/remote/listen?${q}`), {
          headers: { authorization: `Bearer ${this.key()}`, accept: 'text/event-stream' },
          signal: ctl.signal,
        });
        if (!res.ok || !res.body) {
          const data = await res.json().catch(() => null);
          this.error = (data && data.error && data.error.message) || `exyle answered ${res.status}`;
          if (res.status === 401 || res.status === 403) {
            // A key that is not accepted will not start working by itself: stop and say so.
            this.linked = false;
            this.on_ = false;
            this.publish();
            return;
          }
          throw new Error(this.error);
        }
        this.linked = true;
        this.error = '';
        this.retry = 1000;
        this.publish();
        await this.read(res.body);
      } catch (e) {
        if (!this.on_) return;
        if (e && e.name !== 'AbortError') this.error = e.message || String(e);
      }
      this.linked = false;
      this.phones = 0;
      this.publish();
      if (!this.on_) return;
      await new Promise((r) => (this.wait = setTimeout(r, this.retry)));
      this.retry = Math.min(this.retry * 2, 30_000);
    }
  }

  async read(body) {
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of body) {
      buf += decoder.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev = /^event: (.+)$/m.exec(block);
        const data = /^data: (.*)$/m.exec(block);
        if (!ev || !data) continue;
        let payload;
        try {
          payload = JSON.parse(data[1]);
        } catch {
          continue;
        }
        if (ev[1] === 'call') this.answer(payload);
        else if (ev[1] === 'phones') {
          this.phones = Number(payload.count) || 0;
          if (!this.phones) this.queue = [];
          this.publish();
        }
      }
    }
  }

  async answer({ id, method, path, body, where }) {
    let status = 200;
    let out = null;
    try {
      // The relay sends an empty body as null; the engine takes none for GET and DELETE.
      out = await this.call(method, path, body === null || method === 'GET' || method === 'DELETE' ? undefined : body, where === 'chat' ? 'chat' : 'project');
    } catch (e) {
      status = e && e.status ? e.status : /^Not allowed/.test(e && e.message) ? 403 : 502;
      out = { error: { message: (e && e.message) || 'The computer could not do that.' } };
    }
    try {
      await this.fetchImpl(this.url('/remote/answer'), {
        method: 'POST',
        headers: { authorization: `Bearer ${this.key()}`, 'content-type': 'application/json' },
        body: JSON.stringify({ device: this.device, id, status, body: out === undefined ? null : out }),
      });
    } catch (e) {
      this.log(`[remote] answer failed: ${e.message}`);
    }
  }

  /** An engine event, for the phones watching (dropped when none is). */
  event(ev) {
    if (!this.linked || !this.phones) return;
    let size = 0;
    try {
      size = JSON.stringify(ev).length;
    } catch {
      return;
    }
    const sid = ev && ev.properties && (ev.properties.sessionID || (ev.properties.part && ev.properties.part.sessionID) || (ev.properties.info && ev.properties.info.sessionID));
    this.queue.push(size > BIG_EVENT ? { type: 'exyle.refresh', properties: { sessionID: sid || null } } : ev);
    if (this.queue.length > MAX_BATCH) this.queue.splice(0, this.queue.length - MAX_BATCH, { type: 'exyle.refresh', properties: { sessionID: null } });
    if (!this.timer) this.timer = setTimeout(() => this.flush(), BATCH_MS);
  }

  async flush() {
    this.timer = null;
    const events = this.queue.splice(0);
    if (!events.length || !this.linked) return;
    try {
      await this.fetchImpl(this.url('/remote/events'), {
        method: 'POST',
        headers: { authorization: `Bearer ${this.key()}`, 'content-type': 'application/json' },
        body: JSON.stringify({ device: this.device, events }),
      });
    } catch (e) {
      this.log(`[remote] events failed: ${e.message}`);
    }
  }
}

module.exports = { RemoteLink, BIG_EVENT };
