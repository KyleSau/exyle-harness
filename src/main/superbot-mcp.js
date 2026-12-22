'use strict';
/**
 * The superbot-tools suite as an MCP server for the agent (stdio).
 *
 * The vendored package under vendor/superbot-tools is a local, dependency-free port of the tools Superbot exposed in
 * chat: search, scraping and research; a CDP browser session; desktop and file tools; media and document generation;
 * git and agent helpers; memory and chat controls. This program exposes every tool in its registry (113) through the
 * MCP protocol, so the engine offers them to the model like any other MCP tool.
 *
 * Every tool runs here on the person's computer. It has no exyle server, account or key involved, and nothing is sent
 * to an exyle service. Tools that call an outside provider or service (search engines, GitHub, OpenAI for image/audio/
 * video, Tripo for 3D, rclone for Google Drive) say so when they fail and name the environment variable they need.
 *
 * State (tasks, todos, memory, rules, skills, pins, cached repos, browser profiles, delegates) lives under
 * <dataDir>/superbot-tools, passed with --state-dir, so it stays in the app's own data folder.
 */
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// In a packaged app __dirname may be inside app.asar; the vendor tree is unpacked (electron-builder asarUnpack),
// and Node's ESM loader cannot import from inside an asar, so point at the unpacked copy.
const V = path.join(__dirname, 'vendor', 'superbot-tools').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
const mod = (rel) => import(pathToFileURL(path.join(V, rel)).href);

// ---- tool schemas ---------------------------------------------------------
// Descriptions and argument shapes for the 113 tools. Each builder returns { name, description, inputSchema }.
// The registry in vendor/superbot-tools/src/registry.mjs is the source of names and short descriptions.
const S = (props = {}, required = []) => ({ type: 'object', properties: props, ...(required.length ? { required } : {}), additionalProperties: true });
const str = (d) => ({ type: 'string', description: d });
const num = (d) => ({ type: 'number', description: d });
const int = (d) => ({ type: 'integer', description: d });
const bool = (d) => ({ type: 'boolean', description: d });
const arr = (d, items = { type: 'string' }) => ({ type: 'array', description: d, items });

