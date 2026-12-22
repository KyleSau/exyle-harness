'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { ModelProxy } = require('../src/main/model-proxy');

test('model forwarder isolates the real key and serves model routes only', async () => {
  let authorization = '';
  const upstream = http.createServer((req, res) => {
    authorization = req.headers.authorization;
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"data":[]}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"ok":true}\n\ndata: [DONE]\n\n');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const proxy = new ModelProxy();
  try {
    const model = await proxy.start({ gatewayURL: `http://127.0.0.1:${upstream.address().port}/v1`, apiKey: 'real-secret-key' });
    assert.notEqual(model.apiKey, 'real-secret-key');
    assert.ok(model.apiKey.length > 20);
    assert.equal((await fetch(`${model.gatewayURL}/models`)).status, 401);
    const models = await fetch(`${model.gatewayURL}/models`, { headers: { authorization: `Bearer ${model.apiKey}` } });
    assert.equal(models.status, 200);
    assert.equal(authorization, 'Bearer real-secret-key');
    assert.equal((await fetch(`${model.gatewayURL}/me`, { headers: { authorization: `Bearer ${model.apiKey}` } })).status, 404);
    const answer = await fetch(`${model.gatewayURL}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${model.apiKey}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(answer.status, 200);
    assert.match(await answer.text(), /data: \[DONE\]/);
  } finally {
    await proxy.stop();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

// ---------- the model-call gate ----------

const { ModelGate, GateError, GATE_CAPS } = require('../src/main/model-proxy');

function fakeClock() {
  let now = 1000;
  const timers = [];
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const t = { fn, at: now + ms };
      timers.push(t);
      return t;
    },
    clearTimeout: (t) => {
      const i = timers.indexOf(t);
      if (i >= 0) timers.splice(i, 1);
    },
    advance(ms) {
      now += ms;
      for (;;) {
        const due = timers.filter((t) => t.at <= now).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.splice(timers.indexOf(due), 1);
        due.fn();
      }
    },
  };
}
const track = (p) => {
  const r = { state: 'pending' };
  p.then((v) => Object.assign(r, { state: 'resolved', value: v }), (e) => Object.assign(r, { state: 'rejected', error: e }));
  return r;
};
const flush = () => new Promise((r) => setImmediate(r));

test('gate: at most 5 calls at once on a paid or unlimited account, 2 on a free one; the next waits for a slot', async () => {
  assert.deepEqual(GATE_CAPS, { paid: { inFlight: 5, perMinute: 96 }, free: { inFlight: 2, perMinute: 16 } });
  for (const tier of ['paid', 'unlimited', 'unknown']) {
    const gate = new ModelGate({ tier, clock: fakeClock() });
    const calls = Array.from({ length: 7 }, (_, i) => track(gate.acquire(`ses_${i}`)));
    await flush();
    assert.deepEqual(calls.map((c) => c.state), ['resolved', 'resolved', 'resolved', 'resolved', 'resolved', 'pending', 'pending'], tier);
    calls[0].value.release();
    calls[0].value.release(); // twice is once
    await flush();
    assert.deepEqual(calls.map((c) => c.state).slice(5), ['resolved', 'pending']);
    assert.equal(gate.stats().inFlight, 5);
  }
  const free = new ModelGate({ tier: 'free', clock: fakeClock() });
  const f = [track(free.acquire('a')), track(free.acquire('b')), track(free.acquire('c'))];
  await flush();
  assert.deepEqual(f.map((c) => c.state), ['resolved', 'resolved', 'pending']);
  free.setTier('paid');
  await flush();
  assert.equal(f[2].state, 'resolved', 'the paid limits apply as soon as the account is known');
});

test('gate: calls a minute: past the limit a call waits for the window to move', async () => {
  const clock = fakeClock();
  const gate = new ModelGate({ tier: 'paid', clock, caps: { paid: { inFlight: 10, perMinute: 3 }, free: { inFlight: 1, perMinute: 1 } } });
  const calls = Array.from({ length: 4 }, (_, i) => track(gate.acquire(`ses_${i}`)));
  await flush();
  assert.deepEqual(calls.map((c) => c.state), ['resolved', 'resolved', 'resolved', 'pending']);
  for (const c of calls.slice(0, 3)) c.value.release();
  await flush();
  assert.equal(calls[3].state, 'pending', 'a finished call still counts for the minute');
  clock.advance(59999);
  await flush();
  assert.equal(calls[3].state, 'pending');
  clock.advance(1);
  await flush();
  assert.equal(calls[3].state, 'resolved', 'a minute after the first call');
  assert.equal(gate.stats().lastMinute, 1);
  // The default numbers: 96 a minute.
  const g2 = new ModelGate({ tier: 'paid', clock: fakeClock() });
  let n = 0;
  for (let i = 0; i < 100; i++) {
    const t = track(g2.acquire(`s${i}`));
    await flush();
    if (t.state === 'resolved') {
      n++;
      t.value.release();
    }
  }
  assert.equal(n, 96);
});

test('gate: the person\'s own calls go before swarm agents; each in arrival order', async () => {
  const gate = new ModelGate({ tier: 'paid', clock: fakeClock(), caps: { paid: { inFlight: 1, perMinute: 100 }, free: { inFlight: 1, perMinute: 100 } } });
  for (const s of ['ses_s1', 'ses_s2', 'ses_s3']) gate.markSwarm(s);
  const first = track(gate.acquire('ses_person'));
  await flush();
  const order = [];
  const s1 = gate.acquire('ses_s1').then((t) => (order.push('s1'), t));
  const s2 = gate.acquire('ses_s2').then((t) => (order.push('s2'), t));
  const p1 = gate.acquire('ses_person').then((t) => (order.push('p1'), t));
  const s3 = gate.acquire('ses_s3').then((t) => (order.push('s3'), t));
  const p2 = gate.acquire('ses_other').then((t) => (order.push('p2'), t));
  await flush();
  first.value.release();
  for (const p of [p1, p2, s1, s2, s3]) (await p).release();
  assert.deepEqual(order, ['p1', 'p2', 's1', 's2', 's3']);
});

test('gate: a call that waits 90 s is answered 429 with retry-after 5; a stopped agent\'s calls get 403 swarm_stopped', async () => {
  const clock = fakeClock();
  const gate = new ModelGate({ tier: 'free', clock });
  const held = [await gate.acquire('a'), await gate.acquire('b')];
  const waiting = track(gate.acquire('c'));
  clock.advance(89999);
  await flush();
  assert.equal(waiting.state, 'pending');
  clock.advance(1);
  await flush();
  assert.equal(waiting.state, 'rejected');
  assert.ok(waiting.error instanceof GateError);
  assert.equal(waiting.error.status, 429);
  assert.equal(waiting.error.retryAfter, 5);
  assert.equal(gate.stats().queued, 0);
  // Stop: queued calls refused, running ones cut, new ones refused at once.
  gate.markSwarm('ses_w');
  const queued = track(gate.acquire('ses_w'));
  await flush();
  const running = held[0];
  running.sessionId = 'x';
  gate.stop('ses_w');
  await flush();
  assert.equal(queued.state, 'rejected');
  assert.equal(queued.error.status, 403);
  assert.equal(queued.error.code, 'swarm_stopped');
  await assert.rejects(gate.acquire('ses_w'), (e) => e.status === 403 && e.code === 'swarm_stopped');
  assert.ok(gate.isStopped('ses_w'));
  const g = new ModelGate({ tier: 'paid', clock: fakeClock() });
  const t = await g.acquire('ses_run');
  g.stop('ses_run');
  assert.equal(t.signal.aborted, true, 'its call in flight is cut');
  t.release();
  // Its swarm goes on (Continue): the agent's calls are let through again.
  g.resume('ses_run');
  assert.equal(g.isStopped('ses_run'), false);
  (await g.acquire('ses_run')).release();
  // A caller that goes away while it waits leaves the queue.
  const ac = new AbortController();
  const gone = track(gate.acquire('d', { signal: ac.signal }));
  ac.abort();
  await flush();
  assert.equal(gone.state, 'rejected');
  assert.equal(gone.error.name, 'AbortError');
  assert.equal(gate.stats().queued, 0);
  for (const h of held) h.release();
});

/** A stand-in upstream: holds, fails mid-stream, answers 429, or answers at once; counts calls at the same time. */
function upstreamServer() {
  const st = { open: 0, max: 0, holds: [], seen: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      st.seen.push({ body, session: req.headers['x-opencode-session-id'] });
      st.open += 1;
      st.max = Math.max(st.max, st.open);
      let closed = false;
      const done = () => {
        if (!closed) {
          closed = true;
          st.open -= 1;
        }
      };
      res.on('close', done);
      if (body.mode === '429') {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7', 'retry-after-ms': '7000', 'x-exyle-credits': '0' });
        res.end('{"error":{"message":"This account can run 6 requests at the same time."}}');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-exyle-credits': '12.5', 'x-other': 'not passed' });
      res.write('data: {"first":true}\n\n');
      if (body.mode === 'error') return setTimeout(() => res.destroy(), 20);
      if (body.mode === 'hold') return st.holds.push(() => res.end('data: [DONE]\n\n'));
      res.end('data: [DONE]\n\n');
    });
  });
  return { server, st };
}

test('forwarder + gate: calls queue at the cap, headers the engine needs pass through, and a slot comes back however a call ends', async () => {
  const { server, st } = upstreamServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const gate = new ModelGate({ tier: 'paid', caps: { paid: { inFlight: 2, perMinute: 1000 }, free: { inFlight: 1, perMinute: 1000 } }, queueTimeoutMs: 400 });
  const proxy = new ModelProxy({ gate });
  try {
    const model = await proxy.start({ gatewayURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'real-secret-key' });
    const call = (mode, session = 'ses_a', signal) => fetch(`${model.gatewayURL}/chat/completions`, {
      method: 'POST', signal,
      headers: { authorization: `Bearer ${model.apiKey}`, 'content-type': 'application/json', 'x-opencode-session-id': session },
      body: JSON.stringify({ mode }),
    });
    const waitFor = async (fn, what) => {
      for (let i = 0; i < 400 && !fn(); i++) await new Promise((r) => setTimeout(r, 5));
      assert.ok(fn(), what);
    };

    // retry-after (and -ms) and x-exyle-credits pass through; other headers do not.
    const r429 = await call('429');
    assert.equal(r429.status, 429);
    assert.equal(r429.headers.get('retry-after'), '7');
    assert.equal(r429.headers.get('retry-after-ms'), '7000');
    assert.equal(r429.headers.get('x-exyle-credits'), '0');
    await r429.text();
    const ok = await call('ok');
    assert.equal(ok.headers.get('x-exyle-credits'), '12.5');
    assert.equal(ok.headers.get('x-other'), null);
    assert.match(await ok.text(), /\[DONE\]/);
    await waitFor(() => gate.stats().inFlight === 0, 'slots back after normal ends');

    // At the cap the third call waits; it goes when one of the first two ends.
    const a = await call('hold', 'ses_1');
    const b = await call('hold', 'ses_2');
    let thirdDone = false;
    const c = call('ok', 'ses_3').then((r) => { thirdDone = true; return r; });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(thirdDone, false, 'the third call waits');
    assert.equal(st.max, 2, 'never more than the cap upstream');
    st.holds.shift()();
    await a.text();
    const third = await c;
    assert.equal(third.status, 200);
    await third.text();
    st.holds.shift()();
    await b.text();
    await waitFor(() => gate.stats().inFlight === 0, 'slots back');

    // Waiting longer than the gate's limit: 429 with retry-after 5, which the engine retries by itself.
    const h1 = await call('hold', 'ses_1');
    const h2 = await call('hold', 'ses_2');
    const late = await call('ok', 'ses_3');
    assert.equal(late.status, 429);
    assert.equal(late.headers.get('retry-after'), '5');
    assert.match(await late.text(), /busy_here/);

    // The engine hangs up mid-answer (an abort): the slot comes back and the upstream call is cut.
    // (the cap is full: this one waits in the queue; hanging up there leaves the queue too)
    const ac = new AbortController();
    const g1 = call('hold', 'ses_3', ac.signal).catch(() => null);
    await waitFor(() => gate.stats().queued === 1, 'the call waits in the queue');
    ac.abort();
    await waitFor(() => gate.stats().queued === 0, 'a caller that went away left the queue');
    assert.equal(await g1, null);
    const ac2 = new AbortController();
    st.holds.shift()();
    await h1.text();
    const mid = await call('hold', 'ses_4', ac2.signal);
    const reader = mid.body.getReader();
    await reader.read();
    ac2.abort();
    await waitFor(() => gate.stats().inFlight === 1, 'slot back after the engine hung up mid-stream');
    await waitFor(() => st.open === 1, 'the upstream call was cut too');
    st.holds.pop(); // the cut call's: only the second held call is left

    // The upstream fails mid-stream: the slot comes back.
    const broken = await call('error', 'ses_5');
    await broken.text().catch(() => '');
    await waitFor(() => gate.stats().inFlight === 1, 'slot back after an upstream error');
    st.holds.shift()();
    await h2.text();
    await waitFor(() => gate.stats().inFlight === 0, 'all slots back');

    // A stopped swarm agent: 403 swarm_stopped at once, and its call in flight is cut.
    gate.markSwarm('ses_w');
    const running = await call('hold', 'ses_w');
    const reader2 = running.body.getReader();
    await reader2.read();
    gate.stop('ses_w');
    await reader2.read().then(() => reader2.read()).catch(() => null);
    await waitFor(() => gate.stats().inFlight === 0, 'the stopped call gave its slot back');
    const upstreamCalls = st.seen.length;
    const refused = await call('ok', 'ses_w');
    assert.equal(refused.status, 403);
    assert.match(await refused.text(), /swarm_stopped/);
    assert.equal(st.seen.length, upstreamCalls, 'the refused call never went upstream');
    assert.ok(st.seen.every((x) => x.session === undefined), 'the session id stays on this computer');
  } finally {
    for (const h of st.holds.splice(0)) h();
    await proxy.stop();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  assert.equal(gate.stats().inFlight, 0, 'stopping the forwarder gives back what it held');
});

// ---------- found in review (failed before its fix) ----------

test('review: swarm agents never take the last slot, so the person\'s own call starts at once while a swarm works', async () => {
  const gate = new ModelGate({ tier: 'paid', clock: fakeClock() });
  for (let i = 0; i < 6; i++) gate.markSwarm(`ses_w${i}`);
  const sw = Array.from({ length: 6 }, (_, i) => track(gate.acquire(`ses_w${i}`)));
  await flush();
  assert.deepEqual(sw.map((c) => c.state), ['resolved', 'resolved', 'resolved', 'resolved', 'pending', 'pending'], 'four of the five for the swarm');
  const mine = track(gate.acquire('ses_person'));
  await flush();
  assert.equal(mine.state, 'resolved', 'the person\'s call does not wait behind the swarm\'s');
  assert.equal(gate.stats().inFlight, 5, 'still five at once in all');
  const second = track(gate.acquire('ses_person'));
  await flush();
  assert.equal(second.state, 'pending', 'and never more than five');
  sw[0].value.release();
  await flush();
  assert.equal(second.state, 'resolved', 'the person first, as before');
  assert.deepEqual(sw.slice(4).map((c) => c.state), ['pending', 'pending']);
  assert.equal(gate.stats().swarmInFlight, 3);
  mine.value.release();
  await flush();
  assert.deepEqual(sw.slice(4).map((c) => c.state), ['resolved', 'pending'], 'back to four for the swarm');
  assert.equal(gate.stats().swarmInFlight, 4);
  second.value.release();
  await flush();
  assert.equal(sw[5].state, 'pending', 'a free slot that is the last one for the swarm stays the person\'s');
  assert.deepEqual([gate.stats().inFlight, gate.stats().swarmInFlight], [4, 4]);
  sw[1].value.release();
  await flush();
  assert.equal(sw[5].state, 'resolved');
  assert.equal(gate.stats().swarmInFlight, 4, 'never more than four');
  // A free account's gate (2 at once): one for the swarm, one kept for the person.
  const free = new ModelGate({ tier: 'free', clock: fakeClock() });
  free.markSwarm('ses_a');
  free.markSwarm('ses_b');
  const f = [track(free.acquire('ses_a')), track(free.acquire('ses_b')), track(free.acquire('ses_p'))];
  await flush();
  assert.deepEqual(f.map((c) => c.state), ['resolved', 'pending', 'resolved']);
  // A gate with one slot still serves a swarm (never stuck at zero).
  const one = new ModelGate({ tier: 'paid', clock: fakeClock(), caps: { paid: { inFlight: 1, perMinute: 10 }, free: { inFlight: 1, perMinute: 10 } } });
  one.markSwarm('ses_s');
  const o = track(one.acquire('ses_s'));
  await flush();
  assert.equal(o.state, 'resolved');
});
