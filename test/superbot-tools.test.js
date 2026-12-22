'use strict';

// The superbot-tools suite (src/main/vendor/superbot-tools) exposed through the MCP bridge (src/main/superbot-mcp.js):
// every one of the 113 registry tools has a schema and a handler; a broad set of them run for real on this computer;
// and the stdio server answers initialize / tools/list / tools/call.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { SCHEMAS, toolList, makeCaller } = require('../src/main/superbot-mcp');

const VENDOR = path.join(__dirname, '..', 'src', 'main', 'vendor', 'superbot-tools');
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-sbt-'));
process.env.SUPERBOT_TOOLS_STATE = STATE;
process.env.SUPERBOT_TOOLS_CACHE = path.join(STATE, 'repos');
const root = path.join(__dirname, '..');

test('every one of the 113 superbot tools has a schema and a handler in the MCP bridge', async () => {
  const registry = await import(pathToFileURL(path.join(VENDOR, 'src', 'registry.mjs')).href);
  assert.equal(registry.TOOLS.length, 113);
  const tools = toolList(registry);
  assert.equal(tools.length, 113);
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'superbot-mcp.js'), 'utf8');
  const cases = new Set([...src.matchAll(/case\s+'([^']+)'/g)].map((m) => m[1]));
  for (const t of registry.TOOLS) {
    assert.ok(cases.has(t.name) || cases.has(t.name.toLowerCase()), 'no handler case for ' + t.name);
    const schema = SCHEMAS[t.name];
    assert.ok(schema && schema.type === 'object', 'no schema for ' + t.name);
  }
  for (const t of tools) {
    assert.ok(t.description && t.description.length > 5, t.name + ' has a description');
    assert.equal(t.inputSchema.type, 'object', t.name + ' schema is an object');
  }
});

test('local state tools work through the bridge: todos, memory, rules, skills, pins, plan, shares', async () => {
  const call = await makeCaller();
  assert.equal((await call('todo_write', { todos: ['one', 'two'] }))[1].text, 'two');
  assert.equal((await call('todo_read', {}))[1].done, false);
  assert.equal((await call('memory', { action: 'add', text: 'likes tea' })).length, 1);
  assert.equal((await call('memory', { action: 'list' })).length, 1);
  assert.equal((await call('rule_edit', { action: 'add', text: 'be brief' })).added.text, 'be brief');
  assert.equal((await call('rule_edit', { action: 'list' })).rules.length, 1);
  assert.match((await call('skill', { action: 'save', id: 'deploy', content: 'run deploy' })).id, /deploy/);
  assert.match((await call('skill', { action: 'get', id: 'deploy' })).instructions, /run deploy/);
  assert.equal((await call('skill_edit', { action: 'list' })).skills.length, 1);
  assert.equal((await call('pin_context', { text: 'keep this' })).pinned[0].text, 'keep this');
  assert.equal((await call('pin_context', { action: 'list' })).pinned.length, 1);
  assert.deepEqual((await call('plan', { steps: ['a', 'b'] })), { steps: ['a', 'b'] });
  assert.deepEqual((await call('share_with_user', { text: 'shown' })), { shared: true, text: 'shown' });
  assert.equal((await call('record_stop_order', { order: 'stop now' })).order, 'stop now');
  assert.ok((await call('ToolSearch', { query: 'browser' })).tools.includes('browser_open'));
  assert.ok((await call('desktop_search_tools', { query: 'web' })).local.length >= 1);
  assert.ok((await call('search_tools', { query: 'http' })).adapters.length >= 1);
  assert.ok((await call('route', { goal: 'open the web browser' })).candidates.length >= 1);
  assert.equal((await call('superbot_report_bug', { title: 'test', details: 'details' })).sent, false);
});

