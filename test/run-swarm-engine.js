'use strict';
/**
 * Swarm mode against the REAL agent engine (opencode), the way the app runs it: main's Engine (with its model
 * forwarder and gate), swarm-ipc.js registered on a stand-in ipcMain, the real checkpoints module, and a scripted
 * stand-in for exyle's gateway on 127.0.0.1 (ports 8951-8959). No Electron, no window, no network past loopback:
 * the engine and its tool servers run hidden from a new temp folder and are stopped (by PID) at the end.
 *
 *   node test/run-swarm-engine.js [log file]
 *
 * Proves: the person's message lands with noReply; the planner's JSON is parsed; "Ask first" waits for the yes; child
 * sessions (parentID = the task) run at the same time, never more than atOnce, in dependency order; a worker's edit
 * outside its files is refused with a note and its own are allowed; a command reaches the controller and is answered
 * from the viewer's call; the swarm's model calls carry x-opencode-session-id through the gate; check and summary run
 * and the summary lands in the task; Stop all leaves GET /session/status with nothing busy and the gate empty; quit
 * marks a working swarm stopped. Review additions: GET /permission (what the window and phones list) drops a swarm
 * agent's open request; two edits in one model step, the refused one asked first, keep the allowed one; a read-only
 * swarm is offered no commands or edits under "Don't ask"; with five agents at work the swarm holds four
 * gate slots and the person's own call goes out at once. Swarm 8: a message to an agent at work reaches its very next
 * model call, in the same turn and under the same prompt; its to-do list, lines changed and last words reach the
 * snapshot; the lead reads the reports and adds one part for what is left. Swarm 9 (SWARM_ONLY=act runs only this one):
 * started in a chat, an agent fills in and sends a form in a real, hidden browser while a second one waits for its turn,
 * and a third writes a file into the swarm's own folder.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Engine } = require('../src/main/engine');
const { registerSwarm } = require('../src/main/swarm-ipc');
const { Checkpoints } = require('../src/main/checkpoints');

const LOG = process.argv[2] || path.join(os.tmpdir(), `exyle-swarm-run-${Date.now()}.log`);
fs.mkdirSync(path.dirname(LOG), { recursive: true });
fs.writeFileSync(LOG, '');
const t0 = Date.now();
const log = (...a) => {
  const line = `[${((Date.now() - t0) / 1000).toFixed(2).padStart(7)}s] ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}`;
  console.log(line);
  fs.appendFileSync(LOG, `${line}\n`);
};
const checks = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok: Boolean(ok) });
  log(ok ? 'PASS' : 'FAIL', name, detail === undefined ? '' : detail);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out: ${what}`);
    await sleep(100);
  }
}

// ---------- the stand-in gateway ----------

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => (p && (p.text || (p.type === 'image_url' ? '[image]' : ''))) || '').join('') : '');

function standIn(ws) {
  const st = { calls: [], workersNow: 0, maxWorkers: 0, hanging: 0, hangClosed: 0, hangStarted: 0, toolResults: {}, sent: [], me: { plan: 'pro', plan_status: 'active' } };
  const abs = (rel) => path.join(ws, ...rel.split('/'));
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const json = (status, v) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(v));
      };
      if (req.method === 'GET' && req.url === '/v1/me') return json(200, st.me);
      // The page swarm 9 works on: a form, and what it sent.
      if (req.method === 'GET' && req.url === '/form') {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<!doctype html><title>Sign the book</title><h1>Guest book</h1><form method="post" action="/sent"><label>Name <input name="who"></label> <button>Send it</button></form>');
      }
      if (req.method === 'POST' && req.url === '/sent') {
        st.sent.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<!doctype html><title>Thanks</title><h1>Your entry is in the book</h1>');
      }
      if (req.method === 'GET' && req.url === '/v1/models') return json(200, { data: [{ id: 'exyle' }] });
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return json(404, { error: { message: 'Not here.' } });
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {}
      const msgs = body.messages || [];
      const system = msgs.filter((m) => m.role === 'system').map((m) => textOf(m.content)).join('\n');
      const users = msgs.filter((m) => m.role === 'user').map((m) => textOf(m.content));
      const tools = msgs.filter((m) => m.role === 'tool').map((m) => textOf(m.content));
      const role = /You are the planner of a swarm/.test(system) ? 'plan' : /You planned a swarm/.test(system) ? 'follow' : /You are one agent in a swarm/.test(system) ? 'worker'
        : /You check the work of a swarm/.test(system) ? 'check' : /A swarm of agents just worked/.test(system) ? 'summary' : /title/i.test(system) ? 'title' : 'other';
      const marker = (/WORKER-([A-Z]+)/.exec(users.join('\n')) || [])[1] || '';
      const call = { at: Date.now() - t0, role, marker, step: tools.length, tools: (body.tools || []).map((t) => t.function && t.function.name), users: users.map((u) => u.slice(0, 400)), system, lastTool: (tools[tools.length - 1] || '').slice(0, 300), toolTexts: tools.map((x) => x.slice(0, 300)) };
      st.calls.push(call);
      if (role === 'worker' && tools.length) (st.toolResults[marker] ||= []).push(tools[tools.length - 1]);
      log('gateway', role, marker, `step ${tools.length}`, call.lastTool ? `last tool result: ${call.lastTool.replace(/\s+/g, ' ').slice(0, 160)}` : '');

      let ended = false;
      if (role === 'worker') {
        st.workersNow += 1;
        st.maxWorkers = Math.max(st.maxWorkers, st.workersNow);
        res.on('close', () => {
          if (!ended) {
            ended = true;
            st.workersNow -= 1;
          }
        });
      }
      const model = body.model || 'exyle';
      const chunk = (delta, finish) => `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model, choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } } : {}) })}\n\n`;
      const say = (text) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(chunk({ role: 'assistant', content: text }, null));
        res.write(chunk({}, 'stop'));
        res.end('data: [DONE]\n\n');
      };
      const tool = (name, args) => toolCalls([[name, args]]);
      // Several tool calls in one model step (parallel tool calls): the engine runs them, and asks for them, together.
      function toolCalls(list) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const calls = list.map(([name, args], index) => ({ index, id: `call_${Math.random().toString(36).slice(2, 10)}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }));
        res.write(chunk({ role: 'assistant', tool_calls: calls }, null));
        res.write(chunk({}, 'tool_calls'));
        res.end('data: [DONE]\n\n');
      }

      if (role === 'follow') {
        const all = users.join('\n');
        if (/SWARM-RUN-8/.test(all) && /the index is not updated/.test(users[users.length - 1])) return say(`\`\`\`json\n${JSON.stringify({ tasks: [{ id: 'm', title: 'Update the index', brief: 'WORKER-N: write index.txt.', scope: ['index.txt'] }], replaces: [] })}\n\`\`\``);
        return say('{"tasks":[]}');
      }
      if (role === 'plan') {
        if (/SWARM-RUN-8/.test(users.join('\n'))) {
          return say(`\`\`\`json\n${JSON.stringify({ goal: 'One part, then what is left', tasks: [{ id: 'm', title: 'Part M', brief: 'WORKER-M: write m.txt.', scope: ['m.txt'] }], check: false })}\n\`\`\``);
        }
        if (/SWARM-RUN-1/.test(users.join('\n'))) {
          return say(`Plan:\n\`\`\`json\n${JSON.stringify({
            goal: 'Write the four notes files, one part each',
            tasks: [
              { id: 'a', title: 'Part A', brief: 'WORKER-A: write a.txt.', scope: ['a.txt', 'shared/'], deps: [], kind: 'edit' },
              { id: 'b', title: 'Part B', brief: 'WORKER-B: write b.txt.', scope: ['b.txt'], deps: [], kind: 'edit' },
              { id: 'c', title: 'Part C', brief: 'WORKER-C: run the check command, then write c.txt.', scope: ['c.txt'], deps: [], kind: 'edit' },
              { id: 'd', title: 'Part D', brief: 'WORKER-D: write d.txt after Part A.', scope: ['d.txt'], deps: ['a'], kind: 'edit' },
            ],
            check: true,
          })}\n\`\`\``);
        }
        if (/SWARM-RUN-4/.test(users.join('\n'))) {
          return say(`\`\`\`json\n${JSON.stringify({ goal: 'One part', tasks: [{ id: 'z', title: 'Part Z', brief: 'WORKER-Z: write z.txt.', scope: ['z.txt'] }], check: false })}\n\`\`\``);
        }
        if (/SWARM-RUN-5/.test(users.join('\n'))) {
          return say(`\`\`\`json\n${JSON.stringify({ goal: 'Parallel edits', tasks: [
            { id: 'p', title: 'Part P', brief: 'WORKER-P: write p1.txt and p2.txt.', scope: ['p1.txt', 'p2.txt'] },
            { id: 'q', title: 'Part Q', brief: 'WORKER-Q: write q.txt.', scope: ['q.txt'], deps: ['p'] },
          ], check: false })}\n\`\`\``);
        }
        if (/SWARM-RUN-6/.test(users.join('\n'))) {
          return say(`\`\`\`json\n${JSON.stringify({ goal: 'Look only', tasks: [{ id: 'r', title: 'Part R', brief: 'WORKER-R: look around.', scope: [], kind: 'research' }], check: false })}\n\`\`\``);
        }
        if (/SWARM-RUN-9/.test(users.join('\n'))) {
          return say(`\`\`\`json\n${JSON.stringify({ goal: 'Sign the book and note it down', tasks: [
            { id: 'one', title: 'Sign the book', brief: 'WORKER-BONE: sign the book.', kind: 'act', uses: ['browser'], scope: [] },
            { id: 'two', title: 'Look at the book', brief: 'WORKER-BTWO: open the book.', kind: 'act', uses: ['browser'], scope: [] },
            { id: 'note', title: 'Write the note', brief: 'WORKER-NOTE: write note.md.', kind: 'edit', scope: ['note.md'] },
          ], check: false })}\n\`\`\``);
        }
        const n = /SWARM-RUN-3/.test(users.join('\n')) ? 2 : /SWARM-RUN-7/.test(users.join('\n')) ? 5 : 4;
        return say(`\`\`\`json\n${JSON.stringify({ goal: 'Hang', tasks: Array.from({ length: n }, (_, i) => ({ id: `h${i + 1}`, title: `Hang ${i + 1}`, brief: `WORKER-HANG part ${i + 1}`, scope: [`h${i + 1}.txt`] })), check: true })}\n\`\`\``);
      }
      if (role === 'worker') {
        const step = tools.length;
        if (marker === 'HANG') {
          // Works for ever (a long model answer) until the engine hangs up.
          st.hanging += 1;
          st.hangStarted += 1;
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(chunk({ role: 'assistant', content: 'Thinking' }, null));
          const tick = setInterval(() => res.write(chunk({ content: '.' }, null)), 500);
          res.on('close', () => {
            clearInterval(tick);
            st.hanging -= 1;
            st.hangClosed += 1;
          });
          return;
        }
        if (step === 0 && (marker === 'A' || marker === 'B')) await sleep(1500); // A and B overlap
        if (marker === 'A') return step === 0 ? tool('write', { filePath: abs('a.txt'), content: 'A was here\n' }) : say('Changed: a.txt. Checked: it holds one line. Left: none.');
        if (marker === 'B') {
          if (step === 0) return tool('write', { filePath: abs('shared/b-wants.txt'), content: 'B should not write this\n' });
          if (step === 1) return tool('write', { filePath: abs('b.txt'), content: 'B was here\n' });
          return say(`Changed: b.txt. Checked: ok. Left: shared/b-wants.txt is Part A's.${/belongs to Part A/.test((st.toolResults.B || [])[0] || '') ? ' SAW-REFUSAL' : ''}`);
        }
        if (marker === 'C') {
          if (step === 0) return tool('bash', { command: 'echo swarm-c-ran', description: 'Print a line' });
          if (step === 1) return tool('write', { filePath: abs('c.txt'), content: 'C was here\n' });
          return say('Changed: c.txt. Checked: the command ran. Left: none.');
        }
        if (marker === 'Z') {
          if (step === 0) return tool('write', { filePath: abs('y.txt'), content: 'Z should not write this\n' });
          if (step === 1) return tool('write', { filePath: abs('z.txt'), content: 'Z was here\n' });
          if (step === 2) return tool('bash', { command: 'echo z-ran', description: 'Print a line' });
          return say('Changed: z.txt. Checked: the command ran. Left: y.txt is not mine.');
        }
        if (marker === 'D') return step === 0 ? tool('write', { filePath: abs('d.txt'), content: 'D was here, after A\n' }) : say('Changed: d.txt. Checked: ok. Left: none.');
        if (marker === 'P') {
          // One step, two writes at once: Part Q's file first (refused), then its own (allowed).
          if (step === 0) return toolCalls([['write', { filePath: abs('q.txt'), content: 'P should not write this\n' }], ['write', { filePath: abs('p1.txt'), content: 'P1 was here\n' }]]);
          if (step === 2) return tool('write', { filePath: abs('p2.txt'), content: 'P2 was here\n' });
          return say('Changed: p1.txt, p2.txt. Checked: ok. Left: q.txt is Part Q\'s.');
        }
        if (marker === 'Q') return step === 0 ? tool('write', { filePath: abs('q.txt'), content: 'Q was here\n' }) : say('Changed: q.txt. Checked: ok. Left: none.');
        if (marker === 'M') {
          if (step === 0) return tool('todowrite', { todos: [{ content: 'Write m.txt', status: 'in_progress', priority: 'high' }, { content: 'Report', status: 'pending', priority: 'low' }] });
          if (step === 1) {
            // A long think, in which the person's message arrives.
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write(chunk({ role: 'assistant', content: 'I will write the file now. ' }, null));
            res.write(chunk({ content: 'Two lines should do.' }, null));
            await until(async () => st.steered, 20000, 'the message').catch(() => null);
            res.write(chunk({ tool_calls: [{ index: 0, id: 'call_m1', type: 'function', function: { name: 'write', arguments: JSON.stringify({ filePath: abs('m.txt'), content: 'one\ntwo\n' }) } }] }, null));
            res.write(chunk({}, 'tool_calls'));
            return res.end('data: [DONE]\n\n');
          }
          return say('Changed: m.txt\nChecked: it holds two lines\nLeft: the index is not updated');
        }
        if (marker === 'N') return step === 0 ? tool('write', { filePath: abs('index.txt'), content: 'm.txt\n' }) : say('Changed: index.txt\nChecked: ok\nLeft: none.');
        const refOf = (word) => (new RegExp(`${word}[^\\n]*\\[ref=(\\w+)\\]`).exec(tools[tools.length - 1] || '') || [])[1] || 'none';
        const site = `http://${req.headers.host}`;
        if (marker === 'BONE') {
          if (step === 0) return tool('web_browser_navigate', { url: `${st.base}/form` });
          if (step === 1) return tool('web_browser_snapshot', {});
          if (step === 2) {
            st.button = refOf('button "Send it"');
            return tool('web_browser_type', { element: 'Name', target: refOf('textbox'), text: 'Swarm agent' });
          }
          if (step === 3) return tool('web_browser_click', { element: 'Send it', target: st.button });
          if (step === 4) return tool('web_browser_snapshot', {});
          return say(`Did: signed the book at ${site}/form.\nChecked: ${/Your entry is in the book/.test(tools[tools.length - 1]) ? 'the page says the entry is in the book' : 'NOT SEEN'}.\nLeft: none.`);
        }
        if (marker === 'BTWO') return step === 0 ? tool('web_browser_navigate', { url: `${st.base}/form` }) : say('Did: opened the book.\nChecked: it shows the form.\nLeft: none.');
        if (marker === 'NOTE') {
          const file = (/Files you may change: (\S+)/.exec(system) || [])[1] || 'nowhere.md';
          return step === 0 ? tool('write', { filePath: path.join(st.chats, file), content: 'The book is signed.\n' }) : say(`Did: wrote ${file}.\nChecked: ok.\nLeft: none.`);
        }
        if (marker === 'R') return step === 0 ? tool('bash', { command: 'echo read-only-ran', description: 'Print a line' }) : say('Changed: nothing. Checked: looked around. Left: none.');
        return say('Changed: nothing. Checked: nothing. Left: no marker.');
      }
      if (role === 'check') return say('Checked: a.txt, b.txt, c.txt, d.txt. Fixed: nothing. Left: none.');
      if (role === 'summary') return say(`SWARM-SUMMARY-OK: the four parts are done.${/<swarm-reports>/.test(users.join('\n')) ? ' (reports seen)' : ''}`);
      return say('Swarm run');
    });
  });
  return { server, st };
}

async function listenOn(server, ports) {
  for (const port of ports) {
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      return port;
    } catch {}
  }
  throw new Error('No free port in 8951-8959.');
}

// ---------- the run ----------

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-swarm-run-'));
  const ws = path.join(root, 'project');
  const chats = path.join(root, 'chats');
  const userData = path.join(root, 'userData');
  for (const d of [ws, chats, userData]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(ws, 'README.md'), '# Swarm run\n');
  log('temp folder', root);

  const { server, st } = standIn(ws);
  const port = await listenOn(server, [8951, 8952, 8953, 8954, 8955, 8956, 8957, 8958, 8959]);
  const base = `http://127.0.0.1:${port}`;
  log('stand-in gateway on', base);
  Object.assign(st, { base, chats });

  const engine = new Engine({ dataDir: path.join(userData, 'engine') });
  // What the swarm's model calls carry through the gate (main's forwarder reads x-opencode-session-id).
  const gateSaw = [];
  const acquire = engine.gate.acquire.bind(engine.gate);
  engine.gate.acquire = (sid, o) => {
    gateSaw.push(String(sid || ''));
    return acquire(sid, o);
  };
  const handlers = new Map();
  const quit = [];
  const updates = [];
  const asked = [];
  let ipc = null;
  try {
    await engine.start({ workspace: ws, chatsDir: chats, gatewayURL: `${base}/v1`, apiKey: 'sk-swarm-run', control: 'ask', trusted: [], catalog: [] });
    check('engine started', engine.status === 'ready', engine.lastError);
    // Permission replies the controller sends.
    const replies = [];
    const request = engine.request.bind(engine);
    engine.request = (method, p, body, query) => {
      if (/^\/permission\/.+\/reply$/.test(p)) replies.push({ p, body });
      return request(method, p, body, query);
    };
    ipc = registerSwarm({
      app: { getPath: () => userData, on: (ev, fn) => ev === 'before-quit' && quit.push(fn) },
      ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
      engine,
      settings: { get: (k) => ({ control: 'ask', agent: 'build', model: 'exyle' })[k], apiKey: () => 'sk-swarm-run' },
      send: (channel, payload) => updates.push({ channel, at: Date.now(), phase: payload.snapshot.phase }),
      checkpoints: new Checkpoints({ dataDir: path.join(userData, 'engine') }),
      gateway: async (method, p) => (await fetch(`${base}/v1${p}`, { method })).json(),
      dirFor: (where) => (where === 'chat' ? chats : ws),
      project: () => ws,
      chatsDir: () => chats,
    });
    const call = (name, ...args) => handlers.get(name)({ sender: null }, ...args);
    engine.on('event', (ev) => {
      if (ev.type === 'permission.asked') asked.push({ sessionID: ev.properties.sessionID, permission: ev.properties.permission, patterns: ev.properties.patterns, hidden: ipc.hides(ev) });
    });

    if (process.env.SWARM_ONLY !== 'act') {
    // ---------- swarm 1: Ask first, 4 parts, at most 2 at once ----------
    const task = await engine.request('POST', '/session', { title: 'swarm run' });
    const first = await call('swarm:start', { sessionId: task.id, text: 'SWARM-RUN-1: write the four notes files, one per part.', where: 'project', approval: 'ask', limits: { maxAgents: 8, atOnce: 2, check: true, tokenCap: 2000000 } });
    log('swarm 1 started', first.id, first.phase);
    await sleep(400);
    const early = await engine.request('GET', `/session/${task.id}/message`);
    check('noReply: the message is in the task, with no answer of its own', early.length === 1 && early[0].info.role === 'user' && /SWARM-RUN-1/.test(early[0].parts.map((p) => p.text || '').join('')), early.map((m) => m.info.role));
    log('engine fact: a stored text part keeps its metadata:', (early[0].parts[0].metadata || {}).swarm === first.id, early[0].parts[0].metadata || null);

    const review = await until(async () => {
      const s = await call('swarm:get', first.id);
      return s.phase === 'review' || s.phase === 'failed' ? s : null;
    }, 60000, 'review');
    const workers = review.agents.filter((a) => a.role === 'worker');
    check('the planner\'s JSON was parsed into the plan', review.phase === 'review' && workers.map((a) => a.id).join() === 'a,b,c,d' && workers[3].deps.join() === 'a' && workers[0].scope.join() === 'a.txt,shared', workers.map((a) => `${a.id}:${a.scope.join('|')}:${a.deps.join('|')}`));
    check('"Ask first": no worker before the yes', !st.calls.some((c) => c.role === 'worker'));
    const lead = review.agents.find((a) => a.id === 'lead');
    const leadInfo = await engine.request('GET', `/session/${lead.sessionId}`);
    check('the planner is a child session of the task, with the swarm-plan agent tools only', leadInfo.parentID === task.id && st.calls.filter((c) => c.role === 'plan').every((c) => c.tools.length && !c.tools.some((n) => ['edit', 'write', 'bash', 'task', 'apply_patch', 'webfetch', 'question'].includes(n) || /^(web_|computer_|sbt_|media_)/.test(n))), { parentID: leadInfo.parentID, tools: (st.calls.find((c) => c.role === 'plan') || {}).tools });

    await call('swarm:approve', first.id);
    let maxBusy = 0;
    let answered = null;
    let listed = null;
    let snap = null;
    const busyLog = [];
    snap = await until(async () => {
      const s = await call('swarm:get', first.id);
      const status = await engine.request('GET', '/session/status');
      const busyWorkers = s.agents.filter((a) => a.role === 'worker' && a.sessionId && status[a.sessionId] && status[a.sessionId].type !== 'idle').map((a) => a.id);
      if (busyWorkers.length) busyLog.push(busyWorkers.join(''));
      maxBusy = Math.max(maxBusy, busyWorkers.length);
      const c = s.agents.find((a) => a.id === 'c');
      if (!answered && c && c.status === 'waiting' && c.permission) {
        answered = c.permission;
        // What the window and phones would list now (main's engineCall filters GET /permission through ipc.shown).
        const open = (await engine.request('GET', '/permission')) || [];
        listed = { open: open.map((r) => `${r.permission}:${r.sessionID === c.sessionId ? 'C' : r.sessionID}`), had: open.some((r) => r.id === c.permission.id), shown: ipc.shown(open).map((r) => r.id) };
        log('C asks the person:', c.permission.title, '-> once', 'GET /permission', listed);
        await call('swarm:answer', first.id, c.permission.id, 'once');
      }
      return ['done', 'stopped', 'failed'].includes(s.phase) ? s : null;
    }, 180000, 'swarm 1 to end');
    log('swarm 1 ended', snap.phase, snap.error || '', 'busy samples', [...new Set(busyLog)].join(' '));
    for (const a of snap.agents) log('  agent', a.id, a.role, a.status, `tokens ${a.tokens}`, a.files.length ? `files ${a.files.join(',')}` : '', a.outside.length ? `refused ${a.outside.join(',')}` : '', a.error || '', (a.report || '').replace(/\s+/g, ' ').slice(0, 120));
    check('swarm 1 is done', snap.phase === 'done', snap.error);
    const child = await Promise.all(snap.agents.filter((a) => a.role !== 'summary' && a.sessionId).map((a) => engine.request('GET', `/session/${a.sessionId}`)));
    check('every agent ran in a child session of the task', child.length === 6 && child.every((x) => x.parentID === task.id), child.map((x) => x.parentID === task.id));
    check('workers ran at the same time, never more than atOnce (2)', st.maxWorkers === 2 && maxBusy <= 2 && maxBusy >= 2, { gatewayMax: st.maxWorkers, sessionsBusyMax: maxBusy });
    const A = snap.agents.find((a) => a.id === 'a');
    const D = snap.agents.find((a) => a.id === 'd');
    check('D waited for A (dependency order)', D.startedAt >= A.endedAt, { aEnded: A.endedAt, dStarted: D.startedAt });
    const read = (rel) => (fs.existsSync(path.join(ws, rel)) ? fs.readFileSync(path.join(ws, rel), 'utf8') : null);
    check('in-scope edits were allowed', read('a.txt') === 'A was here\n' && read('b.txt') === 'B was here\n' && read('c.txt') === 'C was here\n' && /after A/.test(read('d.txt') || ''), ['a.txt', 'b.txt', 'c.txt', 'd.txt'].map(read));
    const B = snap.agents.find((a) => a.id === 'b');
    check('the out-of-scope edit was refused, with the note reaching the agent', read('shared/b-wants.txt') === null && B.outside.includes('shared/b-wants.txt') && /belongs to Part A/.test((st.toolResults.B || [])[0] || '') && /SAW-REFUSAL/.test(B.report), { outside: B.outside, toolResult: ((st.toolResults.B || [])[0] || '').slice(0, 200) });
    check('the command reached the controller, was shown as waiting and answered; it ran', answered && answered.permission === 'bash' && /swarm-c-ran/.test(answered.command) && /swarm-c-ran/.test((st.toolResults.C || [])[0] || ''), { answered, result: ((st.toolResults.C || [])[0] || '').slice(0, 120) });
    const workerSids = snap.agents.filter((a) => a.role === 'worker').map((a) => a.sessionId);
    check('nor does it list them: GET /permission has the open command, shown() drops it', listed && listed.had && listed.shown.length === 0, listed);
    check('the window never got the workers\' permission requests (the controller answers them)', asked.filter((x) => workerSids.includes(x.sessionID)).length >= 5 && asked.filter((x) => workerSids.includes(x.sessionID)).every((x) => x.hidden), asked.map((x) => `${x.permission}:${x.hidden}`));
    check('never "always"', replies.length >= 5 && replies.every((r) => r.body.reply !== 'always'), replies.map((r) => r.body.reply + (r.body.message ? `(${r.body.message.slice(0, 40)})` : '')));
    check('the swarm\'s model calls carry their session id to the gate', workerSids.every((x) => gateSaw.includes(x)) && workerSids.every((x) => engine.gate.swarm.has(x)) && gateSaw.includes(snap.agents.find((a) => a.id === 'lead').sessionId), { seen: gateSaw.length });
    const C = snap.agents.find((a) => a.id === 'check');
    check('the check ran after the workers, with their reports', C.status === 'done' && st.calls.some((c) => c.role === 'check' && /Part "Part A" \(done\)/.test(c.users.join(''))), C.status);
    const msgs = await engine.request('GET', `/session/${task.id}/message`);
    const lastText = msgs.filter((m) => m.info.role === 'assistant').map((m) => m.parts.filter((p) => p.type === 'text').map((p) => p.text).join('')).pop() || '';
    const hiddenMsg = msgs.find((m) => m.info.role === 'user' && m.parts.some((p) => p.synthetic));
    check('the summary landed in the task, after a hidden (synthetic) message the model did read', /SWARM-SUMMARY-OK/.test(lastText) && /reports seen/.test(lastText) && hiddenMsg && msgs.filter((m) => m.info.role === 'assistant').length === 1, { lastText, roles: msgs.map((m) => `${m.info.role}${m.parts.some((p) => p.synthetic) ? '(synthetic)' : ''}`) });
    log('engine fact: the synthetic part is stored with synthetic and metadata:', hiddenMsg ? { synthetic: hiddenMsg.parts[0].synthetic, metadata: hiddenMsg.parts[0].metadata || null } : null);
    check('summary snapshot', snap.agents.find((a) => a.id === 'summary').status === 'done' && /SWARM-SUMMARY-OK/.test(snap.agents.find((a) => a.id === 'summary').report));
    check('tokens were counted from the engine\'s messages', snap.tokens.total > 0 && snap.agents.filter((a) => a.role === 'worker').every((a) => a.tokens > 0), snap.tokens);
    const gaps = updates.slice(1).map((u, i) => u.at - updates[i].at);
    check('window updates: at most one per 100 ms', gaps.every((g) => g >= 90), { updates: updates.length, minGap: Math.min(...gaps) });
    const cp = new Checkpoints({ dataDir: path.join(userData, 'engine') });
    check('one checkpoint before the swarm (and one before its summary)', cp.ledger(ws, task.id).points.length === 2, cp.ledger(ws, task.id).points.length);

    // ---------- swarm 2: Stop all ----------
    const task2 = await engine.request('POST', '/session', { title: 'stop all' });
    const second = await call('swarm:start', { sessionId: task2.id, text: 'SWARM-RUN-2: work that never ends.', where: 'project', approval: 'auto', limits: { maxAgents: 4, atOnce: 3 } });
    await until(async () => st.hanging === 3, 90000, 'three hanging workers');
    const busyBefore = Object.entries(await engine.request('GET', '/session/status')).filter(([, v]) => v.type !== 'idle').map(([k]) => k);
    log('swarm 2: busy sessions before Stop all', busyBefore.length, 'gate', engine.gate.stats());
    const stopped = await call('swarm:stop', second.id);
    const after = await engine.request('GET', '/session/status');
    const busyAfter = Object.entries(after).filter(([, v]) => v.type !== 'idle');
    log('swarm 2 after Stop all', stopped.phase, stopped.reason, 'status', after, 'gate', engine.gate.stats());
    check('Stop all: every session aborted, nothing busy in GET /session/status', busyBefore.length === 3 && stopped.phase === 'stopped' && stopped.reason === 'stopped' && stopped.stuck.length === 0 && busyAfter.length === 0, { busyBefore: busyBefore.length, busyAfter });
    await until(async () => st.hanging === 0, 10000, 'the model calls to end');
    check('Stop all: the model calls were cut and the gate is empty', st.hangClosed === 3 && engine.gate.stats().inFlight === 0 && engine.gate.stats().queued === 0, engine.gate.stats());
    check('Stop all: the queued part never started', stopped.agents.find((a) => a.id === 'h4').status === 'skipped' && st.hangStarted === 3, stopped.agents.map((a) => `${a.id}:${a.status}`));
    await sleep(1500);
    check('Stop all: nothing started afterwards', st.hangStarted === 3 && (await call('swarm:get', second.id)).phase === 'stopped');

    // ---------- swarm 3: the app quits while it works ----------
    const task3 = await engine.request('POST', '/session', { title: 'quit' });
    const third = await call('swarm:start', { sessionId: task3.id, text: 'SWARM-RUN-3: more work that never ends.', where: 'project', approval: 'auto', limits: { atOnce: 2 } });
    await until(async () => st.hanging === 2, 90000, 'two hanging workers');
    for (const fn of quit) fn();
    const q = await call('swarm:get', third.id);
    check('quit: a working swarm is marked stopped (app closed)', q.phase === 'stopped' && q.reason === 'app closed', `${q.phase} ${q.reason}`);
    const files = fs.readdirSync(path.join(userData, 'swarms')).filter((n) => n.endsWith('.json'));
    const saved = files.map((n) => JSON.parse(fs.readFileSync(path.join(userData, 'swarms', n), 'utf8')).snapshot);
    check('every swarm was saved with its end', saved.length === 3 && saved.every((x) => ['done', 'stopped'].includes(x.phase)), saved.map((x) => `${x.phase}/${x.reason}`));
    await call('swarm:stop', third.id).catch(() => null);

    // ---------- swarm 4: "Don't ask" (the app's rules allow edits and commands outright) ----------
    await engine.start({ workspace: ws, chatsDir: chats, gatewayURL: `${base}/v1`, apiKey: 'sk-swarm-run', control: 'always', trusted: [], catalog: [] });
    check('engine restarted in "Don\'t ask"', engine.status === 'ready', engine.lastError);
    const task4 = await engine.request('POST', '/session', { title: 'dont ask' });
    const askedBefore = asked.length;
    const fourth = await call('swarm:start', { sessionId: task4.id, text: 'SWARM-RUN-4: one part.', where: 'project', approval: 'auto', limits: { atOnce: 1 } });
    const snap4 = await until(async () => {
      const x = await call('swarm:get', fourth.id);
      return ['done', 'stopped', 'failed'].includes(x.phase) ? x : null;
    }, 120000, 'swarm 4 to end');
    const Z = snap4.agents.find((a) => a.id === 'z');
    const zAsked = asked.slice(askedBefore).filter((x) => x.sessionID === Z.sessionId);
    log('swarm 4', snap4.phase, 'Z asked', zAsked.map((x) => `${x.permission}:${(x.patterns || []).join(',')}`), 'tool results', (st.toolResults.Z || []).map((x) => x.replace(/\s+/g, ' ').slice(0, 90)));
    check('"Don\'t ask": worker edits still come to the controller (the session rule beats the mode); out of scope refused, its own allowed', snap4.phase === 'done' && read('y.txt') === null && read('z.txt') === 'Z was here\n' && zAsked.filter((x) => x.permission === 'edit').length === 2 && Z.outside.includes('y.txt'), { outside: Z.outside, edits: zAsked.length });
    check('"Don\'t ask": the worker\'s command ran without a question', !zAsked.some((x) => x.permission === 'bash') && (st.toolResults.Z || []).some((x) => /z-ran/.test(x)));

    // ---------- swarm 5 (review): two edits in one model step, the refused one asked first ----------
    const task5 = await engine.request('POST', '/session', { title: 'parallel edits' });
    const fifth = await call('swarm:start', { sessionId: task5.id, text: 'SWARM-RUN-5: two parts.', where: 'project', approval: 'auto', limits: { atOnce: 2 } });
    const snap5 = await until(async () => {
      const x = await call('swarm:get', fifth.id);
      return ['done', 'stopped', 'failed'].includes(x.phase) ? x : null;
    }, 120000, 'swarm 5 to end');
    const P = snap5.agents.find((a) => a.id === 'p');
    const pStep2 = st.calls.find((c) => c.role === 'worker' && c.marker === 'P' && c.step === 2) || { toolTexts: [] };
    log('swarm 5', snap5.phase, 'P', P.status, 'files', P.files, 'outside', P.outside, 'step-2 tool results', pStep2.toolTexts.map((x) => x.replace(/\s+/g, ' ').slice(0, 100)));
    check('parallel edits: the step\'s own edit was written although the other file was refused in the same step', snap5.phase === 'done' && read('p1.txt') === 'P1 was here\n' && read('p2.txt') === 'P2 was here\n' && read('q.txt') === 'Q was here\n' && P.outside.includes('q.txt') && pStep2.toolTexts.some((x) => /belongs to Part Q/.test(x)), { p1: read('p1.txt'), p2: read('p2.txt'), q: read('q.txt'), outside: P.outside });

    // ---------- swarm 6 (review): a read-only swarm (Plan mode) under "Don't ask" runs no commands ----------
    const task6 = await engine.request('POST', '/session', { title: 'read only' }, { directory: chats });
    const sixth = await call('swarm:start', { sessionId: task6.id, text: 'SWARM-RUN-6: look around only.', where: 'chat', agent: 'plan', approval: 'auto', limits: { atOnce: 1 } });
    check('a swarm in Plan mode is read only', sixth.approval === 'read', sixth.approval);
    const snap6 = await until(async () => {
      const x = await call('swarm:get', sixth.id);
      return ['done', 'stopped', 'failed'].includes(x.phase) ? x : null;
    }, 120000, 'swarm 6 to end');
    const rCalls = st.calls.filter((c) => c.role === 'worker' && c.marker === 'R');
    log('swarm 6', snap6.phase, 'R tools offered', rCalls.map((c) => c.tools.filter((n) => ['bash', 'edit', 'write', 'apply_patch'].includes(n))), 'R tool results', (st.toolResults.R || []).map((x) => x.replace(/\s+/g, ' ').slice(0, 120)));
    check('read only under "Don\'t ask": no command ran, and neither commands nor edits were offered', snap6.phase !== 'failed' && rCalls.length >= 1 && rCalls.every((c) => !c.tools.some((n) => ['bash', 'edit', 'write', 'apply_patch'].includes(n))) && !(st.toolResults.R || []).some((x) => /read-only-ran/.test(x)), { phase: snap6.phase, calls: rCalls.length });

    // ---------- swarm 7 (review): five agents at work, and the person's own task still gets a model call at once ----------
    const hangBefore = st.hangStarted;
    const task7 = await engine.request('POST', '/session', { title: 'five at once' });
    const seventh = await call('swarm:start', { sessionId: task7.id, text: 'SWARM-RUN-7: five parts that never end.', where: 'project', approval: 'auto', limits: { atOnce: 5 } });
    await until(async () => st.hanging === 4 && engine.gate.stats().queued >= 1, 90000, 'four swarm calls in flight and the fifth waiting at the gate');
    const g7 = engine.gate.stats();
    log('swarm 7: gate', g7);
    check('the swarm holds at most four of the five slots', g7.swarmInFlight === 4 && g7.inFlight === 4 && st.hangStarted - hangBefore === 4, g7);
    const mine = await engine.request('POST', '/session', { title: 'my own task' });
    const askedAt = Date.now();
    await engine.request('POST', `/session/${mine.id}/prompt_async`, { model: { providerID: 'exyle', modelID: 'exyle' }, agent: 'build', parts: [{ type: 'text', text: 'PERSON-CALL: hello' }] });
    const reached = await until(async () => st.calls.find((c) => c.users.some((u) => /PERSON-CALL/.test(u))), 15000, 'the person\'s call at the gateway').catch(() => null);
    check('the person\'s own call went out at once while the swarm worked', Boolean(reached) && st.hanging === 4, { waitedMs: reached ? Date.now() - askedAt : null, gate: engine.gate.stats() });
    await until(async () => !Object.keys(await engine.request('GET', '/session/status')).includes(mine.id), 30000, 'the person\'s turn to end').catch(() => null);
    const stopped7 = await call('swarm:stop', seventh.id);
    await until(async () => st.hanging === 0, 10000, 'the swarm\'s model calls to end').catch(() => null);
    const busy7 = Object.entries(await engine.request('GET', '/session/status')).filter(([, v]) => v.type !== 'idle');
    check('Stop all with a call waiting at the gate: nothing busy, the gate empty', stopped7.phase === 'stopped' && stopped7.stuck.length === 0 && busy7.length === 0 && engine.gate.stats().inFlight === 0 && engine.gate.stats().queued === 0, { stuck: stopped7.stuck, busy: busy7, gate: engine.gate.stats() });

    // ---------- swarm 8: a message to an agent at work, what the viewer is told, and a follow-up part ----------
    const task8 = await engine.request('POST', '/session', { title: 'follow-ups' });
    const eighth = await call('swarm:start', { sessionId: task8.id, text: 'SWARM-RUN-8: one part and what is left.', where: 'project', approval: 'auto', limits: { atOnce: 2 } });
    const mid = await until(async () => {
      const x = (await call('swarm:get', eighth.id)).agents.find((a) => a.id === 'm');
      return x && x.todo.length && /Two lines/.test(x.say) ? x : null;
    }, 15000, 'part M to speak');
    check('live: the agent\'s to-do list and last words are in the snapshot while it works', mid.todo[0].text === 'Write m.txt' && mid.todo[0].status === 'in_progress' && mid.say === 'I will write the file now. Two lines should do.', { todo: mid.todo, say: mid.say });
    await call('swarm:tell', eighth.id, 'm', 'STEER: keep it to two lines.');
    st.steered = true;
    const snap8 = await until(async () => {
      const x = await call('swarm:get', eighth.id);
      return ['done', 'stopped', 'failed'].includes(x.phase) ? x : null;
    }, 90000, 'swarm 8 to end');
    const mCalls = st.calls.filter((c) => c.role === 'worker' && c.marker === 'M');
    const heard = mCalls.find((c) => c.users.some((u) => /STEER: keep it/.test(u)));
    check('a message to an agent at work reaches its next model call, in the same turn, under the same prompt', mCalls.length === 3 && heard === mCalls[2] && heard.step === 2 && heard.system === mCalls[0].system && heard.tools.join() === mCalls[0].tools.join(), mCalls.map((c) => ({ step: c.step, users: c.users.length, role: c.role })));
    const M = snap8.agents.find((a) => a.id === 'm');
    const N = snap8.agents.find((a) => a.role === 'worker' && a.round === 1);
    check('lines changed and kinds of steps, from the engine\'s own events', M.changes.length === 1 && M.changes[0].file === 'm.txt' && M.changes[0].add === 2 && M.calls.edit === 1 && M.context > 0, { changes: M.changes, calls: M.calls, context: M.context });
    check('follow-up: the lead read "Left" and added one part, which ran', snap8.phase === 'done' && snap8.round === 1 && N && N.id !== 'm' && N.status === 'done' && read('index.txt') === 'm.txt\n' && snap8.agents.filter((a) => a.role === 'worker').length === 2, snap8.agents.map((a) => `${a.id}:${a.status}:${a.round}`));
    check('the lead\'s second look runs in its own session, without tools that change anything', st.calls.filter((c) => c.role === 'follow').length >= 1 && st.calls.filter((c) => c.role === 'follow').every((c) => !c.tools.some((n) => ['edit', 'write', 'bash', 'task', 'apply_patch'].includes(n))), st.calls.filter((c) => c.role === 'follow').length);
    }

    // ---------- swarm 9: a swarm started in a chat does things: a real browser, one part at a time, and files of its own ----------
    const task9 = await engine.request('POST', '/session', { title: 'do it' }, { directory: chats });
    const ninth = await call('swarm:start', { sessionId: task9.id, text: 'SWARM-RUN-9: sign the book and note it down.', where: 'chat', agent: 'chat', approval: 'auto', limits: { atOnce: 3 } });
    check('a swarm in a chat follows the approval setting', ninth.approval === 'auto', ninth.approval);
    const snap9 = await until(async () => {
      const x = await call('swarm:get', ninth.id);
      return ['done', 'stopped', 'failed'].includes(x.phase) ? x : null;
    }, 90000, 'swarm 9 to end');
    const by = (id) => snap9.agents.find((a) => a.id === id);
    const [one, two, note] = [by('one'), by('two'), by('note')];
    const nine = (m) => st.calls.filter((c) => c.role === 'worker' && c.marker === m);
    const has = (c, re) => c.tools.some((n) => re.test(n));
    log('swarm 9', snap9.phase, 'sent', st.sent, 'one', one.status, one.report, one.activity.map((x) => x.text), 'BONE results', (st.toolResults.BONE || []).map((x) => x.replace(/\s+/g, ' ').slice(0, 160)));
    check('an agent filled in a form in a real browser and sent it, and saw that it worked', snap9.phase === 'done' && st.sent.join() === 'who=Swarm+agent' && /the entry is in the book/.test(one.report), { sent: st.sent, report: one.report });
    check('only the parts that were given the browser are offered it, and nobody the mouse, a page script of its own, or tools past the file split', nine('BONE').every((c) => has(c, /^web_browser_click$/)) && nine('NOTE').every((c) => !has(c, /^web_browser_/) && has(c, /^write$/)) && ['BONE', 'NOTE'].every((m) => nine(m).every((c) => !has(c, /^computer_|run_code_unsafe|^sbt_desktop_|^sbt_github|^task$/))), nine('BONE')[0] && nine('BONE')[0].tools.length);
    check('every agent has the page reader and research', ['BONE', 'NOTE'].every((m) => nine(m).every((c) => has(c, /^sbt_fetch_or_scrape$/) && has(c, /^sbt_deep_research$/))));
    check('one part at a time holds the browser; the part that does not need it ran meanwhile', two.startedAt >= one.endedAt && note.startedAt < one.endedAt, { one: [one.startedAt, one.endedAt], two: two.startedAt, note: note.startedAt });
    check('the steps are told in words, without what was typed', one.activity.some((x) => x.text === 'Clicked Send it') && one.calls.act === 3 && !JSON.stringify(one.activity).includes('Swarm agent'), one.calls);
    const home = path.join(chats, `swarm-${ninth.id.replace('swm_', '')}`);
    check('a chat\'s swarm keeps its files in a folder of its own, and its answer is told where', fs.existsSync(path.join(home, 'note.md')) && note.files.join() === `${path.basename(home)}/note.md` && st.calls.some((c) => c.role === 'summary' && c.users.some((u) => u.includes(path.basename(home)))), note.files);
  } catch (e) {
    check('run finished without an error', false, `${e.stack || e}`);
    log('engine log tail', engine.log.join('').slice(-3000));
  } finally {
    await engine.stop().catch(() => {});
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  const failed = checks.filter((c) => !c.ok);
  log(`RESULT ${checks.length - failed.length}/${checks.length} checks passed`, failed.length ? `failed: ${failed.map((c) => c.name).join(' | ')}` : '');
  log('gateway calls by role', st.calls.reduce((m, c) => ({ ...m, [c.role]: (m[c.role] || 0) + 1 }), {}));
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((e) => {
  log('crashed', `${e.stack || e}`);
  process.exitCode = 1;
});
