'use strict';

// One app: the models exyle lists by name in the Model menu, the Chat / Code / Plan modes, pictures for a model that
// reads them, and steering (a message sent while a task works), with the real engine against a stand-in gateway.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Engine } = require('../src/main/engine');
const { engineConfig, CHAT_AGENT } = require('../src/main/engine-config');
const { Settings, RETIRED } = require('../src/main/settings');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CATALOG = [
  { id: 'pic-model', name: 'Pic Model', images: true, needsPlan: false, price: { input: 0.3, cached_input: 0.03, output: 1.2 } },
  { id: 'text-model', name: 'Text Model', images: false, needsPlan: true, price: { input: 2.7, cached_input: 0.42, output: 5.4 } },
];

test('settings: the retired developer mode is wiped from the file, its key included; the window cannot write the model list', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-models-settings-'));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ developer: true, devBaseURL: 'https://x.test/v1', devModels: 'a', devKeyEnc: 'c2VjcmV0', devImages: true, workspace: 'C:\\w', gatewayURL: '' }));
  const s = new Settings({ dir });
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  for (const k of RETIRED) assert.ok(!(k in saved), k);
  assert.equal(saved.workspace, 'C:\\w', 'everything else is kept');
  assert.equal(saved.gatewayURL, 'https://exyle.ai/v1', 'a blank server address is exyle\'s own');
  assert.equal(s.get('agent'), 'build');
  assert.equal(s.get('model'), 'deepseek-v4.1-flash-abliterated', 'DeepSeek V4.1 Flash is the first choice, also for a settings file from before');
  s.set({ model: 'exyle' });
  assert.equal(new Settings({ dir }).get('model'), 'exyle', 'and once changed, the choice is kept');
  s.set({ agent: 'chat', model: 'pic-model', catalog: [{ id: 'sneaky' }] });
  assert.equal(s.get('agent'), 'chat');
  assert.equal(s.get('model'), 'pic-model');
  assert.deepEqual(s.catalog(), [], 'only the main process sets the list');
  s.set({ agent: 'rm -rf', model: 'bad name!' });
  assert.equal(s.get('agent'), 'build');
  assert.equal(s.get('model'), 'deepseek-v4.1-flash-abliterated');
  s.setCatalog(CATALOG);
  assert.deepEqual(s.public().catalog.map((m) => m.id), ['pic-model', 'text-model']);
});

