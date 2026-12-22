// Page fetching and scraping helpers.
//
//   - plain HTTP first, with a ladder of browser identities; move to the next when a site answers with a bot wall
//   - the text is decoded with the page's own character set, and read by readable.mjs as Markdown and plain text
//   - PDF, Word, Excel, PowerPoint and OpenDocument files are read as documents
//   - when the markup is a shell, a wall or an error, the page is opened in the computer's own Chrome (render.mjs)
//     and the better of the two readings is returned
//   - a page that could not be read says so in `problem` and `note`; a block page is never passed off as content
//   - no robots.txt lookup at all: a page disallowed in robots.txt is still read

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeEntities } from './dom.mjs';
import { readPage } from './readable.mjs';
import { renderMarkup } from './render.mjs';

export { decodeEntities, readPage };

export const IDENTITIES = [
  {
    name: 'chrome-mac',
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9' },
  },
  {
    name: 'firefox',
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0',
    headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.5' },
  },
  {
    name: 'chrome-windows',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9' },
  },
  { name: 'slackbot', ua: 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)', headers: { Accept: '*/*' } },
  { name: 'twitterbot', ua: 'Twitterbot/1.0', headers: { Accept: '*/*' } },
  { name: 'claude', ua: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)', headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } },
];

const WALL_STATUS = new Set([401, 403, 407, 429, 503]);
const MAX_BYTES = 20 * 1024 * 1024;
// What bot walls say. Only looked for on short pages, so an article about them is not taken for one.
const WALL_TEXT = /just a moment|attention required|checking (if the site connection is secure|your browser)|performing security verification|security check|verify(ing)? (that )?you are (a )?human|you have been blocked|enable (javascript|js) and (cookies|disable)|please enable (cookies|js)|access denied|access to this page has been denied|pardon our interruption|unusual traffic|request unsuccessful\. incapsula|are you a robot|press (&|and) hold|ddos protection by|click the button below to continue shopping/i;

/** Text of a page or fragment, one line per block. `raw` keeps menus and footers. */
export function htmlToText(fragment, { raw = false } = {}) {
  return readPage(fragment, undefined, { raw }).text;
}

/** { title, description, text, markdown, links, meta, size, needsScript, from } of a page's markup. */
export function extract(html, baseUrl = 'https://example.invalid/', options = {}) {
  return readPage(html, baseUrl, options);
}

/** Bytes to text, using the character set the page names: byte order mark, HTTP header, <meta>, then a check. */
export function decodeBody(bytes, contentType = '') {
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  let label = b[0] === 0xff && b[1] === 0xfe ? 'utf-16le' : b[0] === 0xfe && b[1] === 0xff ? 'utf-16be' : b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 'utf-8' : '';
  if (!label) label = (/charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(contentType) || [])[1] || '';
  if (!label) {
    const head = b.subarray(0, 4096).toString('latin1');
    label = (/<meta\b[^>]*charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(head) || /^\s*<\?xml[^>]*encoding\s*=\s*["']([\w.:-]+)/i.exec(head) || [])[1] || '';
    if (/^utf-?16/i.test(label)) label = 'utf-8'; // a page that says so in plain bytes cannot be UTF-16
  }
  if (!label || /^utf-?8$/i.test(label)) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { /* some bytes are not UTF-8 */ }
    const text = new TextDecoder('utf-8').decode(b);
    if (label && (text.match(/\ufffd/g) || []).length < text.length / 200) return text; // says UTF-8, with a few bad bytes
    label = 'windows-1252';
  }
  try { return new TextDecoder(label).decode(b); } catch { return new TextDecoder('utf-8').decode(b); }
}

const DOC_TYPES = [
  [/application\/(x-)?pdf/i, 'pdf'], [/wordprocessingml/i, 'docx'], [/spreadsheetml/i, 'xlsx'], [/presentationml/i, 'pptx'],
  [/opendocument\.text/i, 'odt'], [/opendocument\.spreadsheet/i, 'ods'], [/opendocument\.presentation/i, 'odp'],
];

/** The kind of document a response holds ('pdf', 'docx', ...), or '' for a page. */
function documentKind(bytes, contentType, url) {
  if (bytes.subarray(0, 1024).includes('%PDF-')) return 'pdf';
  for (const [re, ext] of DOC_TYPES) if (re.test(contentType) && !(ext === 'pdf' && /^\s*</.test(bytes.subarray(0, 64).toString('latin1')))) return ext;
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) return (/\.(docx|xlsx|pptx|odt|ods|odp)$/i.exec(new URL(url).pathname) || [])[1]?.toLowerCase() || '';
  return '';
}

