// Site discovery: list the URLs a site has.
//
// Mirrors Superbot's site_map tool:
//   - robots.txt Sitemap: lines first (this is the one place robots.txt is read)
//   - then the sitemap XML itself: sitemap index recursion and .gz handled
//   - /sitemap.xml is only a fallback convention when robots.txt names none
//   - then the links on the page you pointed at, same-site only, merged after
//     the sitemap's (a client-rendered shell is rendered once for its links)
//   - private/localhost URLs are refused, including sitemap entries that point
//     at them

import { gunzipSync } from 'node:zlib';
import { decodeEntities } from './engines.mjs';
import { fetchPage, fetchOrScrape } from './fetch.mjs';

const DEFAULT_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

export function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  if (h === '::1' || h === '0:0:0:0:0:0:0:1' || h === '::') return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (h === '0.0.0.0') return true;
  return false;
}

export function isPublicHttpUrl(value) {
  let u;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  return !isPrivateHost(u.hostname);
}

export function parseRobotsSitemaps(text, baseUrl = '') {
  const out = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^\s*sitemap\s*:\s*(\S.*)$/i.exec(line);
    if (!m) continue;
    const raw = m[1].trim();
    try {
      out.push(new URL(raw, baseUrl || undefined).toString());
    } catch {
      // ignore malformed entries
    }
  }
  return [...new Set(out)];
}

export function parseSitemapXml(xml) {
  const s = String(xml ?? '');
  const isIndex = /<(?:[A-Za-z0-9_]+:)?sitemapindex\b/i.test(s);
  const locs = [];
  const re = /<(?:[A-Za-z0-9_]+:)?loc\b[^>]*>\s*(?:<!\[CDATA\[([\s\S]*?)\]\]>|([\s\S]*?))\s*<\/(?:[A-Za-z0-9_]+:)?loc>/gi;
  let m;
  while ((m = re.exec(s))) {
    const val = decodeEntities((m[1] ?? m[2] ?? '').trim()).trim();
    if (val) locs.push(val);
  }
  return isIndex ? { type: 'index', sitemaps: locs, urls: [] } : { type: 'urlset', sitemaps: [], urls: locs };
}

function siteKey(hostname) {
  return String(hostname || '').toLowerCase().replace(/^www\./, '');
}

export function isSameSite(candidate, base) {
  try {
    const a = new URL(candidate);
    const b = typeof base === 'string' ? new URL(base) : base;
    const ha = siteKey(a.hostname);
    const hb = siteKey(b.hostname);
    return ha === hb || ha.endsWith('.' + hb) || hb.endsWith('.' + ha);
  } catch {
    return false;
  }
}

async function fetchSitemapDocument(url, { fetchImpl, headers, timeoutMs }) {
  const response = await fetchImpl(url, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(Math.max(1000, timeoutMs)),
  });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const buf = Buffer.from(await response.arrayBuffer());
  // Detect gzip from the bytes themselves: a .gz URL may already have been
  // transparently decompressed by fetch, and then the buffer is plain XML.
  const text = buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf).toString('utf8') : buf.toString('utf8');
  return text;
}