test('engine settings: every listed model is an exyle model; one that reads pictures takes them; Chat has only the web, pictures and video', () => {
  const cfg = engineConfig({ gatewayURL: 'http://127.0.0.1:9/v1', browser: false, computer: false, catalog: [...CATALOG, { id: 'bad id!' }, { id: 'exyle', name: 'not this' }] });
  assert.deepEqual(cfg.enabled_providers, ['exyle'], 'exyle is still the only provider');
  const models = cfg.provider.exyle.models;
  assert.deepEqual(Object.keys(models), ['exyle', 'exyle-open', 'pic-model', 'text-model']);
  assert.equal(models.exyle.name, 'exyle', 'a listed name never replaces one of exyle\'s own');
  assert.deepEqual(models['pic-model'].modalities, { input: ['text', 'image'], output: ['text'] });
  assert.equal(models['pic-model'].attachment, true);
  assert.equal(models['text-model'].modalities, undefined);
  assert.deepEqual(models['text-model'].cost, { input: 2.7, output: 5.4, cache_read: 0.42 });
  assert.deepEqual(Object.keys(cfg.agent), ['chat', 'debug', 'loop', 'swarm-plan', 'swarm-worker', 'swarm-check'], 'Chat, Debug, Loop, and Swarm\'s hidden agents');
  assert.deepEqual(cfg.agent.chat, CHAT_AGENT);
  assert.equal(CHAT_AGENT.permission['*'], 'deny', 'Chat: every other tool is denied');
  assert.deepEqual(CHAT_AGENT.permission.skill, { '*': 'allow', 'customize-opencode': 'deny' }, 'Chat: skills are instructions only');
  for (const [k, v] of Object.entries({ search_web: 'allow', webfetch: 'allow', media_create_image: 'allow', media_make_video: 'allow', sbt_web_search: 'allow', sbt_fetch_url: 'allow' })) assert.equal(CHAT_AGENT.permission[k], v, k);
  assert.equal(CHAT_AGENT.permission.sbt_desktop_write, undefined, 'Chat does not write files');
  assert.equal(cfg.permission.search_web, 'allow', 'searching asks nothing');
  assert.equal(engineConfig({ gatewayURL: 'http://127.0.0.1:9/v1', control: 'off', browser: false, computer: false }).agent.chat.permission.search_web, 'deny', 'Read only keeps it off the web');
  assert.equal(cfg.mcp.search.environment.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(cfg.mcp.search.environment.EXYLE_KEY, undefined, 'search runs on this computer, no key involved');
  assert.equal(cfg.model, 'exyle/exyle');
  // "Don't ask": nothing is left to ask about, but a page's own code is still never run.
  const always = engineConfig({ gatewayURL: 'http://127.0.0.1:9/v1', control: 'always', computer: false, browserChannel: 'msedge', dataDir: os.tmpdir(), workspace: os.tmpdir() }).permission;
  assert.equal(Object.keys(always)[0], '*');
  for (const k of ['*', 'external_directory', 'doom_loop', 'edit', 'bash', 'webfetch', 'web_*', 'web_browser_click', 'sbt_*', 'sbt_desktop_read', 'sbt_web_search']) assert.equal(always[k], 'allow', k);
  assert.equal(always.web_browser_run_code_unsafe, 'deny');
  const ask = engineConfig({ gatewayURL: 'http://127.0.0.1:9/v1', control: 'ask', browser: false, computer: false }).permission;
  assert.equal(ask['*'], undefined, 'Ask first adds no catch-all');
  assert.equal(ask.bash, 'ask');
});

/** A stand-in for the gateway: OpenAI chat API, streaming; a message holding SLOW waits before its answer. */
function fakeGateway() {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/html/') {
        seen.push({ url: req.url, auth: '', body: { form: raw }, at: Date.now() });
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<div class="result results_links web-result "><h2 class="result__title"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.nba.com%2Fgames">NBA-RESULT-6060 tonight</a></h2><a class="result__snippet" href="#">Lakers at Celtics, 7:30 PM</a></div>');
        return;
      }
      let body = {};
      try { body = JSON.parse(raw); } catch {}
      seen.push({ url: req.url, auth: req.headers.authorization || '', body, at: Date.now() });
      const text = JSON.stringify(body.messages || []);
      const last = (body.messages || []).filter((m) => m.role === 'user').map((m) => JSON.stringify(m.content)).pop() || '';
      // Titles and the like are answered at once; only the task's own step waits.
      if (/SLOW-TASK/.test(last) && !/STEER-7731/.test(text) && Array.isArray(body.tools) && body.tools.length) await sleep(4000);
      // TOOL-OUTSIDE: the model runs a command that writes outside the working folder, then says it is done.
      const toolDone = (body.messages || []).some((m) => m.role === 'tool');
      if (/SEARCH-TASK/.test(text) && !toolDone && Array.isArray(body.tools) && body.tools.some((t) => t.function.name === 'search_web')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const call = { index: 0, id: 'call_s', type: 'function', function: { name: 'search_web', arguments: JSON.stringify({ query: 'nba games today', recency: 'day' }) } };
        res.write(`data: ${JSON.stringify({ id: 'c3', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [call] }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'c3', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      if (/TOOL-OUTSIDE/.test(text) && !toolDone && Array.isArray(body.tools) && body.tools.length) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const call = { index: 0, id: 'call_1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: `echo ok > "${server.outside.replace(/\\/g, '/')}"`, description: 'Write a file outside the folder' }) } };
        res.write(`data: ${JSON.stringify({ id: 'c2', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [call] }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'c2', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      const answer = /SEARCH-TASK/.test(text) ? 'Searched.' : /TOOL-OUTSIDE/.test(text) ? 'Wrote it.' : /STEER-7731/.test(last) ? 'Steered: changing course.' : /SLOW-TASK/.test(last) ? 'Slow part done.' : 'Hello from the gateway.';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta, finish) => `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } } : {}) })}\n\n`;
      res.write(chunk({ role: 'assistant', content: answer }, null));
      res.write(chunk({}, 'stop'));
      res.end('data: [DONE]\n\n');
    });
  });
  return { server, seen };
}