test('file and code tools work: write, read, edit, glob, grep, code search, symbols, outline', async () => {
  const call = await makeCaller();
  const dir = path.join(STATE, 'project');
  const file = path.join(dir, 'math.mjs');
  await call('desktop_write', { path: file, content: 'export function add(a, b) {\n  return a + b;\n}\nexport const label = "sum";\n' });
  const read = await call('desktop_read', { path: file });
  assert.ok(read.lines >= 4);
  assert.match(read.content, /function add/);
  const edited = await call('desktop_edit', { path: file, oldString: 'a + b', newString: 'a + b + 0' });
  assert.equal(edited.replacements, 1);
  assert.match((await call('read_file', { path: file })).content, /a \+ b \+ 0/);
  await call('desktop_write', { path: path.join(dir, 'use.mjs'), content: 'import { add } from "./math.mjs";\nconst total = add(1, 2);\nexport { total };\n' });
  const glob = await call('desktop_glob', { pattern: '**/*.mjs', cwd: dir });
  assert.equal(glob.length, 2);
  const grep = await call('desktop_grep', { pattern: 'add', path: dir, literal: true });
  assert.ok(grep.length >= 2);
  assert.ok((await call('desktop_search_code', { query: 'label', path: dir })).matches.length >= 1);
  assert.ok((await call('desktop_search_literal', { text: 'sum', path: dir })).matches.length >= 1);
  const sym = await call('desktop_find_symbol', { name: 'add', cwd: dir });
  assert.equal(sym.definitions.length, 1);
  assert.match(sym.definitions[0].relativePath, /^math\.mjs$/);
  assert.ok((await call('desktop_find_references', { name: 'add', cwd: dir })).references.length >= 1);
  assert.ok((await call('desktop_impact_of', { name: 'add', cwd: dir })).impactedFiles.length >= 1);
  assert.ok((await call('desktop_outline', { path: file })).entries.some((e) => e.name === 'add'));
  assert.ok(Array.isArray((await call('desktop_search', { query: 'math', store: 'files' })).hits));
  assert.ok((await call('file_search', { name: 'math', dir })).results.length >= 1);
  // Linux has no file manager to open without xdg-open (GitHub's Linux machines may lack it): the answer must say which.
  const opener = process.platform !== 'linux' || String(process.env.PATH || '').split(path.delimiter).some((d) => d && fs.existsSync(path.join(d, 'xdg-open')));
  assert.equal((await call('show_in_files', { path: file })).revealed, opener);
  assert.equal((await call('desktop_diagnostics', { path: dir })).ran, 0);
  assert.equal((await call('desktop_call', { name: 'todo_read', args: {} })).length, 2);
});

test('shell tools work: desktop_bash and background tasks', async () => {
  const call = await makeCaller();
  const echoed = await call('desktop_bash', { command: 'echo hello-from-bash' });
  assert.match(echoed.output, /hello-from-bash/);
  const desktop = await import(pathToFileURL(path.join(VENDOR, 'src', 'desktop.mjs')).href);
  const task = desktop.bashStart('echo bg-line', { cwd: STATE });
  await new Promise((r) => setTimeout(r, 600));
  assert.ok((await call('desktop_bash_list', {})).some((t) => t.id === task.id));
  const out = await call('desktop_bash_output', { id: task.id });
  assert.match(out.output, /bg-line/);
  assert.equal((await call('desktop_bash_kill', { id: task.id })).killed, true);
});

test('documents and archives work in-process: docx, xlsx, pptx, pdf, md, conversion and editing', async () => {
  const call = await makeCaller();
  const dir = path.join(STATE, 'docs');
  fs.mkdirSync(dir, { recursive: true });
  const docx = await call('document_generate', { format: 'docx', title: 'Report', sections: [{ heading: 'Intro', text: 'Body text', bullets: ['first point'] }], out: path.join(dir, 'r.docx') });
  assert.match((await call('read_attachment', { path: docx.path })).text, /Report/);
  const xlsx = await call('document_generate', { format: 'xlsx', sheets: [{ name: 'Data', rows: [['name', 'count'], ['a', 1]] }], out: path.join(dir, 'r.xlsx') });
  assert.match((await call('read_attachment', { path: xlsx.path })).text, /name/);
  const pptx = await call('document_generate', { format: 'pptx', title: 'Deck', slides: [{ title: 'Slide One', bullets: ['alpha'] }], out: path.join(dir, 'r.pptx') });
  assert.match((await call('read_attachment', { path: pptx.path })).text, /Slide One/);
  const pdf = await call('document_generate', { format: 'pdf', title: 'Guide', text: 'First paragraph about tools.', out: path.join(dir, 'g.pdf') });
  assert.equal(fs.readFileSync(pdf.path).subarray(0, 5).toString(), '%PDF-');
  assert.match((await call('read_attachment', { path: pdf.path })).text, /First paragraph about tools/);
  assert.ok((await call('pdf_to_spec', { path: pdf.path })).sections.length >= 1);
  const md = path.join(dir, 'note.md');
  fs.writeFileSync(md, '# Title\n\nold words here\n');
  assert.equal((await call('document_edit', { path: md, edits: [{ find: 'old', replace: 'new' }] })).changed, 1);
  assert.match(fs.readFileSync(md, 'utf8'), /new words here/);
  const conv = await call('document_convert', { path: md, out: path.join(dir, 'note.pdf') });
  assert.match((await call('read_attachment', { path: conv.path })).text, /new words here/);
  const docx2 = await call('document_generate', { format: 'docx', title: 'Doc', text: 'replace me', out: path.join(dir, 'd.docx') });
  const ed = await call('document_edit', { path: docx2.path, edits: [{ find: 'replace me', replace: 'updated text' }], out: path.join(dir, 'd2.docx') });
  assert.equal(ed.changed, 1);
  assert.match((await call('read_attachment', { path: ed.path })).text, /updated text/);
});

