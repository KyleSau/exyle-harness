'use strict';

/**
 * Keeps the real model credential in the desktop process. OpenCode and its shell see only a random, short-lived key
 * for this loopback forwarder. The forwarder accepts model routes only, never account, billing or settings routes.
 *
 * Every model call (chat completions, responses) also passes a gate (ModelGate below): the account's gateway allows
 * only so many calls at once and per minute, and a swarm (swarm.js) can start many agents. The gate keeps this
 * computer under those numbers with a queue, lets the person's own tasks go before swarm agents, and refuses at once
 * the calls of agents a swarm has stopped.
 */
const http = require('node:http');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

// POST /images, POST /videos, GET /videos/:id: pictures and video for the agent's media tools (media-mcp.js).
const ROUTES = new Set(['GET /models', 'POST /chat/completions', 'POST /responses', 'POST /images', 'POST /videos']);
const allowed = (method, routePath) => ROUTES.has(`${method} ${routePath}`) || (method === 'GET' && /^\/videos\/vid_[A-Za-z0-9_-]{8,40}$/.test(routePath));
/** The routes that are model calls, and so count against the account's limits. */
const GATED = new Set(['POST /chat/completions', 'POST /responses']);
/** Headers of the gateway's answer the engine needs: when to try again, what a call cost. */
const PASS = ['retry-after', 'retry-after-ms', 'x-exyle-credits'];

/**
 * Below the gateway's own limits (paid: 6 at once, 120 a minute; free: 2 and 20), with room for the website chat and
 * a phone on the same account. Unlimited accounts have the paid limits. Until the account is known, the paid ones.
 */
const GATE_CAPS = { paid: { inFlight: 5, perMinute: 96 }, free: { inFlight: 2, perMinute: 16 } };

class GateError extends Error {
  constructor(status, code, message, retryAfter) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

const realClock = { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t) };

/**
 * Calls in flight and calls a minute, with one queue in arrival order where the person's own sessions go before swarm
 * agents (markSwarm). A call that waits longer than queueTimeoutMs is answered 429 with retry-after 5, so the engine's
 * own retry takes it from there; a call of a session the swarm stopped (stop) is answered 403 swarm_stopped at once,
 * which the engine does not retry. Sessions are told apart by the x-opencode-session-id header the engine sends.
 */
class ModelGate extends EventEmitter {
  constructor({ tier = 'unknown', clock = realClock, windowMs = 60000, queueTimeoutMs = 90000, caps = GATE_CAPS } = {}) {
    super();
    this.clock = clock;
    this.windowMs = windowMs;
    this.queueTimeoutMs = queueTimeoutMs;
    this.capsByTier = caps;
    this.tier = tier;
    this.active = new Set(); // tickets in flight
    this.queue = []; // waiters, arrival order
    this.log = []; // start times of the calls in the last window
    this.swarm = new Set(); // session ids of swarm agents
    this.stopped = new Set(); // session ids a swarm stopped
    this.wake = null;
  }

  /** 'paid' | 'unlimited' | 'free' | 'unknown' (from GET /v1/me). */
  setTier(tier) {
    this.tier = ['paid', 'unlimited', 'free'].includes(tier) ? tier : 'unknown';
    this.pump();
  }

  limits() {
    return this.tier === 'free' ? this.capsByTier.free : this.capsByTier.paid;
  }

  markSwarm(sessionId) {
    if (sessionId) this.swarm.add(String(sessionId));
  }

  /** A stopped agent: its waiting calls are refused, its calls in flight cut, and any new call refused. */
  stop(sessionId) {
    if (!sessionId) return;
    const id = String(sessionId);
    this.stopped.add(id);
    for (const w of [...this.queue]) {
      if (w.sessionId !== id) continue;
      this.drop(w);
      w.reject(new GateError(403, 'swarm_stopped', 'This agent was stopped.'));
    }
    for (const t of [...this.active]) if (t.sessionId === id) t.abort();
  }

  /** A stopped agent that goes on (its swarm continued): its calls are let through again. */
  resume(sessionId) {
    if (sessionId) this.stopped.delete(String(sessionId));
  }

  isStopped(sessionId) {
    return this.stopped.has(String(sessionId || ''));
  }

  /**
   * Wait for a slot. Resolves to a ticket ({ release(), signal }): release it when the call is over, however it ends.
   * `signal` aborts the wait (the caller went away).
   */
  acquire(sessionId = '', { signal } = {}) {
    const id = String(sessionId || '');
    if (id && this.stopped.has(id)) return Promise.reject(new GateError(403, 'swarm_stopped', 'This agent was stopped.'));
    return new Promise((resolve, reject) => {
      const w = { sessionId: id, swarm: this.swarm.has(id), resolve, reject, timer: null, signal, onAbort: null };
      w.timer = this.clock.setTimeout(() => {
        this.drop(w);
        reject(new GateError(429, 'busy_here', 'Too many model calls are waiting on this computer. Trying again shortly.', 5));
      }, this.queueTimeoutMs);
      if (signal) {
        if (signal.aborted) {
          this.clock.clearTimeout(w.timer);
          return reject(Object.assign(new Error('The caller went away.'), { name: 'AbortError' }));
        }
        w.onAbort = () => {
          this.drop(w);
          reject(Object.assign(new Error('The caller went away.'), { name: 'AbortError' }));
        };
        signal.addEventListener('abort', w.onAbort, { once: true });
      }
      this.queue.push(w);
      this.pump();
    });
  }

  drop(w) {
    const i = this.queue.indexOf(w);
    if (i >= 0) this.queue.splice(i, 1);
    this.clock.clearTimeout(w.timer);
    if (w.signal && w.onAbort) w.signal.removeEventListener('abort', w.onAbort);
  }