const SCHEMAS = {
  web_search: S({ query: str('What to search for.'), limit: int('How many results (default 10).'), engines: arr('Engine ids to use.'), vertical: { type: 'string', enum: ['web', 'news'] } }, ['query']),
  papers_search: S({ query: str('What to search for in papers.'), limit: int('How many results (default 8).'), sources: arr('Sources: openalex, arxiv, crossref.') }, ['query']),
  repo_search: S({ query: str('What to search for in GitHub repositories.'), limit: int('How many results (default 8).'), sort: str('Sort: stars, forks, updated.') }, ['query']),
  image_search: S({ query: str('What images to search for.'), limit: int('How many results (default 10).') }, ['query']),
  deep_research: S({ topic: str('The topic to research.'), query: str('Alias for topic.'), limit: int('Sources to take per query (default 4).') }, ['topic']),
  fetch_or_scrape: S({ url: str('Page, PDF or Office file address.'), render: bool('Always render in headless Chrome.'), allowRender: bool('Allow the Chrome pivot on a thin page.'), maxChars: int('Most text characters to return (default 40000).'), offset: int('Start this many characters into the text, to read on after a cut.'), links: bool('Also list the links on the page.'), images: bool('Keep pictures as Markdown images.') }, ['url']),
  fetch_url: S({ url: str('Page address.'), identity: str('Browser identity to use.'), raw: bool('Keep menus and footers, and return the raw HTML too.'), links: bool('Also list the links on the page.'), maxChars: int('Most text characters (default 40000).'), offset: int('Start this many characters into the text, to read on after a cut.'), timeoutMs: int('Timeout in ms.') }, ['url']),
  fetch_urls: S({ urls: arr('One or more addresses.'), render: bool('Render in headless Chrome.') }, ['urls']),
  scrape_js: S({ url: str('Page address.'), timeoutMs: int('Timeout in ms.'), html: bool('Return the HTML too.'), maxChars: int('Most text characters (default 40000).'), offset: int('Start this many characters into the text, to read on after a cut.') }, ['url']),
  crawl_site: S({ url: str('Start address.'), maxPages: int('Most pages (default 20).'), maxDepth: int('Depth (default 2).') }, ['url']),
  site_map: S({ url: str('The site address.'), search: str('Filter to URLs containing this text.'), limit: int('Most URLs (default 100).') }, ['url']),
  brand_profile: S({ url: str('The site address.'), timeoutMs: int('Timeout in ms.') }, ['url']),
  archive_url: S({ url: str('Page address.'), timestamp: str('Wayback timestamp YYYYMMDD.') }, ['url']),
  archive_today: S({ url: str('Page address.'), capture: bool('Submit a capture if missing.') }, ['url']),
  cdx_index: S({ url: str('URL pattern.'), pattern: str('Alias for url.'), limit: int('Most rows (default 20).'), from: str('From YYYYMMDD.'), to: str('To YYYYMMDD.'), filter: str('CDX filter.'), collapse: str('CDX collapse.') }, ['url']),
  catalog: S({}),
  catalog_call: S({ url: str('Endpoint address.'), method: str('HTTP method.'), body: { description: 'JSON body for non-GET.' }, headers: { type: 'object', description: 'Extra headers.' } }, ['url']),
  catalog_discover: S({ baseUrl: str('Base address.'), url: str('Alias for baseUrl.') }, ['baseUrl']),
  doctor: S({ live: bool('Run live network probes (default true).') }),

  browser_open: S({ url: str('Page to open.'), session: str('Session name (default "default").'), width: int('Window width.'), height: int('Window height.') }),
  browser_navigate: S({ url: str('Page address.'), session: str('Session name.'), timeoutMs: int('Timeout in ms.') }, ['url']),
  browser_snapshot: S({ session: str('Session name.') }),
  browser_click: S({ ref: str('Snapshot reference.'), selector: str('CSS selector.'), session: str('Session name.') }),
  browser_type: S({ ref: str('Snapshot reference.'), selector: str('CSS selector.'), text: str('Text to type.'), clear: bool('Clear first.'), session: str('Session name.') }, ['text']),
  browser_fill_form: S({ fields: { type: 'array', description: 'Fields to fill.', items: { type: 'object', properties: { selector: { type: 'string' }, ref: { type: 'string' }, value: { type: 'string' } } } }, session: str('Session name.') }, ['fields']),
  browser_press: S({ keys: str('Key or chord, e.g. Control+a.'), key: str('Alias for keys.'), session: str('Session name.') }, ['keys']),
  browser_evaluate: S({ expression: str('JavaScript to run in the page.'), js: str('Alias for expression.'), session: str('Session name.') }, ['expression']),
  browser_wait_for: S({ text: str('Text to wait for.'), selector: str('CSS selector to wait for.'), timeoutMs: int('Timeout in ms.'), session: str('Session name.') }, ['text']),
  browser_screenshot: S({ path: str('Where to save the PNG.'), fullPage: bool('Full page.'), session: str('Session name.') }),
  browser_upload: S({ ref: str('Snapshot reference.'), selector: str('CSS selector.'), files: arr('Files to attach.'), session: str('Session name.') }, ['files']),
  browser_download: S({ url: str('File address.'), path: str('Where to save.'), session: str('Session name.') }, ['url']),
  browser_handoff: S({ message: str('Step for the person to do.'), session: str('Session name.') }),
  browser_close: S({ session: str('Session name.') }),
  computer_access: S({}),
  desktop_bash: S({ command: str('Shell command to run.'), cwd: str('Working directory.'), timeoutMs: int('Timeout in ms.') }, ['command']),
  desktop_bash_list: S({}),
  desktop_bash_output: S({ id: str('Task id or name.'), lines: int('Lines of output.'), follow: bool('Wait for more output.') }, ['id']),
  desktop_bash_write: S({ id: str('Task id or name.'), input: str('Text to write to its input.') }, ['id', 'input']),
  desktop_bash_kill: S({ id: str('Task id or name.') }, ['id']),
  desktop_call: S({ name: str('Tool name.'), args: { type: 'object', description: 'Tool arguments.' } }, ['name']),
  desktop_diagnostics: S({ path: str('Folder to check.') }),
  desktop_read: S({ path: str('File path.'), offset: int('Start line.'), limit: int('Lines to read.') }, ['path']),
  desktop_write: S({ path: str('File path.'), content: str('Text to write.') }, ['path', 'content']),
  desktop_edit: S({ path: str('File path.'), oldString: str('Text to replace.'), newString: str('Replacement text.'), old: str('Alias for oldString.'), new: str('Alias for newString.'), all: bool('Replace every match.') }, ['path', 'oldString', 'newString']),
  desktop_glob: S({ pattern: str('Glob pattern.'), cwd: str('Folder to search from.'), limit: int('Most matches.') }, ['pattern']),
  desktop_grep: S({ pattern: str('Pattern to search for.'), path: str('File or folder.'), literal: bool('Plain text, not regex.'), limit: int('Most matches.') }, ['pattern']),
  desktop_search: S({ query: str('What to search for.'), store: { type: 'string', enum: ['files', 'mail', 'messages', 'notes', 'contacts', 'calendar', 'reminders'] }, limit: int('Most hits.') }, ['query']),
  desktop_search_code: S({ query: str('Code terms to search for.'), path: str('Folder.'), cwd: str('Folder.'), limit: int('Most results.') }, ['query']),
  desktop_search_literal: S({ text: str('Exact text.'), query: str('Alias for text.'), path: str('Folder.'), limit: int('Most results.') }, ['text']),
  desktop_find_symbol: S({ name: str('Symbol name.'), cwd: str('Folder.'), limit: int('Most results.') }, ['name']),
  desktop_find_references: S({ name: str('Symbol name.'), cwd: str('Folder.'), limit: int('Most results.'), excludeDefinition: bool('Leave out the declaration.') }, ['name']),
  desktop_impact_of: S({ name: str('Symbol name.'), cwd: str('Folder.'), limit: int('Most results.') }, ['name']),
  desktop_outline: S({ path: str('File path.') }, ['path']),
  desktop_search_tools: S({ query: str('Words to search for.') }),
  mac_attach: S({ app: str('Application name.'), session: str('Session name.') }, ['app']),
  mac_open: S({ app: str('Application name.'), session: str('Session name.') }, ['app']),
  mac_close: S({ session: str('Session name.') }),
  mac_snapshot: S({ app: str('Application name.'), session: str('Session name.') }),
  mac_screenshot: S({ path: str('Where to save the PNG.'), app: str('Application name.'), session: str('Session name.') }),
  mac_act: S({ action: str('click | type | set_value | focus.'), elementIndex: int('Element index from mac_snapshot.'), index: int('Alias for elementIndex.'), text: str('Text for type/set_value.'), value: str('Alias for text.'), app: str('Application name.'), session: str('Session name.') }, ['action']),
  mac_script: S({ script: str('AppleScript or JXA code.'), code: str('Alias for script.'), javascript: bool('Run as JXA.'), lang: str('Language: js or applescript.') }, ['script']),
  route: S({ goal: str('What the user wants to do.') }, ['goal']),
  superbot_report_bug: S({ title: str('Bug title.'), details: str('What happened.'), reportedAt: str('Timestamp.') }, ['title']),

  image_gen: S({ prompt: str('Description of the picture.'), size: str('Size: square, landscape, portrait.'), image: str('Picture to edit.'), out: str('Where to save.'), model: str('Model name.') }, ['prompt']),
  video_gen: S({ prompt: str('Description of the clip.'), seconds: int('Length in seconds.'), out: str('Where to save.'), model: str('Model name.'), size: str('Size.') }, ['prompt']),
  audio_gen: S({ text: str('Text to speak.'), prompt: str('Alias for text.'), voice: str('Voice name.'), format: str('Output format.'), out: str('Where to save.'), model: str('Model name.') }, ['text']),
  model3d_gen: S({ prompt: str('What to model.'), out: str('Where to save the GLB.'), timeoutMs: int('Timeout in ms.'), pollMs: int('Poll interval.') }, ['prompt']),
  document_generate: S({ format: { type: 'string', enum: ['docx', 'xlsx', 'pptx', 'pdf', 'md', 'txt', 'html'] }, title: str('Document title.'), text: str('Body text.'), sections: arr('Sections.'), sheets: arr('Sheets.'), slides: arr('Slides.'), out: str('Where to save.'), path: str('Alias for out.') }, ['format']),
  document_edit: S({ path: str('File path.'), edits: { type: 'array', description: 'Edits.' }, find: str('Text to replace.'), replace: str('Replacement text.'), out: str('Where to save.'), all: bool('Replace every match.') }, ['path']),
  document_convert: S({ path: str('File path.'), out: str('Where to save.') }, ['path']),
  pdf_to_spec: S({ path: str('PDF path.') }, ['path']),
  read_attachment: S({ path: str('File path.') }, ['path']),
  read_file: S({ path: str('File path.'), offset: int('Start line.'), limit: int('Lines to read.') }, ['path']),
  file_search: S({ name: str('File name or part.'), dir: str('Folder to search.'), limit: int('Most results.') }, ['name']),
  google_export: S({ path: str('File path.'), folder: str('Drive folder.'), out: str('Alias for folder.') }, ['path']),
  show_in_files: S({ path: str('File or folder path.') }, ['path']),

  git_ingest: S({ repo: str('Repository URL or owner/name.'), repoUrl: str('Alias for repo.'), name: str('Cache name.'), depth: int('Clone depth.') }, ['repo']),
  git_repos: S({}),
  git_read: S({ repo: str('Cached repo name.'), path: str('File path in the repo.'), maxChars: int('Most characters.') }, ['repo', 'path']),
  git_search: S({ repo: str('Cached repo name.'), pattern: str('Pattern.'), literal: bool('Plain text.'), maxResults: int('Most results.') }, ['repo', 'pattern']),
  git_forget: S({ repo: str('Cached repo name.') }, ['repo']),
  github_api: S({ path: str('API path, e.g. /repos/nodejs/node.'), method: str('HTTP method.'), body: { description: 'JSON body.' }, timeoutMs: int('Timeout in ms.') }, ['path']),
  x_build: S({ spec: { type: 'object', description: 'Site spec.' }, name: str('App name.'), description: str('Description.'), html: str('Custom HTML.'), files: { type: 'object', description: 'Extra files.' }, out: str('Output folder.'), publishDir: str('Publish folder.') }),
  adapter_call: S({ slug: str('Adapter slug.'), args: { type: 'object', description: 'Adapter arguments.' } }, ['slug']),
  search_tools: S({ query: str('Words to search for.') }),
  service_call: S({ host: str('Service base URL.'), plan: str('Plan JSON file.'), steps: arr('Steps.') }, ['host']),
  mcp_sign_in: S({ server: str('MCP server name.') }, ['server']),
  delegate: S({ prompt: str('Prompt for the worker.'), command: str('Command to run.'), cwd: str('Working directory.') }, ['prompt']),
  delegate_send: S({ id: str('Worker id.'), message: str('Message to send.') }, ['id', 'message']),
  delegate_collect: S({ id: str('Worker id.'), waitMs: int('How long to wait in ms.') }, ['id']),
  delegate_close: S({ id: str('Worker id.') }, ['id']),
  list_agents: S({}),
  read_agent: S({ id: str('Agent or peer id.') }, ['id']),
  message_agent: S({ id: str('Agent or peer id.'), message: str('Message.') }, ['id', 'message']),
  interrupt_agent: S({ id: str('Agent or peer id.') }, ['id']),
  peer_list: S({}),
  peer_claim: S({ projectPath: str('Project folder.'), files: arr('Files to claim.') }, ['projectPath', 'files']),
  peer_send: S({ peer: str('Peer id.'), id: str('Alias for peer.'), message: str('Message.') }, ['peer', 'message']),
  resume_when: S({ type: { type: 'string', enum: ['file', 'url', 'command'] }, path: str('File path.'), url: str('URL.'), command: str('Command.'), contains: str('Text the URL body must contain.'), expectExit: int('Expected exit code.'), timeoutMs: int('Timeout in ms.'), pollMs: int('Poll interval in ms.') }, ['type']),
  memory: S({ action: { type: 'string', enum: ['list', 'search', 'add', 'forget'] }, text: str('Text for add/search.'), id: str('Id for forget.') }),
  forget: S({ id: str('Id to forget.') }, ['id']),
  rule_edit: S({ action: { type: 'string', enum: ['list', 'add', 'remove', 'delete'] }, text: str('Rule text or id.'), scope: str('Scope.') }),
  skill: S({ action: { type: 'string', enum: ['list', 'get', 'load', 'save', 'remove'] }, id: str('Skill id.'), content: str('Skill instructions.'), text: str('Alias for content.') }),
  skill_edit: S({ action: { type: 'string', enum: ['list', 'get', 'save', 'remove'] }, id: str('Skill id.'), content: str('Skill instructions.') }),
  pin_context: S({ text: str('Text to pin, or list/clear.'), action: str('Alias for text.'), file: str('File to pin.'), label: str('Label.') }),
  todo_read: S({}),
  todo_write: S({ todos: arr('Tasks (strings or objects).') }, ['todos']),
  plan: S({ steps: arr('Plan steps.') }, ['steps']),
  share_with_user: S({ text: str('Text to show verbatim.') }, ['text']),
  show_in_terminal: S({ command: str('Command to type.') }, ['command']),
  record_stop_order: S({ order: str('Stop order text.'), text: str('Alias for order.') }, ['order']),
  Agent: S({ prompt: str('Prompt for the subagent.'), command: str('Command to run.'), cwd: str('Working directory.') }, ['prompt']),
  ToolSearch: S({ query: str('Words to search for.') }, ['query']),
};