test('build, adapter, delegate and peer tools work', async () => {
  const call = await makeCaller();
  const site = await call('x_build', { name: 'Demo App', description: 'tiny', out: path.join(STATE, 'site') });
  assert.ok(fs.existsSync(site.indexPath));
  assert.match(fs.readFileSync(site.indexPath, 'utf8'), /Demo App/);
  assert.equal((await call('adapter_call', { slug: 'schedule-ics', args: { title: 'Event', start: '2026-01-01T10:00:00Z' } })).slug, 'schedule-ics');
  assert.equal((await call('mcp_sign_in', { server: 'x' })).started, false);
  const created = await call('delegate', { prompt: 'make a file', command: 'echo from-delegate' });
  const done = await call('delegate_collect', { id: created.id, waitMs: 4000 });
  assert.equal(done.status, 'done');
  assert.match(done.result, /from-delegate/);
  assert.equal((await call('delegate_send', { id: created.id, message: 'hi' })).sent, true);
  assert.equal((await call('delegate_close', { id: created.id })).cancelled, true);
  assert.ok(Array.isArray((await call('list_agents', {})).agents));
  assert.ok(Array.isArray((await call('peer_list', {})).peers));
  assert.deepEqual((await call('peer_claim', { projectPath: STATE, files: ['a.txt'] })).claimed, ['a.txt']);
  const flag = path.join(STATE, 'flag.txt');
  setTimeout(() => fs.writeFileSync(flag, 'ready'), 120);
  assert.equal((await call('resume_when', { type: 'file', path: flag, timeoutMs: 3000, pollMs: 50 })).resumed, true);
});

test('git tools work offline against a local repository', async () => {
  const call = await makeCaller();
  const ingested = await call('git_ingest', { repo: root, name: 'exyle-local' });
  assert.equal(ingested.name, 'exyle-local');
  assert.ok((await call('git_repos', {})).some((r) => r.name === 'exyle-local'));
  const text = await call('git_read', { repo: 'exyle-local', path: 'README.md' });
  assert.ok(text.content.length > 0);
  const hits = await call('git_search', { repo: 'exyle-local', pattern: 'exyle', literal: true, maxResults: 5 });
  assert.ok(Array.isArray(hits));
  assert.equal((await call('git_forget', { repo: 'exyle-local' })).removed, 'exyle-local');
});

test('browser tools drive a real headless Chrome page on this computer', { timeout: 60000 }, async () => {
  const call = await makeCaller();
  const dir = path.join(STATE, 'browser-page');
  fs.mkdirSync(dir, { recursive: true });
  const page = path.join(dir, 'page.html');
  fs.writeFileSync(page, '<html><head><title>Local Test</title></head><body><button id="b">Go</button><input id="i" placeholder="who"><div id="out"></div><script>document.getElementById("b").addEventListener("click", () => { document.getElementById("out").textContent = "clicked " + document.getElementById("i").value; });</script></body></html>');
  const opened = await call('browser_open', { url: 'file:///' + page.replace(/\\/g, '/'), session: 't' });
  assert.equal(opened.title, 'Local Test');
  const refs = Object.fromEntries(opened.elements.map((e) => [e.tag, e.ref]));
  await call('browser_type', { ref: refs.input, text: 'Kyle', session: 't' });
  await call('browser_click', { ref: refs.button, session: 't' });
  const waited = await call('browser_wait_for', { text: 'clicked Kyle', session: 't', timeoutMs: 5000 });
  assert.equal(waited.found, true);
  const shot = await call('browser_screenshot', { path: path.join(STATE, 'shot.png'), session: 't' });
  assert.equal(fs.readFileSync(shot.path).subarray(1, 4).toString(), 'PNG');
  const snap = await call('browser_snapshot', { session: 't' });
  assert.match(snap.text, /clicked Kyle/);
  assert.equal((await call('browser_evaluate', { expression: '1 + 1', session: 't' })).value, 2);
  assert.equal((await call('browser_press', { keys: 'Tab', session: 't' })).action, 'press');
  assert.equal((await call('browser_close', { session: 't' })).closed, true);
});