export async function siteMap(url, options = {}) {
  const {
    search = '',
    limit = 100,
    timeoutMs = 45000,
    maxSitemaps = 25,
    fetchImpl = globalThis.fetch,
    allowLocal = false,
    includePageLinks = true,
    renderForLinks = true,
  } = options;

  const started = Date.now();
  const maxLimit = Math.min(Math.max(1, Math.floor(Number(limit) || 100)), 500);
  const deadline = started + Math.min(Number(timeoutMs) || 45000, 45000);
  const remaining = () => Math.max(1000, deadline - Date.now());

  let target;
  try {
    target = new URL(url);
  } catch {
    throw new Error('siteMap: invalid URL ' + url);
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error('siteMap: http(s) URLs only');
  }
  if (!allowLocal && isPrivateHost(target.hostname)) {
    throw new Error('siteMap: private or localhost URLs are refused (' + target.hostname + ')');
  }

  const allowed = (value) => isPublicHttpUrl(value) || (allowLocal && isSameSite(value, target));
  const headers = { ...DEFAULT_HEADERS };
  const notes = [];
  const sitemapsTried = [];
  const discovered = [];
  const seenSitemaps = new Set();
  const queue = [];

  // 1. robots.txt Sitemap: lines
  try {
    const robotsUrl = target.origin + '/robots.txt';
    const res = await fetchImpl(robotsUrl, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(remaining()),
    });
    if (res.ok) {
      const text = await res.text();
      for (const declared of parseRobotsSitemaps(text, robotsUrl)) {
        if (allowed(declared) && !queue.includes(declared)) queue.push(declared);
      }
    }
  } catch (error) {
    notes.push('robots.txt: ' + (error?.message || error));
  }

  // 2. Fall back to the conventional /sitemap.xml only when robots.txt named none.
  if (queue.length === 0) queue.push(target.origin + '/sitemap.xml');

  // 3. Read sitemaps, following sitemap indexes.
  while (queue.length && seenSitemaps.size < maxSitemaps && Date.now() < deadline) {
    const next = queue.shift();
    if (seenSitemaps.has(next)) continue;
    if (!allowed(next)) continue;
    seenSitemaps.add(next);
    let xml;
    try {
      xml = await fetchSitemapDocument(next, { fetchImpl, headers, timeoutMs: remaining() });
      sitemapsTried.push(next);
    } catch (error) {
      notes.push(next + ': ' + (error?.message || error));
      continue;
    }
    const parsed = parseSitemapXml(xml);
    if (parsed.type === 'index') {
      for (const child of parsed.sitemaps) {
        let resolved;
        try {
          resolved = new URL(child, next).toString();
        } catch {
          continue;
        }
        if (!allowed(resolved)) continue;
        if (!seenSitemaps.has(resolved) && !queue.includes(resolved)) queue.push(resolved);
      }
    } else {
      for (const loc of parsed.urls) {
        let resolved;
        try {
          resolved = new URL(loc, next);
        } catch {
          continue;
        }
        if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;
        const resolvedUrl = resolved.toString();
        if (!allowed(resolvedUrl)) continue;
        discovered.push(resolvedUrl);
      }
    }
  }

  // 4. Page links, same-site only, merged after the sitemap's. A JS shell gets
  // one headless-Chrome render so its links exist.
  const pageLinks = [];
  if (includePageLinks && Date.now() < deadline) {
    try {
      const fetchOptions = { timeoutMs: remaining() };
      const page = renderForLinks
        ? await fetchOrScrape(url, { fetchOptions, renderOptions: { timeoutMs: remaining() } })
        : await fetchPage(url, fetchOptions);
      for (const link of page.links || []) {
        const linkUrl = typeof link === 'string' ? link : link.url;
        if (!isSameSite(linkUrl, target)) continue;
        if (!allowed(linkUrl)) continue;
        pageLinks.push(linkUrl);
      }
    } catch (error) {
      notes.push('page links: ' + (error?.message || error));
    }
  }

  const needle = String(search ?? '').trim().toLowerCase();
  const seen = new Set();
  const urls = [];
  let fromSitemaps = 0;
  let fromPageLinks = 0;
  const add = (raw, source) => {
    if (urls.length >= maxLimit) return;
    let u;
    try {
      u = new URL(raw);
    } catch {
      return;
    }
    u.hash = '';
    const key = u.toString();
    if (seen.has(key)) return;
    seen.add(key);
    if (needle && !key.toLowerCase().includes(needle)) return;
    urls.push(key);
    if (source === 'sitemap') fromSitemaps += 1;
    else fromPageLinks += 1;
  };
  for (const u of discovered) add(u, 'sitemap');
  for (const u of pageLinks) add(u, 'page');

  return {
    url,
    origin: target.origin,
    urls,
    fromSitemaps,
    fromPageLinks,
    sitemapsTried,
    notes,
    elapsedMs: Date.now() - started,
  };
}