function toolList(registry) {
  const names = registry.TOOLS.map((t) => t.name);
  const out = [];
  for (const name of names) {
    const t = registry.findTool(name);
    const inputSchema = SCHEMAS[name] || S({});
    out.push({ name, description: t.description + (t.requires ? ' Needs: ' + t.requires + '.' : ''), inputSchema });
  }
  return out;
}

/** Does this tool change the computer or reach an outside service in a way that should follow the control mode? */
const LOOK_TOOLS = new Set([
  'web_search', 'papers_search', 'repo_search', 'image_search', 'deep_research', 'fetch_or_scrape', 'fetch_url', 'fetch_urls',
  'scrape_js', 'crawl_site', 'site_map', 'brand_profile', 'archive_url', 'archive_today', 'cdx_index', 'catalog', 'doctor',
  'browser_snapshot', 'browser_wait_for', 'browser_screenshot', 'browser_sessions', 'desktop_read', 'desktop_glob', 'desktop_grep',
  'desktop_search', 'desktop_search_code', 'desktop_search_literal', 'desktop_find_symbol', 'desktop_find_references',
  'desktop_impact_of', 'desktop_outline', 'desktop_search_tools', 'desktop_bash_list', 'desktop_bash_output', 'read_file',
  'read_attachment', 'file_search', 'pdf_to_spec', 'git_repos', 'git_read', 'git_search', 'github_api', 'list_agents', 'read_agent',
  'peer_list', 'memory', 'rule_edit', 'skill', 'skill_edit', 'pin_context', 'todo_read', 'todo_write', 'plan', 'ToolSearch',
  'desktop_diagnostics', 'desktop_call', 'computer_access', 'route', 'mcp_sign_in', 'search_tools', 'catalog_discover',
]);
/** Tools whose effects are outside the working folder or the computer: follow the control mode (off/ask/always). */
const ACT_TOOLS = new Set([
  'desktop_write', 'desktop_edit', 'desktop_bash', 'desktop_bash_kill', 'desktop_bash_write', 'git_ingest', 'git_forget',
  'show_in_files', 'show_in_terminal', 'delegate', 'delegate_send', 'delegate_close', 'delegate_collect', 'message_agent',
  'interrupt_agent', 'peer_claim', 'peer_send', 'document_generate', 'document_edit', 'document_convert',
  'google_export', 'image_gen', 'video_gen', 'audio_gen', 'model3d_gen', 'x_build', 'adapter_call', 'service_call',
  'resume_when', 'Agent', 'superbot_report_bug', 'forget', 'record_stop_order', 'share_with_user', 'mac_attach', 'mac_open',
  'mac_close', 'mac_snapshot', 'mac_screenshot', 'mac_act', 'mac_script', 'browser_open', 'browser_navigate', 'browser_click',
  'browser_type', 'browser_fill_form', 'browser_press', 'browser_evaluate', 'browser_upload', 'browser_download',
  'browser_handoff', 'browser_close', 'catalog_call', 'desktop_search_code', 'desktop_search_literal', 'desktop_search',
]);