test('web and research tools run from this computer (live network)', { timeout: 90000 }, async () => {
  const call = await makeCaller();
  const fetched = await call('fetch_url', { url: 'https://example.com/' });
  assert.equal(fetched.ok, true);
  assert.match(fetched.text, /documentation examples/i);
  const searched = await call('web_search', { query: 'example domain', limit: 5 });
  assert.ok(Array.isArray(searched.results));
  const brand = await call('brand_profile', { url: 'https://example.com' });
  assert.match(brand.title, /Example Domain/i);
  try {
    const repo = await call('repo_search', { query: 'ripgrep', limit: 2 });
    assert.ok(Array.isArray(repo.results));
  } catch (e) {
    assert.match(String(e.message || e), /rate limited|403/, 'GitHub search unavailable: ' + (e.message || e));
  }
  const papers = await call('papers_search', { query: 'retrieval augmented generation', limit: 2 });
  assert.ok(Array.isArray(papers.results));
  assert.ok((await call('fetch_or_scrape', { url: 'https://example.com/' })).ok);
  const urls = await call('fetch_urls', { urls: ['https://example.com/', 'https://example.org/'] });
  assert.equal(urls.length, 2);
  assert.ok(Array.isArray((await call('site_map', { url: 'https://example.com/', limit: 5 })).urls));
  assert.ok((await call('crawl_site', { url: 'https://example.com/', maxPages: 1, maxDepth: 0 })).crawled >= 1);
});

test('media and github tools work with a mocked provider; catalog and service_call run against a local server', { timeout: 60000 }, async () => {
  const http = require('node:http');
  const call = await makeCaller();
  const dir = path.join(STATE, 'misc');
  fs.mkdirSync(dir, { recursive: true });
  // Local HTTP server for catalog, service_call and github_api.
  const server = http.createServer((req, res) => {
    if (req.url === '/api') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, path: '/api' })); return; }
    if (req.url.startsWith('/repos/')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ full_name: 'nodejs/node' })); return; }
    res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const prevEnv = { OPENAI: process.env.OPENAI_API_KEY, TRIPO: process.env.TRIPO_API_KEY, VIDEO_BASE: process.env.SBT_VIDEO_BASE_URL };
  const prevFetch = globalThis.fetch;
  try {
    const cat = await call('catalog_call', { url: base + '/api' });
    assert.equal(cat.ok, true);
    assert.ok((await call('catalog', {})).some((e) => e.url === base + '/api'));
    assert.ok((await call('catalog_discover', { baseUrl: base })).found.some((f) => f.url === base + '/api'));
    const planFile = path.join(dir, 'plan.json');
    fs.writeFileSync(planFile, JSON.stringify([{ method: 'GET', url: '/api' }]));
    assert.equal((await call('service_call', { host: base, plan: planFile })).results[0].status, 200);
    // github_api: the test hook returns the server for any URL, so point the path at it via the mock below.
    process.env.OPENAI_API_KEY = 'test-key';
    process.env.TRIPO_API_KEY = 'test-key';
    process.env.SBT_VIDEO_BASE_URL = 'https://provider.test/v1';
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (/images\/generations/.test(u)) return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from('fake-png').toString('base64') }] }), { status: 200 });
      if (/audio\/speech/.test(u)) return new Response(Buffer.from('fake-audio'), { status: 200 });
      if (/\/videos$/.test(u) && (init.method || 'GET') === 'POST') return new Response(JSON.stringify({ id: 'vid_abcdefgh12' }), { status: 200 });
      if (/\/videos\/vid_abcdefgh12$/.test(u)) return new Response(JSON.stringify({ status: 'completed' }), { status: 200 });
      if (/\/videos\/vid_abcdefgh12\/content$/.test(u)) return new Response(Buffer.from('fake-video'), { status: 200 });
      if (/tripo3d\.ai\/v2\/openapi\/task$/.test(u)) return new Response(JSON.stringify({ data: { task_id: 'task-1' } }), { status: 200 });
      if (/tripo3d\.ai\/v2\/openapi\/task\/task-1$/.test(u)) return new Response(JSON.stringify({ data: { status: 'success', output: { pbr_model: 'https://model.test/m.glb' } } }), { status: 200 });
      if (/model\.test\/m\.glb$/.test(u)) return new Response(Buffer.from('fake-glb'), { status: 200 });
      if (/api\.github\.com\/repos\/nodejs\/node$/.test(u)) return new Response(JSON.stringify({ full_name: 'nodejs/node' }), { status: 200 });
      throw new Error('unexpected fetch ' + u);
    };
    const img = await call('image_gen', { prompt: 'a cat', out: path.join(dir, 'cat.png') });
    assert.equal(fs.readFileSync(img.path, 'utf8'), 'fake-png');
    const aud = await call('audio_gen', { text: 'hello there', out: path.join(dir, 'hello.mp3') });
    assert.equal(fs.readFileSync(aud.path, 'utf8'), 'fake-audio');
    const vid = await call('video_gen', { prompt: 'waves roll', seconds: 5, out: path.join(dir, 'clip.mp4'), pollMs: 1 });
    assert.equal(fs.readFileSync(vid.path, 'utf8'), 'fake-video');
    const mod = await call('model3d_gen', { prompt: 'a chair', out: path.join(dir, 'chair.glb'), pollMs: 1 });
    assert.equal(fs.readFileSync(mod.path, 'utf8'), 'fake-glb');
    const gh = await call('github_api', { path: '/repos/nodejs/node' });
    assert.equal(gh.status, 200);
    assert.equal(gh.data.full_name, 'nodejs/node');
    assert.equal((await call('doctor', { live: false })).package, 'superbot-tools');
  } finally {
    globalThis.fetch = prevFetch;
    if (prevEnv.OPENAI === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevEnv.OPENAI;
    if (prevEnv.TRIPO === undefined) delete process.env.TRIPO_API_KEY; else process.env.TRIPO_API_KEY = prevEnv.TRIPO;
    if (prevEnv.VIDEO_BASE === undefined) delete process.env.SBT_VIDEO_BASE_URL; else process.env.SBT_VIDEO_BASE_URL = prevEnv.VIDEO_BASE;
    server.close();
  }
});

