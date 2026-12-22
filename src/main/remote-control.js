'use strict';
/**
 * Remote control, the controlling end: this app drives another computer of the same account (the sidebar's computer
 * switcher), the way exyle.ai/remote does from a phone. Everything goes through exyle.ai with this app's own key:
 *
 *   GET  /v1/remote/devices        the account's linked computers
 *   GET  /v1/remote/<id>/events    that computer's engine events (and online / offline)
 *   POST /v1/remote/<id>/call      one engine request, run there through its own allow-list and approvals
 *
 * The gateway only takes a key made by the app's sign-in for these (api_keys.kind 'app'). The key stays in the main
 * process; the window keeps calling window.exyle.engine and hearing engine:event, and index.js sends those here
 * while another computer is picked.
 */
const { EventEmitter } = require('node:events');

const OFFLINE_GRACE_MS = 3000; // a new link of the same computer says "online" right after "offline"

class RemoteControl extends EventEmitter {
  /**
   * @param {object} o
   * @param {() => string} o.base   gateway /v1 address
   * @param {() => string} o.key    this app's key (main process only)
   * @param {string} o.self         this computer's own device id (left out of the list)
   */
  constructor({ base, key, self, fetchImpl = fetch, log = () => {} }) {
    super();
    Object.assign(this, { base, key, self, fetchImpl, log });
    this.target = null; // { id, name, platform }
    this.info = null; // the target's /exyle/state
    this.ctl = null;
    this.gen = 0;
  }

  url(p) {
    return String(this.base()).replace(/\/+$/, '') + p;
  }

  headers(json) {
    return { authorization: `Bearer ${this.key()}`, ...(json ? { 'content-type': 'application/json' } : {}) };
  }

  /** The account's other computers that are online now. */
  async devices() {
    const res = await this.fetchImpl(this.url('/remote/devices'), { headers: this.headers() });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw Object.assign(new Error((data && data.error && data.error.message) || `exyle answered ${res.status}`), { status: res.status, code: data && data.error && data.error.code });
    return ((data && data.devices) || []).filter((d) => d.id !== this.self);
  }

  /** One engine request on the picked computer. Throws with the computer's own refusal message. */
  async call(method, path, body, where) {
    const t = this.target;
    if (!t) throw new Error('No computer is picked.');
    const res = await this.fetchImpl(this.url(`/remote/${encodeURIComponent(t.id)}/call`), {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify({ method, path, body: body === undefined ? null : body, where: where === 'chat' ? 'chat' : 'project' }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const inner = data && data.body && data.body.error;
      const msg = (inner && (inner.message || inner)) || (data && data.error && data.error.message) || `${t.name} answered ${res.status}`;
      if (data && data.error && data.error.code === 'offline') this.lost();
      throw Object.assign(new Error(String(msg)), { status: res.status });
    }
    return data ? data.body : null;
  }

  /** Pick a computer (its id from devices()), or null for this one. Resolves with its state once it answers. */
  async select(device) {
    this.close();
    if (!device) return null;
    const gen = ++this.gen;
    this.target = { id: device.id, name: device.name || 'Computer', platform: device.platform || '' };
    this.info = null;
    this.emit('status', { status: 'starting', error: '' });
    try {
      this.info = await this.call('GET', '/exyle/state');
    } catch (e) {
      if (gen === this.gen) this.close();
      throw e;
    }
    if (gen !== this.gen) return null;
    this.listen(gen);
    this.watchReady(gen);
    return this.info;
  }

  /** Waits for the other computer's agent to be ready, as the phone page does. */
  async watchReady(gen) {
    for (let i = 0; gen === this.gen; i++) {
      const s = this.info && this.info.engine;
      if (s === 'ready') return this.emit('status', { status: 'ready', error: '' });
      this.emit('status', { status: 'starting', error: s === 'needs-key' ? `${this.target.name} is not signed in.` : `Waiting for the agent on ${this.target.name}…` });
      await new Promise((r) => setTimeout(r, Math.min(1000 + i * 500, 5000)));
      if (gen !== this.gen) return;
      try {
        this.info = await this.call('GET', '/exyle/state');
      } catch {}
    }
  }

  async listen(gen) {
    let tries = 0;
    while (gen === this.gen) {
      const ctl = (this.ctl = new AbortController());
      let ok = false;
      try {
        const res = await this.fetchImpl(this.url(`/remote/${encodeURIComponent(this.target.id)}/events`), { headers: { ...this.headers(), accept: 'text/event-stream' }, signal: ctl.signal });
        if (!res.ok || !res.body) {
          if (res.status === 404 || res.status === 403 || res.status === 401) return this.lost();
          throw new Error(`exyle answered ${res.status}`);
        }
        ok = true;
        tries = 0;
        await this.read(res.body, gen);
      } catch (e) {
        if (gen !== this.gen) return;
        if (e && e.name !== 'AbortError') this.log(`[remote-control] ${e.message}`);
      }
      if (gen !== this.gen) return;
      if (!ok && ++tries >= 3) return this.lost();
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  async read(body, gen) {
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of body) {
      if (gen !== this.gen) return;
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
        if (ev[1] === 'engine') this.emit('event', payload);
        else if (ev[1] === 'online') clearTimeout(this.offlineTimer);
        else if (ev[1] === 'offline') {
          clearTimeout(this.offlineTimer);
          this.offlineTimer = setTimeout(() => gen === this.gen && this.lost(), OFFLINE_GRACE_MS);
        }
      }
    }
  }

  /** The picked computer went away: back to this one, and say why. */
  lost() {
    const t = this.target;
    if (!t) return;
    this.close();
    this.emit('lost', { id: t.id, name: t.name, message: `${t.name} went offline (Exyle closed there, or remote control was switched off). Showing this computer.` });
  }

  close() {
    this.gen++;
    clearTimeout(this.offlineTimer);
    if (this.ctl) this.ctl.abort();
    this.ctl = null;
    this.target = null;
    this.info = null;
  }
}

module.exports = { RemoteControl };