// ---- pages, as the model gets them ------------------------------------------
const PAGE_CHARS = 40000; // the most text one page returns unless the call asks for more
const LIST_CHARS = 12000; // the same, for each page of a list or a crawl
const KEEP_MS = 5 * 60 * 1000;
const recent = new Map(); // pages read a moment ago, so reading on after a cut does not fetch the page again

let pdfReader = null;
/** The app's own document reader (doc-text.js with pdf.js), for PDF and Office files on the web. */
async function readDocument(name, bytes) {
  const docText = require('./doc-text');
  if (/\.pdf$/i.test(name) && !pdfReader) {
    const dir = path.join(__dirname, 'vendor', 'pdfjs-6.5.438');
    pdfReader = import(pathToFileURL(path.join(dir, 'pdf.min.mjs')).href).then((m) => {
      m.GlobalWorkerOptions.workerSrc = pathToFileURL(path.join(dir, 'pdf.worker.min.mjs')).href;
      return m;
    });
    pdfReader.catch(() => { pdfReader = null; });
  }
  return docText.extract(name, new Uint8Array(bytes), { pdfjs: await pdfReader });
}

/** Options for the page tools: the whole page is read, and cut to size afterwards, so a cut can say what is left. */
function readOptions(a) {
  const o = { readDocument, maxChars: 4_000_000 };
  for (const k of ['render', 'allowRender', 'timeoutMs', 'identity', 'raw', 'images']) if (a[k] !== undefined) o[k] = a[k];
  return o;
}