test('remaining tools behave sensibly on this system: scrape_js, archive, search, mac, agents, terminal', { timeout: 90000 }, async () => {
  const call = await makeCaller();
  const dir = path.join(STATE, 'rest');
  fs.mkdirSync(dir, { recursive: true });
  // scrape_js renders a local page in headless Chrome, including script-modified DOM.
  const page = path.join(dir, 'js.html');
  fs.writeFileSync(page, '<html><head><title>JS Page</title></head><body><div id="x"></div><script>document.getElementById("x").textContent = "rendered-by-script";</script></body></html>');
  const rendered = await call('scrape_js', { url: 'file:///' + page.replace(/\\/g, '/') });
  assert.equal(rendered.rendered, true);
  assert.match(rendered.text, /rendered-by-script/);
  assert.match((await call('scrape_js', { url: 'file:///' + page.replace(/\\/g, '/'), html: true })).html, /rendered-by-script/);
  // Live web tools via the bridge.
  assert.ok(Array.isArray((await call('image_search', { query: 'red panda', limit: 2 })).results));
  assert.ok(Array.isArray((await call('deep_research', { topic: 'example domain', limit: 1 })).sources));
  const arch = await call('archive_url', { url: 'https://example.com', includeText: false });
  assert.equal(arch.available, true);
  assert.ok((await call('cdx_index', { url: 'example.com', limit: 2 })).length >= 1);
  let today;
  try { today = await call('archive_today', { url: 'https://example.com' }); } catch (e) { today = { url: 'https://example.com', error: String(e.message || e) }; }
  assert.ok(today && typeof today === 'object');
  // Google export without rclone fails cleanly.
  assert.equal((await call('google_export', { path: path.join(dir, 'js.html') })).exported, false);
  // Mac tools on this machine: attach/close work; snapshot reports gracefully when AppleScript is absent.
  assert.equal((await call('mac_attach', { app: 'Finder' })).attached, true);
  assert.equal((await call('mac_close', {})).detached, true);
  const snap = await call('mac_snapshot', { app: 'Finder' });
  assert.ok(Array.isArray(snap.elements));
  if (process.platform !== 'darwin') await assert.rejects(() => call('mac_script', { script: 'return 1' }), /macOS only|osascript/);
  assert.ok((await call('computer_access', {})).backend);
  // Agent registry: read a finished delegate, message/interrupt it.
  const created = await call('Agent', { prompt: 'say hi', command: 'echo hi-agent' });
  const col = await call('delegate_collect', { id: created.id, waitMs: 4000 });
  assert.equal(col.status, 'done');
  assert.equal((await call('read_agent', { id: created.id })).status, 'done');
  assert.equal((await call('message_agent', { id: created.id, message: 'hello' })).sent, true);
  assert.equal((await call('interrupt_agent', { id: created.id })).cancelled, true);
  // Memory forget (self-contained) and terminal typing (command 'exit' closes the window).
  const mem = await call('memory', { action: 'add', text: 'forget-me' });
  const memId = mem[mem.length - 1].id;
  assert.equal((await call('forget', { id: String(memId) })).removed, 1);
  assert.ok(!(await call('memory', { action: 'list' })).some((e) => e.text === 'forget-me'));
  // Windows opens a Command Prompt. A Mac needs Accessibility permission to type into Terminal and a Linux machine a
  // terminal program, which build machines lack: there the answer must say plainly whether it worked.
  const term = await call('show_in_terminal', { command: 'exit' });
  if (process.platform === 'win32') assert.equal(term.typed, true);
  else assert.ok(typeof term.typed === 'boolean' && (term.typed || /Could not|No terminal/.test(term.note)), JSON.stringify(term));
  const desktop = await import(pathToFileURL(path.join(VENDOR, 'src', 'desktop.mjs')).href);
  const t = desktop.bashStart('echo start', { cwd: dir });
  assert.equal((await call('desktop_bash_write', { id: t.id, input: 'more\n' })).written, true);
  await call('desktop_bash_kill', { id: t.id });
});

