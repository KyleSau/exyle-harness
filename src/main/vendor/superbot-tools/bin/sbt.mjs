#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { webSearch, searchNews } from '../src/scrape/search.mjs';
import { fetchOrScrape, fetchUrls, crawlSite, fetchPage, scrapeJsPage } from '../src/scrape/fetch.mjs';
import { siteMap } from '../src/scrape/site_map.mjs';
import { archiveUrl, cdxIndex, archiveToday } from '../src/archive.mjs';
import { papersSearch } from '../src/papers.mjs';
import { imageSearch } from '../src/images.mjs';
import { brandProfile } from '../src/brand.mjs';
import { repoSearch } from '../src/repos.mjs';
import { gitIngest, gitRepos, gitRead, gitSearch, gitForget } from '../src/gitstore.mjs';
import { loadCatalog, catalogCall, catalogDiscover } from '../src/catalog.mjs';
import { doctor } from '../src/doctor.mjs';
import {
  desktopRead, desktopWrite, desktopEdit, desktopGlob, desktopGrep,
  desktopBash, fileSearch, showInFiles, todoRead, todoWrite, memoryRead, memoryWrite,
} from '../src/local.mjs';
import { TOOLS, CATEGORIES, findTool } from '../src/registry.mjs';
import {
  browserOpen, browserNavigate, browserSnapshot, browserClick, browserType, browserFillForm,
  browserPress, browserEvaluate, browserWaitFor, browserScreenshot, browserUpload, browserDownload,
  browserHandoff, browserClose, browserSessions,
} from '../src/browser.mjs';
import {
  bashStart, bashList, bashOutput, bashWrite, bashKill, desktopDiagnostics, desktopSearchCode,
  desktopSearchLiteral, findSymbol, findReferences, impactOf, fileOutline, desktopSearch as desktopSearchStores,
  desktopSearchTools,
} from '../src/desktop.mjs';
import {
  macAttach, macOpen, macClose, macSnapshot, macAct, macScreenshot, macScript, computerAccess, route, superbotReportBug, showInTerminal,
} from '../src/macapps.mjs';
import { imageGen, videoGen, audioGen, model3dGen } from '../src/media.mjs';
import {
  documentGenerate, documentEdit, documentConvert, pdfToSpec, readAttachment, googleExport,
} from '../src/docs.mjs';
import {
  delegate, delegateCollect, delegateSend, delegateClose, listAgents, readAgent, messageAgent, interruptAgent,
  peerList, peerClaim, peerSend, resumeWhen, xBuild, searchToolsCatalog, adapterCall, serviceCall, mcpSignIn, agentRun,
} from '../src/agents.mjs';
import { ruleEdit, skill, pinContext, shareWithUser, recordStopOrder, toolSearch, memoryAddIfMissing } from '../src/controls.mjs';
import { deepResearch } from '../src/research.mjs';


const USAGE = `superbot tools (sbt) - local counterparts to the 113 Superbot tools

Registry:
  sbt list [--category NAME] [--status implemented|partial|hosted] [--json]
  sbt info <tool>
  sbt doctor [--offline]

Search and scrape:
  sbt search <query> [--limit N] [--engines id,id] [--json]
  sbt news <query> [--limit N] [--json]
  sbt papers <query> [--limit N] [--source openalex,arxiv,crossref] [--json]
  sbt repos <query> [--limit N] [--json]
  sbt images <query> [--limit N] [--json]
  sbt fetch <url> [--render] [--identity name] [--raw] [--json]
  sbt fetch-url <url> [--identity name] [--links] [--raw] [--json]
  sbt fetch-urls <url...> [--render] [--json]
  sbt crawl <url> [--pages N] [--depth N] [--json]
  sbt scrape-js <url> [--html] [--max-chars N] [--json]
  sbt site-map <url> [--search text] [--limit N] [--json]
  sbt brand <url> [--json]
  sbt archive <url> [--timestamp YYYYMMDD] [--json]
  sbt archive-today <url> [--capture] [--json]
  sbt cdx <url-pattern> [--limit N] [--from YYYYMMDD] [--to YYYYMMDD] [--json]
  sbt catalog [--json]
  sbt catalog-call <url> [--method M] [--body JSON] [--json]
  sbt catalog-discover <base-url> [--json]

Git:
  sbt git-ingest <repo-url|owner/name> [--name NAME]
  sbt git-repos
  sbt git-read <repo> <path>
  sbt git-search <repo> <pattern> [--literal]
  sbt git-forget <repo>
  sbt github-api <path> [--method M] [--body JSON] [--json]

Local files:
  sbt read <path> [--offset N] [--limit N]
  sbt write <path> --content TEXT        (or: echo text | sbt write <path>)
  sbt edit <path> <old> <new> [--all]
  sbt glob <pattern> [--cwd DIR]
  sbt grep <pattern> [path] [--literal]
  sbt search-files <name>
  sbt show <path>
  sbt desktop-bash <command...>

State:
  sbt todo read
  sbt todo write <text...> | add <text> | done <id>
  sbt memory list | search <text> | add <text> | forget <id>
  sbt plan <step...>
  sbt deep-research <topic> [--limit N] [--json]

Browser sessions:
  sbt browser open [url] [--session NAME]
  sbt browser navigate <url> | snapshot | click <ref|selector> | type <ref|selector> <text>
  sbt browser fill <ref>=<text> ... | press <combo> | eval <js> | wait <text|selector>
  sbt browser screenshot [path] [--full] | upload <ref> <file...> | download <url> [path]
  sbt browser handoff [message] | close | sessions

Desktop extras:
  sbt bash-run <command...> [--name N] [--cwd DIR]     (background task)
  sbt bash-list | bash-output <id> [--lines N] | bash-write <id> <text...> | bash-kill <id>
  sbt diagnostics [path] | search-code <query> [path] | search-literal <text> [path]
  sbt find-symbol <name> | find-references <name> | impact <name> | outline <file>
  sbt search-tools [query] | call <tool> [json-args] | search-store <store> <query>

Native Mac apps:
  sbt mac open <app> | attach <app> | close | snapshot | screenshot [path]
  sbt mac act <click|type|set_value|focus> <index> [text] | script <code> [--js]
  sbt computer-access | route <goal> | bug-report <title> [--details TEXT] | terminal <command...>

Media (provider keys in env: OPENAI_API_KEY, TRIPO_API_KEY):
  sbt image-gen <prompt> [--size S] [--out PATH] | video-gen <prompt> [--seconds N]
  sbt audio-gen <text> [--voice V] | model3d-gen <prompt>

Documents:
  sbt doc-gen <spec.json|-> [--out PATH] [--format F]   (md txt html pdf docx xlsx pptx)
  sbt doc-edit <path> <find> <replace> [--out PATH] [--all]
  sbt doc-convert <path> [--out PATH] | pdf-to-spec <path> | read-file <path> | google-export <path>

Agents and integrations:
  sbt x-build <spec.json|-> [--out DIR] | adapters [query] | adapter-call <slug> [json-args]
  sbt service-call <host> --plan FILE | mcp-sign-in <server>
  sbt delegate <prompt> [--command CMD] | delegate-list | delegate-collect <id> [--wait MS]
  sbt delegate-send <id> <message...> | delegate-close <id>
  sbt agents | agent-read <id> | agent-message <id> <message...> | agent-interrupt <id>
  sbt peers | peer-claim <projectPath> <file...> | peer-send <peer> <message...>
  sbt resume-when file <path> | url <url> [--contains TEXT] | command <cmd> [--timeout MS]

Host controls:
  sbt rules [list|add <text>|remove <id|text>] | skill [list|get <id>|save <id>|remove <id>]
  sbt pin [text...|list|clear] | share <text...> | stop-order <text...> | tool-search <query>
`;