/** Reads a document with this package's own reader, for callers that bring none. */
async function readDocumentHere(name, bytes) {
  const { extractPdfText, extractOfficeText } = await import('../docs.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'exyle-doc-'));
  try {
    const file = join(dir, 'file' + name.slice(name.lastIndexOf('.')));
    writeFileSync(file, bytes);
    const got = name.endsWith('.pdf') ? extractPdfText(file) : extractOfficeText(file);
    const text = typeof got === 'string' ? got : got.text || '';
    if (/^\[no extractable text/.test(text)) throw new Error('This document holds no text that can be read. It may be a scan.');
    return { text };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// A wall can come with status 200 and no words at all, only the check in a frame or a script.
const WALL_MARKUP = /_Incapsula_Resource|captcha-delivery\.com|px-captcha/i;

function looksLikeWall(status, page, html = '') {
  if (WALL_STATUS.has(status)) return true;
  if (page.size < 40 && html.length < 20000 && WALL_MARKUP.test(html)) return true;
  return page.size < 1500 && (WALL_TEXT.test(page.title) || WALL_TEXT.test(page.text));
}

/** What went wrong with a page, for the reader of the result; nothing when it was read. */
function judge(page) {
  const say = (problem, note) => { page.problem = problem; page.note = note; return page; };
  if (page.wall) { page.ok = false; return say('blocked', 'The site refused this request, so this is its block page and not the content. Another source, or archive_url for a saved copy, may have it.'); }
  if (page.status === 404 || page.status === 410) return say('not-found', 'The site says this page does not exist. The address may be old or mistyped.');
  if (page.status >= 400) return say('error', `The site answered with error ${page.status}.`);
  if (!page.text.trim() && !page.problem) return say('empty', 'No text was found on this page.');
  return page;
}

function pickIdentity(nameOrNull) {
  if (!nameOrNull) return null;
  const found = IDENTITIES.find((i) => i.name === nameOrNull);
  return found || { name: nameOrNull, ua: nameOrNull, headers: {} };
}

async function readBytes(response) {
  if (typeof response.arrayBuffer !== 'function') return Buffer.from(await response.text(), 'utf8');
  if (!response.body?.getReader) return Buffer.from(await response.arrayBuffer());
  const parts = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    size += value.length;
    if (size > MAX_BYTES) { await reader.cancel().catch(() => {}); break; }
  }
  return Buffer.concat(parts);
}

/**
 * Read one address over plain HTTP. Options: timeoutMs, maxChars, identity, raw, images, and
 * readDocument(name, bytes) -> { text, pages? }, the reader for PDF and Office files.
 */
export async function fetchPage(url, options = {}) {
  const {
    timeoutMs = 15000,
    maxChars = 400000,
    identity = null,
    raw = false,
    images = false,
    fetchImpl = globalThis.fetch,
    maxIdentities = IDENTITIES.length,
    readDocument = readDocumentHere,
    hops = 0,
  } = options;

  const started = Date.now();
  const forced = pickIdentity(identity);
  const ladder = forced ? [forced] : IDENTITIES.slice(0, maxIdentities);

  let last = null;
  let failed = null;
  let failures = 0;
  for (const ident of ladder) {
    let response;
    let bytes;
    try {
      response = await fetchImpl(url, {
        headers: { 'User-Agent': ident.ua, ...(ident.headers || {}) },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });
      bytes = await readBytes(response);
    } catch (error) {
      failed = error;
      // A dropped connection gets one more try. A timeout, an unknown name or a bad certificate would only repeat.
      if (++failures > 1 || last || error?.name === 'TimeoutError' || /ENOTFOUND|CERT|ERR_TLS|SELF_SIGNED|INVALID_URL/.test(String(error?.cause?.code || error?.code))) break;
      continue;
    }
    const contentType = response.headers?.get?.('content-type') || '';
    const finalUrl = response.url || url;
    const kind = response.ok ? documentKind(bytes, contentType, finalUrl) : '';
    let html = '';
    let page;
    if (kind) {
      page = { title: '', description: '', markdown: '', text: '', links: [], size: 0, kind };
      const file = decodeURIComponent((new URL(finalUrl).pathname.split('/').pop() || 'document').replace(/%(?![0-9a-f]{2})/gi, '%25'));
      page.title = file;
      try {
        const got = await readDocument(file.toLowerCase().endsWith('.' + kind) ? file : `document.${kind}`, bytes);
        page.text = page.markdown = String(got.text || '').trim();
        page.pages = got.pages;
      } catch (error) {
        page.problem = 'unreadable';
        page.note = error?.message || 'The document could not be read.';
      }
    } else if (!contentType || /html/i.test(contentType) || (/xml|text\/plain/i.test(contentType) && /^\s*(<!doctype html|<html)/i.test(bytes.subarray(0, 200).toString('latin1')))) {
      html = decodeBody(bytes, contentType);
      page = readPage(html, finalUrl, { raw, images });
    } else if (/^(image|audio|video|font)\//i.test(contentType) || (/octet-stream|zip|x-msdownload/i.test(contentType) && bytes.subarray(0, 512).includes(0))) {
      page = { title: '', description: '', markdown: '', text: '', links: [], size: 0, problem: 'not-text', note: `This address is a file (${contentType.split(';')[0]}, ${bytes.length.toLocaleString('en-US')} bytes), not a page.` };
    } else {
      html = decodeBody(bytes, contentType);
      const text = /html|xml/i.test(contentType) ? decodeEntities(html).trim() : html.trim();
      page = { title: '', description: '', markdown: text, text, links: [], size: text.length };
    }
    last = { response, html, ident, page, finalUrl, contentType, wall: !kind && looksLikeWall(response.status, page, html) };
    if (!last.wall) break;
  }
  if (!last) throw failed;

  const { response, html, ident, page, finalUrl, contentType, wall } = last;
  if (page.refresh && page.size < 300 && hops < 3) {
    try {
      const next = new URL(page.refresh, finalUrl).toString();
      if (/^https?:/i.test(next) && next !== finalUrl) return { ...(await fetchPage(next, { ...options, hops: hops + 1 })), url };
    } catch { /* not an address: keep this page */ }
  }
  return judge({
    url,
    finalUrl,
    status: response.status,
    ok: !!response.ok && !wall,
    contentType,
    identity: ident.name,
    wall,
    rendered: false,
    title: page.title,
    description: page.description || undefined,
    ...page.meta,
    ...(page.kind ? { document: page.kind, pages: page.pages } : {}),
    ...(page.problem ? { problem: page.problem, note: page.note } : {}),
    text: page.text.slice(0, maxChars),
    markdown: page.markdown.slice(0, maxChars),
    size: page.size,
    prose: page.prose,
    needsScript: !!page.needsScript,
    html: html.slice(0, maxChars),
    links: page.links,
    elapsedMs: Date.now() - started,
  });
}

export function findChrome() {
  const envPath = process.env.CHROME_PATH;
  if (envPath && existsSync(envPath)) return envPath;
  const win = process.platform === 'win32';
  const local = process.env.LOCALAPPDATA || '';
  const absolute = win
    ? [
        join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ]
    : [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
      ];
  for (const p of absolute) {
    if (p && existsSync(p)) return p;
  }
  if (!win) {
    for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave-browser']) {
      try {
        const p = execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        if (p) return p;
      } catch {
        // not on PATH
      }
    }
  }
  return null;
}

/** Open a page in headless Chrome and return its markup once its scripts have run. */
export async function scrapeJs(url, options = {}) {
  return (await openInChrome(url, options)).html;
}

function openInChrome(url, { timeoutMs = 25000, chromePath = findChrome(), extraArgs = [], settleMs } = {}) {
  if (!chromePath) return Promise.reject(new Error('scrapeJs: no Chrome/Chromium binary found (set CHROME_PATH)'));
  return renderMarkup(url, { chromePath, timeoutMs, extraArgs, settleMs }).catch((error) => { throw new Error('scrapeJs: ' + (error.message || error)); });
}

// scrapeJsPage: render with headless Chrome and return the same page shape as
// fetchPage, with rendered: true.
export async function scrapeJsPage(url, options = {}) {
  const started = Date.now();
  const { maxChars = 400000, raw = false, images = false } = options;
  const got = await openInChrome(url, options);
  const page = readPage(got.html, got.finalUrl || url, { raw, images });
  const wall = looksLikeWall(got.status, page, got.html);
  return judge({
    url,
    finalUrl: got.finalUrl || url,
    status: got.status,
    ok: got.status >= 200 && got.status < 400 && !wall,
    contentType: got.contentType || 'text/html',
    identity: 'headless-chrome',
    wall,
    rendered: true,
    title: page.title,
    description: page.description || undefined,
    ...page.meta,
    text: page.text.slice(0, maxChars),
    markdown: page.markdown.slice(0, maxChars),
    size: page.size,
    prose: page.prose,
    needsScript: page.needsScript,
    html: got.html,
    links: page.links,
    elapsedMs: Date.now() - started,
  });
}

/** Of a plain and a rendered reading of the same address, the one with the content. */
function better(plain, rendered) {
  if (rendered.wall !== plain.wall) return rendered.wall ? plain : rendered;
  if (rendered.ok !== plain.ok) return rendered.ok ? rendered : plain;
  // The browser's reading is the page as people see it, so it also wins when it is only a little shorter.
  return rendered.size > plain.size * (plain.needsScript ? 0.5 : 0.9) || (rendered.prose ?? 0) > (plain.prose ?? 0) + 200 ? rendered : plain;
}

// fetchOrScrape: plain fetch first; if the response is a bot wall, a thin stub
// or an unrendered JS shell, open it in headless Chrome unless allowRender is false.
// timeoutMs, maxChars, identity, raw, images and readDocument may be given at the top level or in fetchOptions.
export async function fetchOrScrape(url, options = {}) {
  const { render = false, allowRender = true, minTextChars = 200 } = options;
  const shared = {};
  for (const k of ['maxChars', 'raw', 'images']) if (options[k] !== undefined) shared[k] = options[k];
  const fetchOptions = { ...shared, ...options.fetchOptions };
  for (const k of ['timeoutMs', 'identity', 'readDocument', 'fetchImpl']) if (options[k] !== undefined && options[k] !== null) fetchOptions[k] ??= options[k];
  const renderOptions = { ...shared, ...options.renderOptions };

  const started = Date.now();
  if (render) {
    // A document has no scripts to run: Chrome would show its own viewer.
    if (!/\.(pdf|docx|xlsx|pptx|odt|ods|odp)$/i.test(new URL(url).pathname)) return scrapeJsPage(url, renderOptions);
    return fetchPage(url, fetchOptions);
  }

  let page = null;
  let failure = null;
  try { page = await fetchPage(url, fetchOptions); } catch (error) { failure = error; }
  if (page && (page.document || page.problem === 'not-text')) return page;
  const missing = page && (page.status === 404 || page.status === 410);
  const thin = !page || page.wall || page.needsScript || (!page.ok && !missing) || (!missing && Math.min(page.size, page.prose ?? page.size) < minTextChars && /<script\b/i.test(page.html));
  // A page that reads as a few lines but carries scripts often fills in the rest itself. The browser's reading is only
  // taken when it has as much text, so a short page that is complete stays as it was read.
  const short = page && page.ok && !page.problem && page.size < 1000 && /<script\b/i.test(page.html);
  if ((thin || short) && allowRender && !/ENOTFOUND/.test(String(failure?.cause?.code))) {
    try {
      const rendered = await scrapeJsPage(url, renderOptions);
      page = page ? better(page, rendered) : rendered;
    } catch (error) {
      if (page) page.renderError = error.message || String(error);
    }
  }
  if (!page) throw failure;
  page.elapsedMs = Date.now() - started;
  return page;
}

// fetchUrls: read URLs in concurrent waves of 10 (matching the wave size
// observed in Superbot's fetch_urls tool), preserving input order. With `scrape` or `render`, each is read as
// fetchOrScrape reads it, so pages built by scripts work too.
export async function fetchUrls(urls, options = {}) {
  const { concurrency = 10, scrape = false, render = false, ...rest } = options;
  if (!Array.isArray(urls) || urls.length === 0) throw new Error('fetchUrls: pass at least one URL');
  const waveSize = Math.max(1, Math.floor(concurrency));
  const read = scrape || render ? (url) => fetchOrScrape(url, { ...rest, render }) : (url) => fetchPage(url, rest);
  const out = [];
  for (let i = 0; i < urls.length; i += waveSize) {
    const wave = urls.slice(i, i + waveSize);
    const settled = await Promise.all(
      wave.map((url) =>
        Promise.resolve().then(() => read(url)).catch((error) => ({
          url,
          finalUrl: url,
          status: null,
          ok: false,
          contentType: '',
          identity: null,
          wall: false,
          rendered: false,
          title: '',
          text: '',
          markdown: '',
          html: '',
          links: [],
          problem: 'unreachable',
          error: error?.message || String(error),
          elapsedMs: 0,
        }))
      )
    );
    out.push(...settled);
  }
  return out;
}

// crawlSite: breadth-first crawl that follows same-origin links up to maxDepth
// and maxPages. Each page is fetched with fetchPage (no robots.txt lookup).
export async function crawlSite(startUrl, options = {}) {
  const {
    maxPages = 20,
    maxDepth = 2,
    concurrency = 5,
    sameOrigin = true,
    fetchOptions = {},
  } = options;

  let origin;
  try {
    origin = new URL(startUrl).origin;
  } catch {
    throw new Error('crawlSite: invalid start URL ' + startUrl);
  }

  const pages = [];
  const seen = new Set();
  const keyOf = (u) => {
    try {
      const x = new URL(u);
      x.hash = '';
      return x.toString();
    } catch {
      return u;
    }
  };
  let queue = [{ url: startUrl, depth: 0 }];
  seen.add(keyOf(startUrl));

  while (queue.length && pages.length < maxPages) {
    const level = queue;
    queue = [];
    for (let i = 0; i < level.length && pages.length < maxPages; i += concurrency) {
      const batch = level.slice(i, i + concurrency);
      const fetched = await Promise.all(
        batch.map(async (item) => {
          try {
            const page = await fetchPage(item.url, fetchOptions);
            return { ...page, depth: item.depth };
          } catch (error) {
            return { url: item.url, depth: item.depth, ok: false, status: null, title: '', text: '', links: [], error: error?.message || String(error) };
          }
        })
      );
      for (const page of fetched) {
        if (pages.length >= maxPages) break;
        pages.push(page);
        if (!page.ok || page.depth >= maxDepth) continue;
        for (const link of page.links || []) {
          const linkUrl = typeof link === 'string' ? link : link.url;
          let parsed;
          try {
            parsed = new URL(linkUrl);
          } catch {
            continue;
          }
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
          if (sameOrigin && parsed.origin !== origin) continue;
          const key = keyOf(linkUrl);
          if (seen.has(key)) continue;
          seen.add(key);
          queue.push({ url: linkUrl, depth: page.depth + 1 });
        }
      }
    }
  }

  return { startUrl, pages, crawled: pages.length };
}