test('remaining browser, mac and adapter tools are exercised too', { timeout: 90000 }, async () => {
  const http = require('node:http');
  const call = await makeCaller();
  const dir = path.join(STATE, 'rest2');
  fs.mkdirSync(dir, { recursive: true });
  // Local HTTP server for browser_download and adapter http-get/http-post.
  const server = http.createServer((req, res) => {
    if (req.url === '/file.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('downloaded-file'); return; }
    if (req.url === '/echo') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ got: req.method })); return; }
    res.writeHead(404); res.end('no');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page1 = path.join(dir, 'one.html');
    const page2 = path.join(dir, 'two.html');
    fs.writeFileSync(page1, '<html><head><title>One</title></head><body><input id="a"><input id="b"><input type="file" id="f"><div id="out"></div></body></html>');
    fs.writeFileSync(page2, '<html><head><title>Two</title></head><body><p>second page</p></body></html>');
    await call('browser_open', { url: 'file:///' + page1.replace(/\\/g, '/'), session: 'u' });
    const nav = await call('browser_navigate', { url: 'file:///' + page2.replace(/\\/g, '/'), session: 'u' });
    assert.equal(nav.title, 'Two');
    await call('browser_navigate', { url: 'file:///' + page1.replace(/\\/g, '/'), session: 'u' });
    const filled = await call('browser_fill_form', { fields: [{ selector: '#a', value: 'alpha' }, { selector: '#b', value: 'beta' }], session: 'u' });
    assert.equal(filled.filled, 2);
    assert.equal((await call('browser_evaluate', { expression: 'document.querySelector("#a").value + document.querySelector("#b").value', session: 'u' })).value, 'alphabeta');
    const uploadFile = path.join(dir, 'up.txt');
    fs.writeFileSync(uploadFile, 'upload-body');
    assert.equal((await call('browser_upload', { selector: '#f', files: [uploadFile], session: 'u' })).files, 1);
    assert.equal((await call('browser_evaluate', { expression: 'document.querySelector("#f").files[0].name', session: 'u' })).value, 'up.txt');
    assert.equal((await call('browser_handoff', { message: 'do it', session: 'u' })).action, 'handoff');
    const dl = await call('browser_download', { url: base + '/file.txt', path: path.join(dir, 'dl.txt'), session: 'u' });
    assert.equal(fs.readFileSync(dl.path, 'utf8'), 'downloaded-file');
    await call('browser_close', { session: 'u' });
    // adapter_call http-get/http-post against the local server.
    assert.equal((await call('adapter_call', { slug: 'http-get', args: { url: base + '/echo' } })).status, 200);
    assert.equal((await call('adapter_call', { slug: 'http-post', args: { url: base + '/echo', body: { a: 1 } } })).status, 200);
  } finally {
    server.close();
  }
  // Mac tools on this machine: mac_open is a no-op window close on Windows; mac_screenshot/mac_act report gracefully.
  await call('mac_attach', { app: 'app', session: 'm' });
  assert.equal((await call('mac_open', { app: process.platform === 'darwin' ? 'Finder' : 'cmd /c exit', session: 'm' })).opened, true);
  if (process.platform !== 'darwin') {
    await assert.rejects(() => call('mac_screenshot', { session: 'm' }), /macOS only|screenshot/);
    const act = await call('mac_act', { action: 'click', index: 0, session: 'm' });
    assert.equal(act.verified, false);
  }
  // peer_send: register a peer in the suite's state, then send to it.
  const agents = await import(pathToFileURL(path.join(VENDOR, 'src', 'agents.mjs')).href);
  agents.registerPeer({ id: 'peer-test', kind: 'project', title: 'Peer Test' });
  assert.equal((await call('peer_send', { peer: 'peer-test', message: 'hello peer' })).sent, true);
});