async function answers(engine, sid) {
  const msgs = await engine.request('GET', `/session/${sid}/message`);
  return msgs.filter((m) => m.info.role === 'assistant').map((m) => m.parts.filter((p) => p.type === 'text').map((p) => p.text).join('')).join('\n');
}

async function waitFor(fn, tries = 120) {
  for (let i = 0; i < tries; i++) {
    const v = await fn();
    if (v) return v;
    await sleep(500);
  }
  return null;
}

test('the real engine: a listed model answers as itself through exyle, with the picture; Chat has only the web, pictures and video; a message mid-task steers it', { timeout: 300000 }, async () => {
  const { server, seen } = fakeGateway();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-models-engine-'));
  const workspace = path.join(root, 'project');
  fs.mkdirSync(workspace, { recursive: true });
  // A 1x1 PNG, as a pasted picture is saved.
  const png = path.join(root, 'pasted.png');
  fs.writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  server.outside = path.join(root, 'outside.txt');
  process.env.EXYLE_SEARCH_ENDPOINT = `http://127.0.0.1:${server.address().port}/html/`;
  const engine = new Engine({ dataDir: path.join(root, 'data') });
  const chats = () => seen.filter((s) => s.url === '/v1/chat/completions');
  try {
    await engine.start({ workspace, gatewayURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'sk-acct-5150', control: 'always', trusted: [], catalog: CATALOG });
    await waitFor(() => engine.status === 'ready');
    assert.equal(engine.status, 'ready', engine.lastError || engine.log.join('').slice(-2000));

    // Code mode, a listed model that reads pictures, and a picture.
    const s1 = await engine.request('POST', '/session', { title: 'models' });
    await engine.request('POST', `/session/${s1.id}/prompt_async`, {
      model: { providerID: 'exyle', modelID: 'pic-model' }, agent: 'build',
      parts: [{ type: 'text', text: 'PICTURE-TASK what is this?' }, { type: 'file', mime: 'image/png', filename: 'pasted.png', url: `file:///${png.replace(/\\/g, '/')}` }],
    });
    assert.ok(await waitFor(async () => /Hello from the gateway/.test(await answers(engine, s1.id))), engine.log.join('').slice(-2000));
    const main = chats().map((c) => c.body).find((b) => JSON.stringify(b.messages).includes('PICTURE-TASK'));
    assert.ok(main, 'the task reached the gateway');
    assert.equal(main.model, 'pic-model', 'asked for by its own name');
    assert.ok(chats().every((c) => c.auth === 'Bearer sk-acct-5150'), 'with the account key, added by the forwarder');
    assert.match(JSON.stringify(main.messages), /"image_url".*data:image\/png;base64,iVBORw0KGgo/, 'the picture went with it');
    assert.ok(Array.isArray(main.tools) && main.tools.some((t) => t.function.name === 'bash'), 'Code has the tools');

    // Chat mode: talk only, so the model is offered no tools at all.
    const s2 = await engine.request('POST', '/session', { title: 'chat' });
    await engine.request('POST', `/session/${s2.id}/prompt_async`, { model: { providerID: 'exyle', modelID: 'text-model' }, agent: 'chat', parts: [{ type: 'text', text: 'CHAT-ONLY hello' }] });
    assert.ok(await waitFor(async () => /Hello from the gateway/.test(await answers(engine, s2.id))));
    const chat = chats().map((c) => c.body).find((b) => JSON.stringify(b.messages).includes('CHAT-ONLY'));
    assert.equal(chat.model, 'text-model');
    const chatTools = (chat.tools || []).map((t) => t.function.name);
    for (const n of ['media_create_image', 'media_make_video', 'search_web', 'webfetch', 'skill', 'sbt_web_search', 'sbt_fetch_url']) assert.ok(chatTools.includes(n), n);
    for (const t of chat.tools || []) { const p = CHAT_AGENT.permission[t.function.name]; assert.ok(p === 'allow' || (p && typeof p === 'object'), t.function.name + ' is allowed in Chat'); }
    assert.ok(!chatTools.some((n) => ['bash', 'edit', 'write', 'sbt_desktop_write', 'sbt_desktop_bash', 'sbt_desktop_read', 'sbt_browser_open'].includes(n)), 'Chat offers nothing that changes the computer or reads its files');

    // Steering: a second message while the first step is still running is read at the next step of the same task.
    const s3 = await engine.request('POST', '/session', { title: 'steer' });
    await engine.request('POST', `/session/${s3.id}/prompt_async`, { model: { providerID: 'exyle', modelID: 'pic-model' }, agent: 'build', parts: [{ type: 'text', text: 'SLOW-TASK do the long thing' }] });
    assert.ok(await waitFor(() => chats().some((c) => JSON.stringify(c.body.messages).includes('SLOW-TASK') && c.body.tools), 60), 'the slow step started');
    const status = await engine.request('GET', '/session/status');
    assert.equal((status[s3.id] || {}).type, 'busy', 'still working when the steer is sent');
    await engine.request('POST', `/session/${s3.id}/prompt_async`, { model: { providerID: 'exyle', modelID: 'pic-model' }, agent: 'build', parts: [{ type: 'text', text: 'STEER-7731 change course' }] });
    assert.ok(await waitFor(async () => /Steered: changing course/.test(await answers(engine, s3.id))), engine.log.join('').slice(-2000));
    const said = await answers(engine, s3.id);
    assert.match(said, /Slow part done/, 'the first step finished');
    const steered = chats().map((c) => JSON.stringify(c.body.messages)).find((m) => m.includes('STEER-7731'));
    assert.match(steered, /SLOW-TASK[\s\S]*STEER-7731/, 'the steer was read in the same conversation, after the task');

    // "Don't ask": a command that writes outside the working folder runs without a question.
    const s4 = await engine.request('POST', '/session', { title: 'outside' });
    await engine.request('POST', `/session/${s4.id}/prompt_async`, { model: { providerID: 'exyle', modelID: 'pic-model' }, agent: 'build', parts: [{ type: 'text', text: 'TOOL-OUTSIDE write the file' }] });
    const done = await waitFor(async () => /Wrote it/.test(await answers(engine, s4.id)) || (await engine.request('GET', '/permission')).length > 0, 90);
    const asked = await engine.request('GET', '/permission');
    assert.deepEqual(asked.map((p) => p.permission), [], 'nothing was asked');
    assert.ok(done && fs.existsSync(server.outside), 'the command ran');

    // Web search in Chat mode: the tool runs on this computer and its results go back to the model.
    const s5 = await engine.request('POST', '/session', { title: 'search' });
    await engine.request('POST', `/session/${s5.id}/prompt_async`, { model: { providerID: 'exyle', modelID: 'text-model' }, agent: 'chat', parts: [{ type: 'text', text: 'SEARCH-TASK what nba games are on today?' }] });
    assert.ok(await waitFor(async () => /Searched\./.test(await answers(engine, s5.id)), 90), engine.log.join('').slice(-2000));
    assert.ok(seen.some((x) => x.url === '/html/' && /q=nba\+games\+today/.test(x.body.form) && /df=d/.test(x.body.form)), 'the search page was asked from this computer');
    const after = chats().map((c) => JSON.stringify(c.body.messages)).find((m) => m.includes('SEARCH-TASK') && m.includes('"role":"tool"'));
    assert.match(after || '', /NBA-RESULT-6060[\s\S]*https:\/\/www\.nba\.com\/games/, 'the results reached the model');
  } finally {
    await engine.stop();
    server.close();
  }
});