const VALUE_FLAGS = new Set([
  '--limit', '--engines', '--identity', '--max-chars', '--pages', '--depth', '--search', '--timeout',
  '--source', '--timestamp', '--from', '--to', '--method', '--body', '--name', '--cwd', '--offset', '--content', '--category', '--status',
  '--session', '--wait', '--plan', '--details', '--out', '--format', '--folder', '--command', '--voice', '--seconds', '--size', '--contains', '--publish-dir', '--app', '--lines', '--label',
]);

function parseArgs(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) flags[arg.slice(0, eq)] = arg.slice(eq + 1);
      else if (VALUE_FLAGS.has(arg)) {
        i += 1;
        if (i >= argv.length) throw new Error('missing value for ' + arg);
        flags[arg] = argv[i];
      } else flags[arg] = true;
    } else rest.push(arg);
  }
  return { flags, rest };
}

function out(value) {
  console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

function printSearch(result) {
  if (result.results.length === 0) console.log('No results.');
  for (const r of result.results) {
    console.log(r.rank + '. ' + r.title);
    console.log('   ' + r.url);
    if (r.snippet) console.log('   ' + r.snippet);
    console.log('   [' + r.engines.join(', ') + '] score=' + r.score + (r.publishedAt ? ' published=' + r.publishedAt : ''));
    console.log('');
  }
  for (const note of result.notes) console.log('Note: ' + note);
  console.log('(' + result.vertical + ' search, ' + result.elapsedMs + ' ms, ' + result.results.length + ' fused results)');
}

function printFetch(page) {
  console.log((page.title || '(untitled)') + '\n' + page.finalUrl);
  console.log('status=' + page.status + ' identity=' + page.identity + ' rendered=' + page.rendered + ' chars=' + page.text.length + ' elapsed=' + page.elapsedMs + 'ms' + (page.wall ? ' wall=true' : ''));
  if (page.error) console.log('error: ' + page.error);
  console.log('---');
  console.log(page.text);
}

function readPath(path, flags) {
  if (/\.pdf$/i.test(path)) {
    try {
      return execFileSync('pdftotext', ['-layout', path, '-'], { encoding: 'utf8', maxBuffer: 30 * 1024 * 1024 });
    } catch (error) {
      throw new Error('could not read PDF with pdftotext: ' + (error.message || error));
    }
  }
  return desktopRead(path, {
    offset: flags['--offset'] ? Number(flags['--offset']) : 0,
    limit: flags['--limit'] ? Number(flags['--limit']) : 4000,
  }).content;
}

function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    console.log(USAGE);
    return;
  }
  const command = argv[0];
  const { flags, rest } = parseArgs(argv.slice(1));
  const json = !!flags['--json'];
  const query = rest.join(' ').trim();

  if (command === 'list') {
    let list = TOOLS;
    if (flags['--category']) list = list.filter((t) => t.category.toLowerCase().includes(String(flags['--category']).toLowerCase()));
    if (flags['--status']) list = list.filter((t) => t.status === flags['--status']);
    if (json) return out(list);
    let current = '';
    for (const t of list) {
      if (t.category !== current) {
        current = t.category;
        console.log('\n' + current);
      }
      console.log('  ' + t.name.padEnd(24) + t.status.padEnd(13) + (t.command || ''));
    }
    console.log('\n' + list.length + ' tools (' + TOOLS.filter((t) => t.status === 'implemented').length + ' implemented, ' + TOOLS.filter((t) => t.status === 'partial').length + ' partial, ' + TOOLS.filter((t) => t.status === 'hosted').length + ' hosted in Superbot).');
    return;
  }

  if (command === 'info') {
    const tool = findTool(rest[0]);
    if (!tool) throw new Error('unknown tool "' + rest[0] + '"');
    out(tool);
    return;
  }

  if (command === 'doctor') {
    const report = await doctor({ live: !flags['--offline'] });
    out(report);
    return;
  }

  if (command === 'search' || command === 'news') {
    if (!query) throw new Error('a search query is required');
    const vertical = command === 'news' || flags['--news'] ? 'news' : 'web';
    const engines = flags['--engines'] ? String(flags['--engines']).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const limit = flags['--limit'] ? Number(flags['--limit']) : 10;
    const result = vertical === 'news' && command === 'news'
      ? await searchNews(query, { limit, engines })
      : await webSearch(query, { vertical, limit, engines });
    if (json) out(result);
    else printSearch(result);
    if (result.results.length === 0) process.exitCode = 1;
    return;
  }

  if (command === 'papers' || command === 'repos' || command === 'images') {
    if (!query) throw new Error('a query is required');
    const limit = flags['--limit'] ? Number(flags['--limit']) : 8;
    if (command === 'papers') {
      const sources = flags['--source'] ? String(flags['--source']).split(',').map((s) => s.trim()) : undefined;
      const result = await papersSearch(query, { limit, ...(sources ? { sources } : {}) });
      if (json) return out(result);
      result.results.forEach((r, i) => {
        console.log((i + 1) + '. ' + r.title + ' (' + (r.year || 'n.d.') + ')');
        console.log('   ' + r.url);
        if (r.authors && r.authors.length) console.log('   ' + r.authors.join(', ') + (r.citations != null ? ' | cited ' + r.citations : '') + ' | ' + r.source);
        if (r.abstract) console.log('   ' + r.abstract.slice(0, 200));
        console.log('');
      });
      for (const note of result.notes) console.log('Note: ' + note);
      return;
    }
    if (command === 'repos') {
      const result = await repoSearch(query, { limit });
      if (json) return out(result);
      result.results.forEach((r, i) => {
        console.log((i + 1) + '. ' + r.fullName + '  ★ ' + r.stars + (r.language ? '  [' + r.language + ']' : ''));
        console.log('   ' + r.url);
        if (r.description) console.log('   ' + r.description);
        console.log('');
      });
      return;
    }
    const result = await imageSearch(query, { limit });
    if (json) return out(result);
    result.results.forEach((r, i) => {
      console.log((i + 1) + '. ' + r.title);
      console.log('   ' + r.imageUrl);
      if (r.pageUrl) console.log('   page: ' + r.pageUrl);
    });
    for (const note of result.notes) console.log('Note: ' + note);
    return;
  }

  if (command === 'brand') {
    const url = rest[0];
    if (!url) throw new Error('a URL is required');
    const result = await brandProfile(url, { timeoutMs: flags['--timeout'] ? Number(flags['--timeout']) : 15000 });
    if (json) return out(result);
    console.log('name: ' + result.name);
    console.log('title: ' + result.title);
    console.log('description: ' + result.description);
    console.log('colors: ' + result.colors.join(', '));
    console.log('logos:\n  ' + result.logos.join('\n  '));
    return;
  }

  if (command === 'archive') {
    const url = rest[0];
    if (!url) throw new Error('a URL is required');
    const result = await archiveUrl(url, { timestamp: flags['--timestamp'] || null, includeText: !flags['--no-text'] });
    if (json) return out(result);
    if (!result.available) {
      console.log('not archived: ' + url);
      process.exitCode = 1;
      return;
    }
    console.log('snapshot: ' + result.snapshotUrl + ' (' + result.timestamp + ')');
    if (result.title) console.log('title: ' + result.title);
    if (result.text) console.log('---\n' + result.text.slice(0, 4000));
    if (result.note) console.log('Note: ' + result.note);
    return;
  }

  if (command === 'archive-today') {
    const url = rest[0];
    if (!url) throw new Error('a URL is required');
    const result = await archiveToday(url, { capture: !!flags['--capture'] });
    if (json) return out(result);
    out(result);
    return;
  }

  if (command === 'cdx') {
    const pattern = rest[0];
    if (!pattern) throw new Error('a URL pattern is required');
    const rows = await cdxIndex(pattern, {
      limit: flags['--limit'] ? Number(flags['--limit']) : 20,
      from: flags['--from'] || null,
      to: flags['--to'] || null,
      filter: flags['--filter'] || null,
      collapse: flags['--collapse'] || null,
    });
    if (json) return out(rows);
    if (!rows.length) console.log('no captures');
    for (const row of rows) console.log(row.timestamp + ' ' + row.statuscode + ' ' + row.original);
    return;
  }

  if (command === 'catalog') {
    out(loadCatalog());
    return;
  }

  if (command === 'catalog-call') {
    const url = rest[0];
    if (!url) throw new Error('a URL is required');
    const result = await catalogCall(url, { method: flags['--method'] || 'GET', body: flags['--body'] ?? null });
    out(result);
    return;
  }

  if (command === 'catalog-discover') {
    const url = rest[0];
    if (!url) throw new Error('a base URL is required');
    out(await catalogDiscover(url));
    return;
  }

  if (command === 'git-ingest') {
    const target = rest[0];
    if (!target) throw new Error('a repo URL or owner/name is required');
    const result = gitIngest(target, { name: flags['--name'] || null });
    if (json) return out(result);
    console.log((result.updated ? 'updated ' : 'cloned ') + result.name + ' -> ' + result.path);
    return;
  }

  if (command === 'git-repos') {
    const list = gitRepos();
    if (json) return out(list);
    if (!list.length) console.log('no cached repos');
    for (const r of list) console.log(r.name + '\t' + r.path);
    return;
  }

  if (command === 'git-read') {
    if (rest.length < 2) throw new Error('usage: sbt git-read <repo> <path>');
    const text = gitRead(rest[0], rest.slice(1).join(' '));
    if (json) return out({ repo: rest[0], path: rest.slice(1).join(' '), content: text });
    console.log(text);
    return;
  }

  if (command === 'git-search') {
    if (rest.length < 2) throw new Error('usage: sbt git-search <repo> <pattern>');
    const hits = gitSearch(rest[0], rest.slice(1).join(' '), { literal: !!flags['--literal'] });
    if (json) return out(hits);
    for (const h of hits) console.log(h.file + ':' + h.line + ': ' + h.text);
    return;
  }

  if (command === 'git-forget') {
    if (!rest[0]) throw new Error('usage: sbt git-forget <repo>');
    out(gitForget(rest[0]));
    return;
  }

  if (command === 'github-api') {
    const apiPath = rest[0];
    if (!apiPath) throw new Error('an API path is required (e.g. /repos/nodejs/node)');
    const url = /^https?:\/\//.test(apiPath) ? apiPath : 'https://api.github.com' + (apiPath.startsWith('/') ? apiPath : '/' + apiPath);
    const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'superbot-tools/1.0' };
    if (process.env.GITHUB_TOKEN) headers.Authorization = 'Bearer ' + process.env.GITHUB_TOKEN;
    if (flags['--body'] != null) headers['Content-Type'] = 'application/json';
    const response = await fetch(url, {
      method: flags['--method'] || (flags['--body'] != null ? 'POST' : 'GET'),
      headers,
      body: flags['--body'] != null ? String(flags['--body']) : undefined,
      signal: AbortSignal.timeout(flags['--timeout'] ? Number(flags['--timeout']) : 20000),
    });
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    out({ url, status: response.status, data });
    if (!response.ok) process.exitCode = 1;
    return;
  }

  if (command === 'fetch') {
    const url = rest[0];
    if (!url) throw new Error('a URL is required');
    const maxChars = flags['--max-chars'] ? Number(flags['--max-chars']) : 400000;
    const page = flags['--render']
      ? await fetchOrScrape(url, { render: true, renderOptions: { timeoutMs: 30000 } })
      : await fetchOrScrape(url, { identity: flags['--identity'] || null, fetchOptions: { maxChars, raw: !!flags['--raw'] } });
    if (json) out(page);
    else printFetch(flags['--max-chars'] ? page : { ...page, text: page.text.slice(0, 8000) });
    if (!page.ok) process.exitCode = 1;
    return;
  }

  if (command === 'fetch-url') {
    const url = rest[0];
    if (!url) throw new Error('a URL is required');
    const maxChars = flags['--max-chars'] ? Number(flags['--max-chars']) : 400000;
    const page = await fetchPage(url, {
      identity: flags['--identity'] || null,
      maxChars,
      raw: !!flags['--raw'],
      timeoutMs: flags['--timeout'] ? Number(flags['--timeout']) : 15000,
    });
    if (json) out(page);
    else if (flags['--links']) {
      for (const link of page.links) console.log((link.text ? link.text + ' — ' : '') + link.url);
    } else {
      printFetch(flags['--max-chars'] ? page : { ...page, text: page.text.slice(0, 8000) });
    }
    if (!page.ok) process.exitCode = 1;
    return;
  }

  if (command === 'fetch-urls') {
    if (!rest.length) throw new Error('at least one URL is required');
    const pages = await fetchUrls(rest, flags['--render'] ? { render: true } : {});
    if (json) out(pages);
    else {
      for (const p of pages) console.log((p.ok ? 'OK ' : 'ERR ') + (p.status ?? '-') + ' ' + (p.title || '(untitled)') + ' <- ' + p.url + ' (' + (p.text ? p.text.length : 0) + ' chars)');
    }
    if (pages.some((p) => !p.ok)) process.exitCode = 1;
    return;
  }

  if (command === 'crawl') {
    const url = rest[0];
    if (!url) throw new Error('a URL is required');
    const result = await crawlSite(url, {
      maxPages: flags['--pages'] ? Number(flags['--pages']) : 20,
      maxDepth: flags['--depth'] ? Number(flags['--depth']) : 2,
    });
    if (json) out(result);
    else {
      for (const p of result.pages) console.log((p.ok ? 'OK ' : 'ERR ') + (p.status ?? '-') + ' depth=' + p.depth + ' ' + (p.title || '(untitled)') + ' <- ' + p.url);
      console.log('crawled ' + result.crawled + ' page(s)');
    }
    return;
  }

  if (command === 'scrape-js') {
    const url = rest[0];
    if (!url) throw new Error('a URL is required');
    const page = await scrapeJsPage(url, { timeoutMs: flags['--timeout'] ? Number(flags['--timeout']) : 30000 });
    if (json) out(page);
    else if (flags['--html']) console.log(page.html);
    else printFetch({ ...page, text: page.text.slice(0, flags['--max-chars'] ? Number(flags['--max-chars']) : 8000) });
    return;
  }

  if (command === 'site-map') {
    const url = rest[0];
    if (!url) throw new Error('a URL is required');
    const result = await siteMap(url, {
      search: flags['--search'] ? String(flags['--search']) : '',
      limit: flags['--limit'] ? Number(flags['--limit']) : 100,
      allowLocal: !!flags['--allow-local'],
      timeoutMs: flags['--timeout'] ? Number(flags['--timeout']) : 45000,
    });
    if (json) out(result);
    else {
      for (const u of result.urls) console.log(u);
      for (const note of result.notes) console.log('Note: ' + note);
    }
    if (result.urls.length === 0) process.exitCode = 1;
    return;
  }

  if (command === 'read') {
    if (!rest[0]) throw new Error('a path is required');
    console.log(readPath(rest[0], flags));
    return;
  }

  if (command === 'write') {
    if (!rest[0]) throw new Error('a path is required');
    const content = flags['--content'] != null ? String(flags['--content']) : readStdin();
    if (!content && process.stdin.isTTY) throw new Error('pass --content TEXT or pipe the content on stdin');
    out(desktopWrite(rest[0], content));
    return;
  }

  if (command === 'edit') {
    if (rest.length < 3) throw new Error('usage: sbt edit <path> <old> <new> [--all]');
    out(desktopEdit(rest[0], rest[1], rest[2], { all: !!flags['--all'] }));
    return;
  }

  if (command === 'glob') {
    if (!rest[0]) throw new Error('a pattern is required');
    const matches = desktopGlob(rest[0], { cwd: flags['--cwd'] || process.cwd(), limit: flags['--limit'] ? Number(flags['--limit']) : 200 });
    if (json) return out(matches);
    for (const m of matches) console.log(m);
    return;
  }

  if (command === 'grep') {
    if (!rest[0]) throw new Error('a pattern is required');
    const hits = desktopGrep(rest[0], { path: rest[1] || process.cwd(), literal: !!flags['--literal'], limit: flags['--limit'] ? Number(flags['--limit']) : 100 });
    if (json) return out(hits);
    for (const h of hits) console.log(h.file + ':' + h.line + ': ' + h.text);
    return;
  }

  if (command === 'search-files') {
    if (!query) throw new Error('a file name is required');
    for (const p of fileSearch(query)) console.log(p);
    return;
  }

  if (command === 'show') {
    if (!rest[0]) throw new Error('a path is required');
    out(showInFiles(rest[0]));
    return;
  }

  if (command === 'desktop-bash') {
    if (!query) throw new Error('a command is required');
    process.stdout.write(desktopBash(query, { cwd: flags['--cwd'] || process.cwd() }));
    return;
  }

  if (command === 'todo') {
    const action = rest[0];
    if (action === 'read' || !action) {
      out(todoRead());
      return;
    }
    if (action === 'write') {
      out(todoWrite(rest.slice(1)));
      return;
    }
    if (action === 'add') {
      const list = todoRead();
      list.push({ id: list.length ? Math.max(...list.map((t) => t.id)) + 1 : 1, text: rest.slice(1).join(' '), done: false });
      out(todoWrite(list));
      return;
    }
    if (action === 'done') {
      const list = todoRead().map((t) => (String(t.id) === String(rest[1]) ? { ...t, done: true } : t));
      out(todoWrite(list));
      return;
    }
    throw new Error('unknown todo action: ' + action);
  }

  if (command === 'memory') {
    const action = rest[0];
    const entries = memoryRead();
    if (action === 'list' || !action) {
      out(entries);
      return;
    }
    if (action === 'search') {
      const term = rest.slice(1).join(' ').toLowerCase();
      out(entries.filter((e) => e.text.toLowerCase().includes(term)));
      return;
    }
    if (action === 'add') {
      const text = rest.slice(1).join(' ').trim();
      if (!text) throw new Error('usage: sbt memory add <text>');
      const entry = { id: entries.length ? Math.max(...entries.map((e) => e.id)) + 1 : 1, text, addedAt: new Date().toISOString() };
      entries.push(entry);
      memoryWrite(entries);
      out(entry);
      return;
    }
    if (action === 'forget') {
      const remaining = entries.filter((e) => String(e.id) !== String(rest[1]));
      memoryWrite(remaining);
      out({ removed: entries.length - remaining.length });
      return;
    }
    throw new Error('unknown memory action: ' + action);
  }

  if (command === 'plan') {
    if (!rest.length) throw new Error('usage: sbt plan <step...>');
    rest.forEach((step, i) => console.log((i + 1) + '. ' + step));
    return;
  }


  if (command === 'deep-research') {
    if (!query) throw new Error('a topic is required');
    const result = await deepResearch(query, { limit: flags['--limit'] ? Number(flags['--limit']) : 4 });
    if (json) return out(result);
    console.log(result.report);
    if (result.notes.length) console.log('\nNotes: ' + result.notes.join('; '));
    return;
  }

  if (command === 'browser') {
    const action = rest[0];
    const session = flags['--session'] ? String(flags['--session']) : 'default';
    const arg = (i) => rest[i];
    let result;
    if (action === 'open') result = await browserOpen(arg(1) || null, { session });
    else if (action === 'navigate') result = await browserNavigate(arg(1), { session });
    else if (action === 'snapshot') result = await browserSnapshot({ session });
    else if (action === 'click') {
      const t = arg(1);
      result = await browserClick(t.startsWith('#') || t.startsWith('.') || t.startsWith('[') ? { selector: t } : { ref: t }, { session });
    } else if (action === 'type') {
      const t = arg(1);
      const text = rest.slice(2).join(' ');
      result = await browserType(t.startsWith('#') || t.startsWith('.') || t.startsWith('[') ? { selector: t } : { ref: t }, text, { session, clear: !flags['--append'] });
    } else if (action === 'fill') {
      const fields = rest.slice(1).map((pair) => {
        const eq = pair.indexOf('=');
        if (eq === -1) throw new Error('fill takes selector=text pairs');
        return { selector: pair.slice(0, eq), value: pair.slice(eq + 1) };
      });
      result = await browserFillForm(fields, { session });
    } else if (action === 'press') result = await browserPress(arg(1), { session });
    else if (action === 'eval' || action === 'evaluate') result = await browserEvaluate(rest.slice(1).join(' '), { session });
    else if (action === 'wait') result = await browserWaitFor(arg(1), { session, timeoutMs: flags['--timeout'] ? Number(flags['--timeout']) : 10000 });
    else if (action === 'screenshot') result = await browserScreenshot(arg(1) || null, { session, fullPage: !!flags['--full'] });
    else if (action === 'upload') result = await browserUpload({ selector: arg(1) }, rest.slice(2), { session });
    else if (action === 'download') result = await browserDownload(arg(1), arg(2) || null, { session });
    else if (action === 'handoff') result = await browserHandoff(rest.slice(1).join(' '), { session });
    else if (action === 'close') result = await browserClose({ session });
    else if (action === 'sessions') result = browserSessions();
    else throw new Error('unknown browser action "' + action + '"');
    if (json) return out(result);
    if (result?.elements) {
      console.log((result.title || '(untitled)') + '  ' + (result.url || ''));
      console.log(result.text ? result.text.slice(0, 1500) : '');
      for (const el of result.elements) console.log('  ' + el.ref.padEnd(5) + el.tag.padEnd(8) + (el.label || (el.href ? el.href : '')).slice(0, 100));
    } else if (result?.report) console.log(result.report);
    else out(result);
    return;
  }

  if (command === 'bash-run') {
    if (!query) throw new Error('a command is required');
    const result = bashStart(query, { cwd: flags['--cwd'] || process.cwd(), name: flags['--name'] || null, timeoutMs: flags['--timeout'] ? Number(flags['--timeout']) : 0 });
    out(result);
    return;
  }
  if (command === 'bash-list') { out(bashList()); return; }
  if (command === 'bash-output') { out(bashOutput(rest[0], { lines: flags['--lines'] ? Number(flags['--lines']) : 200 })); return; }
  if (command === 'bash-write') { out(bashWrite(rest[0], rest.slice(1).join(' ') + '\n')); return; }
  if (command === 'bash-kill') { out(bashKill(rest[0])); return; }

  if (command === 'diagnostics') {
    const report = desktopDiagnostics(rest[0] || process.cwd());
    if (json) return out(report);
    for (const c of report.checks) console.log((c.ok ? 'PASS ' : 'FAIL ') + c.label + ' (' + c.command + ')');
    if (!report.ran) console.log('no checks detected in ' + report.cwd);
    return;
  }
  if (command === 'search-code' || command === 'search-literal') {
    if (!query) throw new Error('a query is required');
    const target = rest.length > 1 ? rest[1] : process.cwd();
    const result = command === 'search-code' ? desktopSearchCode(rest[0], { path: target, limit: flags['--limit'] ? Number(flags['--limit']) : 30 }) : desktopSearchLiteral(rest[0], { path: rest[1] || process.cwd(), limit: flags['--limit'] ? Number(flags['--limit']) : 50 });
    if (json) return out(result);
    for (const m of result.matches) console.log(m.relativePath + ':' + m.line + ': ' + m.text);
    return;
  }
  if (command === 'find-symbol' || command === 'find-references' || command === 'impact' || command === 'outline') {
    if (!rest[0]) throw new Error('an argument is required');
    if (command === 'outline') {
      const result = fileOutline(rest[0]);
      if (json) return out(result);
      for (const e of result.entries) console.log(String(e.line).padStart(4) + ' ' + e.kind.padEnd(9) + e.name);
      return;
    }
    const cwd = flags['--cwd'] || process.cwd();
    const result = command === 'find-symbol' ? findSymbol(rest[0], { cwd }) : command === 'find-references' ? findReferences(rest[0], { cwd }) : impactOf(rest[0], { cwd });
    if (json) return out(result);
    out(result);
    return;
  }
  if (command === 'search-tools') {
    out(desktopSearchTools(query, TOOLS));
    return;
  }
  if (command === 'search-store') {
    if (rest.length < 2) throw new Error('usage: sbt search-store <store> <query>');
    out(desktopSearchStores(rest.slice(1).join(' '), { store: rest[0], limit: flags['--limit'] ? Number(flags['--limit']) : 20 }));
    return;
  }

  if (command === 'mac') {
    const action = rest[0];
    const session = flags['--session'] ? String(flags['--session']) : 'default';
    if (action === 'open') out(macOpen(rest[1], { session }));
    else if (action === 'attach') out(macAttach(rest[1], { session }));
    else if (action === 'close') out(macClose({ session }));
    else if (action === 'snapshot') out(macSnapshot({ session, app: flags['--app'] || null }));
    else if (action === 'screenshot') out(macScreenshot(rest[1] || null, { session }));
    else if (action === 'act') out(macAct(rest[1], { session, elementIndex: rest[2], text: rest.slice(3).join(' ') }));
    else if (action === 'script') out(macScript(rest.slice(1).join(' '), { javascript: !!flags['--js'] }));
    else throw new Error('unknown mac action "' + action + '" (open, attach, close, snapshot, screenshot, act, script)');
    return;
  }
  if (command === 'computer-access') { out(computerAccess()); return; }
  if (command === 'route') { if (!query) throw new Error('a goal is required'); out(route(query)); return; }
  if (command === 'bug-report') { out(superbotReportBug({ title: rest.join(' ') || 'Bug report', details: flags['--details'] || '' })); return; }
  if (command === 'terminal') { if (!query) throw new Error('a command is required'); out(showInTerminal(query)); return; }

  if (command === 'image-gen') { if (!query) throw new Error('a prompt is required'); out(await imageGen(query, { size: flags['--size'], out: flags['--out'] })); return; }
  if (command === 'audio-gen') { if (!query) throw new Error('text is required'); out(await audioGen(query, { voice: flags['--voice'], out: flags['--out'] })); return; }
  if (command === 'video-gen') { if (!query) throw new Error('a prompt is required'); out(await videoGen(query, { seconds: flags['--seconds'] ? Number(flags['--seconds']) : undefined, out: flags['--out'] })); return; }
  if (command === 'model3d-gen') { if (!query) throw new Error('a prompt is required'); out(await model3dGen(query, { out: flags['--out'] })); return; }

  if (command === 'doc-gen') {
    let spec;
    if (!rest[0]) throw new Error('usage: sbt doc-gen <spec.json|json-string|-> [--out PATH] [--format F]');
    if (rest[0] === '-') spec = JSON.parse(readStdin() || '{}');
    else if (existsSync(rest[0])) spec = JSON.parse(readFileSync(rest[0], 'utf8'));
    else if (/^\s*\{/.test(rest[0])) spec = JSON.parse(rest[0]);
    else spec = { format: flags['--format'] || 'md', title: rest.join(' '), text: process.stdin.isTTY ? '' : readStdin() };
    if (flags['--format']) spec.format = flags['--format'];
    let result;
    result = documentGenerate(spec, { out: flags['--out'] });
    out(result);
    return;
  }
  if (command === 'doc-edit') {
    if (rest.length < 3) throw new Error('usage: sbt doc-edit <path> <find> <replace> [--out PATH]');
    out(documentEdit(rest[0], [{ find: rest[1], replace: rest[2], all: !!flags['--all'] }], { out: flags['--out'] || null }));
    return;
  }
  if (command === 'doc-convert') { if (!rest[0]) throw new Error('a file path is required'); out(documentConvert(rest[0], { out: flags['--out'] || null })); return; }
  if (command === 'pdf-to-spec') { if (!rest[0]) throw new Error('a PDF path is required'); out(pdfToSpec(rest[0])); return; }
  if (command === 'read-file') { if (!rest[0]) throw new Error('a file path is required'); out(readAttachment(rest[0])); return; }
  if (command === 'google-export') { if (!rest[0]) throw new Error('a file path is required'); out(googleExport(rest[0], { folder: flags['--folder'] })); return; }

  if (command === 'x-build') {
    let spec = {};
    if (rest[0] === '-') spec = JSON.parse(readStdin() || '{}');
    else if (rest[0] && existsSync(rest[0])) spec = JSON.parse(readFileSync(rest[0], 'utf8'));
    else if (rest[0] && /^\s*\{/.test(rest[0])) spec = JSON.parse(rest[0]);
    else if (rest[0]) spec = { name: rest.join(' ') };
    out(xBuild(spec, { out: flags['--out'] || null, publishDir: flags['--publish-dir'] || null }));
    return;
  }
  if (command === 'adapters' || command === 'search-tools-catalog') { out(searchToolsCatalog(query)); return; }
  if (command === 'adapter-call') {
    if (!rest[0]) throw new Error('an adapter slug is required');
    const args = rest[1] ? JSON.parse(rest[1]) : {};
    out(await adapterCall(rest[0], args));
    return;
  }
  if (command === 'service-call') {
    if (!rest[0]) throw new Error('a host URL is required');
    out(await serviceCall(rest[0], { plan: flags['--plan'] || null }));
    return;
  }
  if (command === 'mcp-sign-in') { if (!rest[0]) throw new Error('a server name is required'); out(mcpSignIn(rest[0])); return; }
  if (command === 'delegate' || command === 'agent') {
    if (!query) throw new Error('a prompt is required');
    out(agentRun(query, { command: flags['--command'] || null }));
    return;
  }
  if (command === 'delegate-list') { out(listAgents()); return; }
  if (command === 'delegate-collect') { if (!rest[0]) throw new Error('a delegate id is required'); out(delegateCollect(rest[0], { waitMs: flags['--wait'] ? Number(flags['--wait']) : 0 })); return; }
  if (command === 'delegate-send') { out(delegateSend(rest[0], rest.slice(1).join(' '))); return; }
  if (command === 'delegate-close') { out(delegateClose(rest[0])); return; }
  if (command === 'agents') { out(listAgents()); return; }
  if (command === 'agent-read') { out(readAgent(rest[0])); return; }
  if (command === 'agent-message') { out(messageAgent(rest[0], rest.slice(1).join(' '))); return; }
  if (command === 'agent-interrupt') { out(interruptAgent(rest[0])); return; }
  if (command === 'peers') { out(peerList()); return; }
  if (command === 'peer-claim') { if (rest.length < 2) throw new Error('usage: sbt peer-claim <projectPath> <file...>'); out(peerClaim(rest[0], rest.slice(1))); return; }
  if (command === 'peer-send') { out(peerSend(rest[0], rest.slice(1).join(' '))); return; }
  if (command === 'resume-when') {
    const type = rest[0];
    const value = rest.slice(1).join(' ');
    let condition;
    if (type === 'file') condition = { type: 'file', path: value };
    else if (type === 'url') condition = { type: 'url', url: value, ...(flags['--contains'] ? { contains: String(flags['--contains']) } : {}) };
    else if (type === 'command') condition = { type: 'command', command: value };
    else throw new Error('usage: sbt resume-when file <path> | url <url> [--contains text] | command <cmd>');
    out(await resumeWhen(condition, { timeoutMs: flags['--timeout'] ? Number(flags['--timeout']) : 60000 }));
    return;
  }

  if (command === 'rules') {
    const action = rest[0] || 'list';
    out(ruleEdit(action, action === 'list' ? null : rest.slice(1).join(' ')));
    return;
  }
  if (command === 'skill') {
    const action = rest[0] || 'list';
    let body = flags['--content'] || null;
    if (action === 'save' && !body) {
      const extra = rest.slice(2).join(' ');
      body = extra || readStdin();
    }
    out(skill(action, action === 'list' ? null : rest[1], { content: body }));
    return;
  }
  if (command === 'pin') {
    const t = rest[0];
    if (!t || t === 'list' || t === 'clear') { out(pinContext(t || 'list')); return; }
    out(pinContext(rest.join(' '), { file: flags['--file'], label: flags['--label'] }));
    return;
  }
  if (command === 'share') { out(shareWithUser(rest.join(' ') || readStdin())); return; }
  if (command === 'stop-order') { out(recordStopOrder(rest.join(' '))); return; }
  if (command === 'tool-search') { out(toolSearch(query, TOOLS)); return; }

  if (command === 'call') {
    const toolName = rest[0];
    if (!toolName) throw new Error('usage: sbt call <tool> [json-args]');
    const args = rest[1] ? JSON.parse(rest.slice(1).join(' ')) : {};
    out(await callTool(toolName, args));
    return;
  }

  throw new Error('unknown command "' + command + '"\n\n' + USAGE);
}


async function callTool(name, args = {}) {
  const tool = findTool(name);
  if (!tool) throw new Error('unknown tool "' + name + '"');
  const session = args.session || 'default';
  switch (name) {
    case 'web_search': return webSearch(args.query, { limit: args.limit, engines: args.engines, vertical: args.vertical });
    case 'papers_search': return papersSearch(args.query, args);
    case 'repo_search': return repoSearch(args.query, args);
    case 'image_search': return imageSearch(args.query, args);
    case 'deep_research': return deepResearch(args.topic || args.query, args);
    case 'fetch_or_scrape': return fetchOrScrape(args.url, args);
    case 'fetch_url': return fetchPage(args.url, args);
    case 'fetch_urls': return fetchUrls(args.urls, args);
    case 'scrape_js': return scrapeJsPage(args.url, args);
    case 'crawl_site': return crawlSite(args.url, args);
    case 'site_map': return siteMap(args.url, args);
    case 'brand_profile': return brandProfile(args.url, args);
    case 'archive_url': return archiveUrl(args.url, args);
    case 'archive_today': return archiveToday(args.url, args);
    case 'cdx_index': return cdxIndex(args.pattern || args.url, args);
    case 'catalog': return loadCatalog();
    case 'catalog_call': return catalogCall(args.url, args);
    case 'catalog_discover': return catalogDiscover(args.baseUrl || args.url);
    case 'doctor': return doctor({ live: args.live !== false });
    case 'browser_open': return browserOpen(args.url, { session, ...args });
    case 'browser_navigate': return browserNavigate(args.url, { session });
    case 'browser_snapshot': return browserSnapshot({ session });
    case 'browser_click': return browserClick({ ref: args.ref, selector: args.selector }, { session });
    case 'browser_type': return browserType({ ref: args.ref, selector: args.selector }, args.text ?? '', { session });
    case 'browser_fill_form': return browserFillForm(args.fields || [], { session });
    case 'browser_press': return browserPress(args.keys || args.key, { session });
    case 'browser_evaluate': return browserEvaluate(args.expression || args.js, { session });
    case 'browser_wait_for': return browserWaitFor(args.text || args.selector, { session, timeoutMs: args.timeoutMs });
    case 'browser_screenshot': return browserScreenshot(args.path || null, { session, fullPage: !!args.fullPage });
    case 'browser_upload': return browserUpload({ ref: args.ref, selector: args.selector }, args.files || [], { session });
    case 'browser_download': return browserDownload(args.url, args.path || null, { session });
    case 'browser_handoff': return browserHandoff(args.message, { session });
    case 'browser_close': return browserClose({ session });
    case 'desktop_bash': return { output: desktopBash(args.command, { cwd: args.cwd || process.cwd(), timeoutMs: args.timeoutMs || 120000 }) };
    case 'desktop_bash_list': return bashList();
    case 'desktop_bash_output': return bashOutput(args.id, args);
    case 'desktop_bash_write': return bashWrite(args.id, args.input ?? '');
    case 'desktop_bash_kill': return bashKill(args.id);
    case 'desktop_read': return desktopRead(args.path, args);
    case 'desktop_write': return desktopWrite(args.path, args.content ?? '');
    case 'desktop_edit': return desktopEdit(args.path, args.oldString ?? args.old, args.newString ?? args.new, args);
    case 'desktop_glob': return desktopGlob(args.pattern, args);
    case 'desktop_grep': return desktopGrep(args.pattern, args);
    case 'desktop_search': return desktopSearchStores(args.query, args);
    case 'desktop_search_code': return desktopSearchCode(args.query, args);
    case 'desktop_search_literal': return desktopSearchLiteral(args.text ?? args.query, args);
    case 'desktop_find_symbol': return findSymbol(args.name, args);
    case 'desktop_find_references': return findReferences(args.name, args);
    case 'desktop_impact_of': return impactOf(args.name, args);
    case 'desktop_outline': return fileOutline(args.path);
    case 'desktop_search_tools': return desktopSearchTools(args.query || '', TOOLS);
    case 'desktop_diagnostics': return desktopDiagnostics(args.path || process.cwd());
    case 'file_search': return { results: fileSearch(args.name, args) };
    case 'read_file': return { path: args.path, content: desktopRead(args.path, args).content };
    case 'read_attachment': return readAttachment(args.path);
    case 'show_in_files': return showInFiles(args.path);
    case 'mac_open': return macOpen(args.app, { session });
    case 'mac_attach': return macAttach(args.app, { session });
    case 'mac_close': return macClose({ session });
    case 'mac_snapshot': return macSnapshot({ session, app: args.app });
    case 'mac_act': return macAct(args.action, { session, elementIndex: args.elementIndex ?? args.index, text: args.text, value: args.value });
    case 'mac_screenshot': return macScreenshot(args.path || null, { session, app: args.app });
    case 'mac_script': return macScript(args.script || args.code, args);
    case 'computer_access': return computerAccess();
    case 'route': return route(args.goal, args);
    case 'superbot_report_bug': return superbotReportBug(args);
    case 'image_gen': return imageGen(args.prompt, args);
    case 'video_gen': return videoGen(args.prompt, args);
    case 'audio_gen': return audioGen(args.text || args.prompt, args);
    case 'model3d_gen': return model3dGen(args.prompt, args);
    case 'document_generate': return documentGenerate(args, args);
    case 'document_edit': return documentEdit(args.path, args.edits || [{ find: args.find, replace: args.replace }], args);
    case 'document_convert': return documentConvert(args.path, args);
    case 'pdf_to_spec': return pdfToSpec(args.path);
    case 'google_export': return googleExport(args.path, args);
    case 'git_ingest': return gitIngest(args.repo, args);
    case 'git_repos': return gitRepos();
    case 'git_read': return { content: gitRead(args.repo, args.path) };
    case 'git_search': return gitSearch(args.repo, args.pattern, args);
    case 'git_forget': return gitForget(args.repo);
    case 'x_build': return xBuild(args.spec || args, args);
    case 'adapter_call': return adapterCall(args.slug, args.args || {});
    case 'search_tools': return searchToolsCatalog(args.query || '');
    case 'service_call': return serviceCall(args.host, args);
    case 'mcp_sign_in': return mcpSignIn(args.server);
    case 'delegate': return delegate(args.prompt, args);
    case 'delegate_send': return delegateSend(args.id, args.message);
    case 'delegate_collect': return delegateCollect(args.id, { waitMs: args.waitMs || 0 });
    case 'delegate_close': return delegateClose(args.id);
    case 'list_agents': return listAgents();
    case 'read_agent': return readAgent(args.id);
    case 'message_agent': return messageAgent(args.id, args.message);
    case 'interrupt_agent': return interruptAgent(args.id);
    case 'peer_list': return peerList();
    case 'peer_claim': return peerClaim(args.projectPath, args.files || []);
    case 'peer_send': return peerSend(args.peer || args.id, args.message);
    case 'resume_when': return resumeWhen(args, args);
    case 'memory': return args.action === 'add' ? memoryWrite(memoryAddIfMissing(args.text)) : memoryRead();
    case 'forget': { const before = memoryRead(); const after = before.filter((e) => String(e.id) !== String(args.id)); memoryWrite(after); return { removed: before.length - after.length }; }
    case 'rule_edit': return ruleEdit(args.action || 'list', args.text, args);
    case 'skill': return skill(args.action || 'list', args.id, args);
    case 'skill_edit': return skill(args.action || 'save', args.id, args);
    case 'pin_context': return pinContext(args.text || args.action || 'list', args);
    case 'todo_read': return todoRead();
    case 'todo_write': return todoWrite(args.todos || []);
    case 'plan': return { steps: args.steps || [] };
    case 'share_with_user': return shareWithUser(args.text);
    case 'show_in_terminal': return showInTerminal(args.command);
    case 'record_stop_order': return recordStopOrder(args.order);
    case 'agent':
    case 'Agent': return agentRun(args.prompt, args);
    case 'toolsearch':
    case 'ToolSearch': return toolSearch(args.query, TOOLS);
    default: throw new Error('tool "' + name + '" has no local implementation');
  }
}

main().catch((error) => {
  console.error('sbt: ' + (error?.message || error));
  process.exit(1);
});