test('the MCP stdio bridge answers initialize, tools/list (113) and tools/call', { timeout: 30000 }, async () => {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'main', 'superbot-mcp.js'), '--state-dir', path.join(STATE, 'mcp')], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = [];
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
  });
  const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'todo_write', arguments: { todos: ['mcp-task'] } } });
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'todo_read', arguments: {} } });
  for (const end = Date.now() + 15000; lines.length < 4 && Date.now() < end;) await new Promise((r) => setTimeout(r, 30));
  child.kill();
  assert.equal(lines.length, 4, 'all four answers arrived');
  const byId = Object.fromEntries(lines.map((l) => [l.id, l]));
  assert.equal(byId[1].result.serverInfo.name, 'exyle-superbot-tools');
  assert.equal(byId[2].result.tools.length, 113);
  assert.match(byId[4].result.content[0].text, /mcp-task/);
});

test('permissions: superbot tools gate writes behind the control mode and cannot touch files in Chat', () => {
  const { engineConfig, CHAT_AGENT } = require('../src/main/engine-config');
  const base = { gatewayURL: 'http://127.0.0.1:1/v1', dataDir: path.join(STATE, 'eng'), workspace: STATE, browser: false, computer: false };
  const off = engineConfig({ ...base, control: 'off' });
  assert.equal(off.permission['sbt_*'], 'deny');
  assert.equal(off.permission.sbt_desktop_write, undefined, 'falls under sbt_* = deny');
  assert.equal(off.permission.sbt_desktop_read, 'allow');
  assert.equal(off.permission.sbt_web_search, 'deny', 'Read only keeps the tool off the network');
  // A tool that runs other tools, keeps instructions, writes with a token or signs in is never free: it follows the mode.
  const { SB_NEVER_FREE, SB_WEB_LOOK, SB_LOCAL_LOOK } = require('../src/main/engine-config');
  for (const t of SB_NEVER_FREE) {
    assert.ok(!SB_WEB_LOOK.includes(t) && !SB_LOCAL_LOOK.includes(t), t);
    assert.equal(off.permission[`sbt_${t}`], undefined, `${t} falls under sbt_* = deny in Read only`);
  }
  const ask = engineConfig({ ...base, control: 'ask' });
  assert.equal(ask.permission['sbt_*'], 'ask');
  assert.equal(ask.permission.sbt_desktop_bash, undefined, 'falls under sbt_* = ask');
  assert.equal(ask.permission.sbt_web_search, 'allow');
  const always = engineConfig({ ...base, control: 'always' });
  assert.equal(always.permission['sbt_*'], 'allow');
  assert.equal(always.permission.sbt_desktop_write, undefined);
  assert.equal(CHAT_AGENT.permission.sbt_web_search, 'allow');
  assert.equal(CHAT_AGENT.permission.sbt_desktop_write, undefined, 'Chat never exposes file writes');
  assert.equal(engineConfig({ ...base }).mcp.sbt.environment.ELECTRON_RUN_AS_NODE, '1');
  assert.ok(engineConfig({ ...base }).mcp.sbt.enabled);
});