/**
 * A page for the model: its text as Markdown and the facts about it. Not the raw HTML and the list of every link,
 * which were most of the answer and repeat what the text already says; `raw` or `html`, and `links`, ask for them.
 */
function pageForModel(p, a = {}) {
  const max = Math.max(1, Number(a.maxChars) || PAGE_CHARS);
  const from = Math.max(0, Number(a.offset) || 0);
  const all = p.markdown || p.text || '';
  const text = all.slice(from, from + max);
  const out = { url: p.finalUrl || p.url, status: p.status, ok: p.ok };
  if (p.finalUrl && p.finalUrl !== p.url) out.requested = p.url;
  for (const k of ['title', 'description', 'author', 'published', 'modified', 'language', 'document', 'pages', 'problem', 'note', 'error', 'renderError']) if (p[k]) out[k] = p[k];
  if (p.rendered) out.rendered = true;
  out.text = text;
  if (from + text.length < all.length) out.more = `Characters ${from} to ${from + text.length} of ${all.length}. Call again with offset ${from + text.length} to read on.`;
  if (a.links) out.links = p.links;
  if (a.raw || a.html) out.html = p.html;
  return out;
}

async function readForModel(a, read) {
  const key = JSON.stringify([a.url, a.render, a.allowRender, a.identity, a.raw, a.images]);
  const now = Date.now();
  for (const [k, v] of recent) if (now - v.at > KEEP_MS) recent.delete(k);
  let page = a.offset > 0 ? recent.get(key)?.page : null;
  if (!page) {
    page = await read();
    recent.delete(key);
    recent.set(key, { at: now, page });
    if (recent.size > 12) recent.delete(recent.keys().next().value);
  }
  return pageForModel(page, a);
}