  /**
   * Hands out free slots: the person's own calls first, then swarm agents, each in arrival order. Swarm agents never
   * hold the last slot (with more than one): the person's own task always finds one free, however busy a swarm is.
   */
  pump() {
    const now = this.clock.now();
    while (this.log.length && this.log[0] <= now - this.windowMs) this.log.shift();
    const { inFlight, perMinute } = this.limits();
    const swarmCap = Math.max(1, inFlight - 1);
    while (this.queue.length && this.active.size < inFlight) {
      if (this.log.length >= perMinute) {
        if (!this.wake) {
          this.wake = this.clock.setTimeout(() => {
            this.wake = null;
            this.pump();
          }, Math.max(1, this.log[0] + this.windowMs - now));
        }
        break;
      }
      let swarmNow = 0;
      for (const t of this.active) if (t.swarm) swarmNow += 1;
      const w = this.queue.find((x) => !x.swarm) || (swarmNow < swarmCap ? this.queue[0] : null);
      if (!w) break; // only swarm calls wait, and the swarm has its share: the last slot stays the person's
      this.drop(w);
      this.log.push(now);
      w.resolve(this.ticket(w.sessionId, w.swarm));
    }
  }

  ticket(sessionId, swarm = false) {
    const ctrl = new AbortController();
    const t = {
      sessionId,
      swarm,
      signal: ctrl.signal,
      done: false,
      abort: () => ctrl.abort(),
      release: () => {
        if (t.done) return;
        t.done = true;
        this.active.delete(t);
        this.pump();
      },
    };
    this.active.add(t);
    return t;
  }

  stats() {
    const now = this.clock.now();
    return { tier: this.tier, limits: this.limits(), inFlight: this.active.size, swarmInFlight: [...this.active].filter((t) => t.swarm).length, queued: this.queue.length, lastMinute: this.log.filter((x) => x > now - this.windowMs).length };
  }
}

class ModelProxy {
  /** @param {{ gate?: ModelGate }} o the gate outlives an engine restart, so it is the engine's (engine.js) */
  constructor({ gate } = {}) {
    this.server = null;
    this.url = '';
    this.key = '';
    this.gate = gate || new ModelGate();
    this.tickets = new Set(); // this forwarder's calls in flight, released when it stops
  }

  async start({ gatewayURL, apiKey }) {
    await this.stop();
    const upstream = String(gatewayURL || '').replace(/\/$/, '');
    const target = new URL(upstream);
    if (!/^https?:$/.test(target.protocol) || !apiKey) throw new Error('A model server and API key are required.');
    this.key = crypto.randomBytes(24).toString('base64url');
    this.server = http.createServer(async (req, res) => {
      let ticket = null;
      // The engine hung up (a stop, an abort): stop waiting for a slot, stop the call upstream.
      const gone = new AbortController();
      res.on('close', () => {
        if (!res.writableFinished) gone.abort();
      });
      try {
        const routePath = req.url.startsWith('/v1/') ? req.url.slice(3) : req.url;
        if (!allowed(req.method, routePath)) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'This forwarder only serves model routes.' } }));
          return;
        }
        if (req.headers.authorization !== `Bearer ${this.key}`) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'The forwarder key was not accepted.' } }));
          return;
        }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        if (GATED.has(`${req.method} ${routePath}`)) {
          try {
            ticket = await this.gate.acquire(req.headers['x-opencode-session-id'], { signal: gone.signal });
          } catch (e) {
            if (!(e instanceof GateError)) {
              res.destroy();
              return;
            }
            res.writeHead(e.status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...(e.retryAfter ? { 'retry-after': String(e.retryAfter) } : {}) });
            res.end(JSON.stringify({ error: { type: e.code, code: e.code, message: e.message } }));
            return;
          }
          this.tickets.add(ticket);
        }
        const signal = ticket ? AbortSignal.any([gone.signal, ticket.signal]) : gone.signal;
        const response = await fetch(upstream + routePath, {
          method: req.method,
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': req.headers['content-type'] || 'application/json',
            accept: req.headers.accept || 'application/json',
          },
          body: req.method === 'GET' ? undefined : Buffer.concat(chunks),
          signal,
        });
        const headers = { 'content-type': response.headers.get('content-type') || 'application/json', 'cache-control': 'no-store' };
        for (const h of PASS) {
          const v = response.headers.get(h);
          if (v) headers[h] = v;
        }
        res.writeHead(response.status, headers);
        if (response.body) for await (const chunk of response.body) res.write(chunk);
        res.end();
      } catch (error) {
        if (res.headersSent || gone.signal.aborted) {
          res.destroy();
          return;
        }
        // Cut by the gate: the swarm stopped this agent while its call was running.
        if (ticket && ticket.signal.aborted) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { type: 'swarm_stopped', code: 'swarm_stopped', message: 'This agent was stopped.' } }));
          return;
        }
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `The model server could not be reached: ${String(error.message || error).slice(0, 160)}` } }));
      } finally {
        if (ticket) {
          ticket.release();
          this.tickets.delete(ticket);
        }
      }
    });
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', resolve);
    });
    this.url = `http://127.0.0.1:${this.server.address().port}/v1`;
    return { gatewayURL: this.url, apiKey: this.key };
  }

  async stop() {
    const server = this.server;
    this.server = null;
    this.url = '';
    this.key = '';
    // Calls of this forwarder still holding a slot give it back: the engine they came from is going away.
    for (const t of this.tickets) {
      t.abort();
      t.release();
    }
    this.tickets.clear();
    if (!server) return;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

module.exports = { ModelProxy, ModelGate, GateError, GATE_CAPS, GATED, ROUTES, allowed };