// ---- dispatch --------------------------------------------------------------
async function makeCaller() {
  const [search, fetchMod, siteMapMod, archive, papers, images, brand, repos, gitstore, catalog, doctorMod, local,
    desktop, browser, macapps, media, docs, agents, controls, research, registry] = await Promise.all([
    mod('src/scrape/search.mjs'), mod('src/scrape/fetch.mjs'), mod('src/scrape/site_map.mjs'), mod('src/archive.mjs'),
    mod('src/papers.mjs'), mod('src/images.mjs'), mod('src/brand.mjs'), mod('src/repos.mjs'), mod('src/gitstore.mjs'),
    mod('src/catalog.mjs'), mod('src/doctor.mjs'), mod('src/local.mjs'), mod('src/desktop.mjs'), mod('src/browser.mjs'),
    mod('src/macapps.mjs'), mod('src/media.mjs'), mod('src/docs.mjs'), mod('src/agents.mjs'), mod('src/controls.mjs'),
    mod('src/research.mjs'), mod('src/registry.mjs'),
  ]);
  const call = async (name, a = {}, reg = registry) => {
    const session = a.session || 'default';
    switch (name) {
      case 'web_search': return search.webSearch(a.query, { limit: a.limit, engines: a.engines, vertical: a.vertical });
      case 'papers_search': return papers.papersSearch(a.query, a);
      case 'repo_search': return repos.repoSearch(a.query, a);
      case 'image_search': return images.imageSearch(a.query, a);
      case 'deep_research': return research.deepResearch(a.topic || a.query, a);
      case 'fetch_or_scrape': return readForModel(a, () => fetchMod.fetchOrScrape(a.url, readOptions(a)));
      case 'fetch_url': return readForModel(a, () => fetchMod.fetchPage(a.url, readOptions(a)));
      case 'fetch_urls': return (await fetchMod.fetchUrls(a.urls, { ...readOptions(a), scrape: true })).map((p) => pageForModel(p, { maxChars: LIST_CHARS, ...a }));
      case 'scrape_js': return readForModel(a, () => fetchMod.scrapeJsPage(a.url, readOptions(a)));
      case 'crawl_site': { const c = await fetchMod.crawlSite(a.url, { ...a, fetchOptions: readOptions({}) }); return { ...c, pages: c.pages.map((p) => ({ depth: p.depth, ...pageForModel(p, { maxChars: LIST_CHARS }) })) }; }
      case 'site_map': return siteMapMod.siteMap(a.url, a);
      case 'brand_profile': return brand.brandProfile(a.url, a);
      case 'archive_url': return archive.archiveUrl(a.url, a);
      case 'archive_today': return archive.archiveToday(a.url, a);
      case 'cdx_index': return archive.cdxIndex(a.pattern || a.url, a);
      case 'catalog': return catalog.loadCatalog();
      case 'catalog_call': return catalog.catalogCall(a.url, a);
      case 'catalog_discover': return catalog.catalogDiscover(a.baseUrl || a.url, a);
      case 'doctor': return doctorMod.doctor({ live: a.live !== false });
      case 'browser_open': return browser.browserOpen(a.url, { session, ...a });
      case 'browser_navigate': return browser.browserNavigate(a.url, { session, timeoutMs: a.timeoutMs });
      case 'browser_snapshot': return browser.browserSnapshot({ session });
      case 'browser_click': return browser.browserClick({ ref: a.ref, selector: a.selector }, { session });
      case 'browser_type': return browser.browserType({ ref: a.ref, selector: a.selector }, a.text ?? '', { session, clear: a.clear !== false });
      case 'browser_fill_form': return browser.browserFillForm(a.fields || [], { session });
      case 'browser_press': return browser.browserPress(a.keys || a.key, { session });
      case 'browser_evaluate': return browser.browserEvaluate(a.expression || a.js, { session });
      case 'browser_wait_for': return browser.browserWaitFor(a.text || a.selector, { session, timeoutMs: a.timeoutMs });
      case 'browser_screenshot': return browser.browserScreenshot(a.path || null, { session, fullPage: !!a.fullPage });
      case 'browser_upload': return browser.browserUpload({ ref: a.ref, selector: a.selector }, a.files || [], { session });
      case 'browser_download': return browser.browserDownload(a.url, a.path || null, { session });
      case 'browser_handoff': return browser.browserHandoff(a.message, { session });
      case 'browser_close': return browser.browserClose({ session });
      case 'computer_access': return macapps.computerAccess();
      case 'desktop_bash': return { output: local.desktopBash(a.command, { cwd: a.cwd || process.cwd(), timeoutMs: a.timeoutMs || 120000 }) };
      case 'desktop_bash_list': return desktop.bashList();
      case 'desktop_bash_output': return desktop.bashOutput(a.id, a);
      case 'desktop_bash_write': return desktop.bashWrite(a.id, a.input ?? '');
      case 'desktop_bash_kill': return desktop.bashKill(a.id);
      case 'desktop_call': return call(a.name, a.args || {}, reg);
      case 'desktop_diagnostics': return desktop.desktopDiagnostics(a.path || process.cwd());
      case 'desktop_read': return local.desktopRead(a.path, a);
      case 'desktop_write': return local.desktopWrite(a.path, a.content ?? '');
      case 'desktop_edit': return local.desktopEdit(a.path, a.oldString ?? a.old, a.newString ?? a.new, a);
      case 'desktop_glob': return local.desktopGlob(a.pattern, { cwd: a.cwd || process.cwd(), limit: a.limit });
      case 'desktop_grep': return local.desktopGrep(a.pattern, a);
      case 'desktop_search': return desktop.desktopSearch(a.query, a);
      case 'desktop_search_code': return desktop.desktopSearchCode(a.query, a);
      case 'desktop_search_literal': return desktop.desktopSearchLiteral(a.text ?? a.query, a);
      case 'desktop_find_symbol': return desktop.findSymbol(a.name, a);
      case 'desktop_find_references': return desktop.findReferences(a.name, a);
      case 'desktop_impact_of': return desktop.impactOf(a.name, a);
      case 'desktop_outline': return desktop.fileOutline(a.path);
      case 'desktop_search_tools': return desktop.desktopSearchTools(a.query || '', registry.TOOLS);
      case 'mac_attach': return macapps.macAttach(a.app, { session });
      case 'mac_open': return macapps.macOpen(a.app, { session });
      case 'mac_close': return macapps.macClose({ session });
      case 'mac_snapshot': return macapps.macSnapshot({ session, app: a.app });
      case 'mac_screenshot': return macapps.macScreenshot(a.path || null, { session, app: a.app });
      case 'mac_act': return macapps.macAct(a.action, { session, elementIndex: a.elementIndex ?? a.index, text: a.text, value: a.value, app: a.app });
      case 'mac_script': return macapps.macScript(a.script || a.code, a);
      case 'route': return macapps.route(a.goal, a);
      case 'superbot_report_bug': return macapps.superbotReportBug(a);
      case 'image_gen': return media.imageGen(a.prompt, a);
      case 'video_gen': return media.videoGen(a.prompt, a);
      case 'audio_gen': return media.audioGen(a.text || a.prompt, a);
      case 'model3d_gen': return media.model3dGen(a.prompt, a);
      case 'document_generate': return docs.documentGenerate(a, { ...a, out: a.out || a.path });
      case 'document_edit': return docs.documentEdit(a.path, a.edits || [{ find: a.find, replace: a.replace, all: a.all }], a);
      case 'document_convert': return docs.documentConvert(a.path, a);
      case 'pdf_to_spec': return docs.pdfToSpec(a.path);
      case 'read_attachment': return docs.readAttachment(a.path);
      case 'read_file': return { path: a.path, content: local.desktopRead(a.path, a).content };
      case 'file_search': return { results: local.fileSearch(a.name, a) };
      case 'google_export': return docs.googleExport(a.path, a);
      case 'show_in_files': return local.showInFiles(a.path);
      case 'git_ingest': return gitstore.gitIngest(a.repo || a.repoUrl, a);
      case 'git_repos': return gitstore.gitRepos();
      case 'git_read': return { content: gitstore.gitRead(a.repo, a.path, a) };
      case 'git_search': return gitstore.gitSearch(a.repo, a.pattern, a);
      case 'git_forget': return gitstore.gitForget(a.repo);
      case 'github_api': return githubApi(a);
      case 'x_build': return agents.xBuild(a.spec || a, a);
      case 'adapter_call': return agents.adapterCall(a.slug, a.args || {});
      case 'search_tools': return agents.searchToolsCatalog(a.query || '');
      case 'service_call': return agents.serviceCall(a.host, a);
      case 'mcp_sign_in': return agents.mcpSignIn(a.server);
      case 'delegate': return agents.delegate(a.prompt, a);
      case 'delegate_send': return agents.delegateSend(a.id, a.message);
      case 'delegate_collect': return agents.delegateCollect(a.id, { waitMs: a.waitMs || 0 });
      case 'delegate_close': return agents.delegateClose(a.id);
      case 'list_agents': return agents.listAgents();
      case 'read_agent': return agents.readAgent(a.id);
      case 'message_agent': return agents.messageAgent(a.id, a.message);
      case 'interrupt_agent': return agents.interruptAgent(a.id);
      case 'peer_list': return agents.peerList();
      case 'peer_claim': return agents.peerClaim(a.projectPath, a.files || []);
      case 'peer_send': return agents.peerSend(a.peer || a.id, a.message);
      case 'resume_when': return agents.resumeWhen(a, a);
      case 'memory': return a.action === 'add' ? controls.memoryAddIfMissing(a.text) : local.memoryRead();
      case 'forget': {
        const before = local.memoryRead();
        const after = before.filter((e) => String(e.id) !== String(a.id));
        local.memoryWrite(after);
        return { removed: before.length - after.length };
      }
      case 'rule_edit': return controls.ruleEdit(a.action || 'list', a.text, a);
      case 'skill': return controls.skill(a.action || 'list', a.id, a);
      case 'skill_edit': return controls.skill(a.action || 'save', a.id, a);
      case 'pin_context': return controls.pinContext(a.text || a.action || 'list', a);
      case 'todo_read': return local.todoRead();
      case 'todo_write': return local.todoWrite(a.todos || []);
      case 'plan': return { steps: a.steps || [] };
      case 'share_with_user': return controls.shareWithUser(a.text);
      case 'show_in_terminal': return macapps.showInTerminal(a.command);
      case 'record_stop_order': return controls.recordStopOrder(a.order || a.text);
      case 'Agent': return agents.agentRun(a.prompt, a);
      case 'ToolSearch': return controls.toolSearch(a.query, registry.TOOLS);
      default: throw new Error('tool "' + name + '" has no local implementation');
    }
  };
  return call;
}

async function githubApi(a) {
  const apiPath = a.path;
  if (!apiPath) throw new Error('an API path is required (e.g. /repos/nodejs/node)');
  const url = /^https?:\/\//.test(apiPath) ? apiPath : 'https://api.github.com' + (apiPath.startsWith('/') ? apiPath : '/' + apiPath);
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'superbot-tools/1.0' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = 'Bearer ' + process.env.GITHUB_TOKEN;
  if (a.body != null) headers['Content-Type'] = 'application/json';
  const response = await fetch(url, {
    method: a.method || (a.body != null ? 'POST' : 'GET'),
    headers,
    body: a.body != null ? (typeof a.body === 'string' ? a.body : JSON.stringify(a.body)) : undefined,
    signal: AbortSignal.timeout(a.timeoutMs || 20000),
  });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { url, status: response.status, data };
}

// ---- MCP stdio server ------------------------------------------------------
function serve(tools, call, registry) {
  let input = '';
  const write = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async (chunk) => {
    input += chunk;
    let i;
    while ((i = input.indexOf('\n')) >= 0) {
      const line = input.slice(0, i).trim();
      input = input.slice(i + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (!m || !m.method) continue;
      try {
        let result;
        if (m.method === 'initialize') result = { protocolVersion: (m.params && m.params.protocolVersion) || '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'exyle-superbot-tools', version: '1.0.0' } };
        else if (m.method === 'ping') result = {};
        else if (m.method === 'tools/list') result = { tools };
        else if (m.method === 'tools/call') {
          const p = m.params || {};
          if (!registry.findTool(p.name)) throw new Error('Unknown tool: ' + p.name);
          try {
            const value = await call(p.name, p.arguments || {});
            const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
            result = { content: [{ type: 'text', text }] };
          } catch (e) {
            result = { content: [{ type: 'text', text: String((e && e.message) || e) }], isError: true };
          }
        } else if (m.id != null) throw new Error('Unsupported method: ' + m.method);
        else continue;
        if (m.id != null) write({ jsonrpc: '2.0', id: m.id, result });
      } catch (e) {
        if (m.id != null) write({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: String((e && e.message) || e) } });
      }
    }
  });
}

async function main() {
  const si = process.argv.indexOf('--state-dir');
  if (si > 0 && process.argv[si + 1]) {
    process.env.SUPERBOT_TOOLS_STATE = path.resolve(process.argv[si + 1]);
    // Keep the repo cache beside the rest of the state too.
    process.env.SUPERBOT_TOOLS_CACHE = path.join(path.resolve(process.argv[si + 1]), 'repos');
  }
  const registry = await mod('src/registry.mjs');
  const tools = toolList(registry);
  const call = await makeCaller();
  if (process.argv.includes('--self-test')) {
    console.log(JSON.stringify({ ok: true, tools: tools.length }));
    return;
  }
  serve(tools, call, registry);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
    process.exit(1);
  });
}

module.exports = { SCHEMAS, LOOK_TOOLS, ACT_TOOLS, toolList, makeCaller };
