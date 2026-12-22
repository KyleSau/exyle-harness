// Parsers and URL builders for the seven keyless engines observed in
// Superbot web_search responses:
//   web vertical:  bing-rss, ddg-html, ddg-lite, brave-html, yahoo-html
//   news vertical: gnews-rss, bing-news-rss
// None of them need an API key. Each one is a public results page or RSS feed,
// so parsers are deliberately forgiving: if one engine changes its markup it
// simply returns fewer results, and the other engines still answer.

const DEFAULT_LIMIT = 10;

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
  hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', copy: '©', reg: '®', trade: '™',
};

export function decodeEntities(value) {
  return String(value ?? '').replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]+);/g, (match, code) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : match;
    }
    const mapped = NAMED_ENTITIES[code.toLowerCase()];
    return mapped === undefined ? match : mapped;
  });
}

export function stripTags(html) {
  const decoded = decodeEntities(
    String(html ?? '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  );
  return decodeEntities(decoded.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function getAttr(attrs, name) {
  const re = new RegExp('(?:^|\\s)' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i');
  const m = re.exec(attrs);
  if (!m) return null;
  return decodeEntities(m[1] ?? m[2] ?? m[3] ?? '');
}

function getTagText(block, tag) {
  const re = new RegExp('<' + tag + '\\b[^>]*>([\\s\\S]*?)<\\/' + tag + '>', 'i');
  const m = re.exec(block);
  return m ? m[1] : '';
}

function toIsoDate(raw) {
  const t = Date.parse(raw);
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
}

function parseRssItems(xml, { limit = DEFAULT_LIMIT } = {}) {
  const results = [];
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = itemRe.exec(xml)) && results.length < limit) {
    const block = m[1];
    const title = stripTags(getTagText(block, 'title'));
    const link = decodeEntities(getTagText(block, 'link')).trim();
    const description = stripTags(getTagText(block, 'description'));
    const source = stripTags(getTagText(block, 'source')) || undefined;
    const publishedAt = toIsoDate(stripTags(getTagText(block, 'pubDate')));
    if (!title || !/^https?:\/\//i.test(link)) continue;
    results.push({
      title,
      url: link,
      snippet: description,
      ...(source ? { source } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    });
  }
  return results;
}

function parseGoogleNewsRss(xml, opts = {}) {
  const results = parseRssItems(xml, opts);
  for (const r of results) {
    if (r.source) {
      const suffix = ' - ' + r.source;
      if (r.title.endsWith(suffix)) r.title = r.title.slice(0, -suffix.length).trim();
    }
  }
  return results;
}

function* anchors(html) {
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    yield { attrs: m[1], inner: m[2], href: getAttr(m[1], 'href'), start: m.index, end: re.lastIndex };
  }
}

function hasClass(attrs, className) {
  const cls = getAttr(attrs, 'class');
  if (!cls) return false;
  return cls.split(/\s+/).includes(className);
}

function extractElementByClass(html, className) {
  const openRe = /<([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g;
  let m;
  while ((m = openRe.exec(html))) {
    if (!hasClass(m[2], className)) continue;
    const tag = m[1].toLowerCase();
    const innerStart = openRe.lastIndex;
    if (m[2].trim().endsWith('/')) return '';
    const tagRe = new RegExp('<\\/?' + tag + '\\b[^>]*>', 'gi');
    tagRe.lastIndex = innerStart;
    let depth = 1;
    let t;
    while ((t = tagRe.exec(html))) {
      if (t[0][1] === '/') depth -= 1;
      else if (!t[0].trim().endsWith('/>')) depth += 1;
      if (depth === 0) return html.slice(innerStart, t.index);
    }
    return html.slice(innerStart);
  }
  return '';
}

function decodeDdgUrl(href) {
  if (!href) return null;
  let h = href.trim();
  if (h.startsWith('//')) h = 'https:' + h;
  try {
    const u = new URL(h, 'https://duckduckgo.com');
    const uddg = u.searchParams.get('uddg');
    if (uddg) return uddg;
    if (/(^|\.)duckduckgo\.com$/i.test(u.hostname) && u.pathname === '/y.js') return null;
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

function parseDdgWithClasses(html, linkClass, snippetClass, limit) {
  const resultAnchors = [...anchors(html)].filter((a) => a.href && hasClass(a.attrs, linkClass));
  const results = [];
  for (let i = 0; i < resultAnchors.length && results.length < limit; i++) {
    const a = resultAnchors[i];
    const url = decodeDdgUrl(a.href);
    const title = stripTags(a.inner);
    if (!url || !title) continue;
    const nextStart = i + 1 < resultAnchors.length ? resultAnchors[i + 1].start : html.length;
    const afterAnchor = html.slice(a.end, nextStart);
    const snippet = stripTags(extractElementByClass(afterAnchor, snippetClass));
    results.push({ title, url, snippet });
  }
  return results;
}

export function parseDdgHtml(html, { limit = DEFAULT_LIMIT } = {}) {
  return parseDdgWithClasses(html, 'result__a', 'result__snippet', limit);
}

export function parseDdgLite(html, { limit = DEFAULT_LIMIT } = {}) {
  return parseDdgWithClasses(html, 'result-link', 'result-snippet', limit);
}

function safeHost(href) {
  try {
    return new URL(href).hostname;
  } catch {
    return '';
  }
}

export function parseBraveHtml(html, { limit = DEFAULT_LIMIT } = {}) {
  const results = [];
  const blocks = [];
  const dataRe = /<div\b[^>]*data-type="web"[^>]*>/gi;
  let m;
  while ((m = dataRe.exec(html))) blocks.push(m.index);
  if (!blocks.length) {
    const divRe = /<div\b([^>]*)>/gi;
    while ((m = divRe.exec(html))) {
      if (hasClass(m[1], 'snippet')) blocks.push(m.index);
    }
  }
  for (let i = 0; i < blocks.length && results.length < limit; i++) {
    const block = html.slice(blocks[i], i + 1 < blocks.length ? blocks[i + 1] : html.length);
    let picked = null;
    for (const a of anchors(block)) {
      if (!a.href || !/^https?:\/\//i.test(a.href.trim())) continue;
      if (/(^|\.)brave\.com$/i.test(safeHost(a.href))) continue;
      picked = a;
      break;
    }
    if (!picked) continue;
    const url = picked.href.trim();
    const titleEl = extractElementByClass(block, 'title');
    const title = stripTags(titleEl) || stripTags(picked.inner);
    const descEl = extractElementByClass(block, 'snippet-description');
    const snippet = stripTags(descEl);
    if (title) results.push({ title, url, snippet });
  }
  return results;
}

function unwrapYahooUrl(href) {
  const h = decodeEntities(String(href ?? '').trim());
  const ru = /\/RU=([^/]+?)\/RK=/.exec(h);
  if (ru) {
    try {
      return decodeURIComponent(ru[1]);
    } catch {
      return h;
    }
  }
  return h;
}

export function parseYahooHtml(html, { limit = DEFAULT_LIMIT } = {}) {
  const results = [];
  const blocks = [];
  const divRe = /<div\b([^>]*)>/gi;
  let m;
  while ((m = divRe.exec(html))) {
    const cls = getAttr(m[1], 'class') || '';
    if (cls.split(/\s+/).includes('algo')) blocks.push(m.index);
  }
  for (let i = 0; i < blocks.length && results.length < limit; i++) {
    const block = html.slice(blocks[i], i + 1 < blocks.length ? blocks[i + 1] : html.length);
    let picked = null;
    for (const a of anchors(block)) {
      if (!a.href) continue;
      const url = unwrapYahooUrl(a.href);
      if (!/^https?:\/\//i.test(url)) continue;
      const title = stripTags(a.inner);
      if (title) {
        picked = { url, title };
        break;
      }
      if (!picked) picked = { url, title: '' };
    }
    if (!picked) continue;
    if (!picked.title) picked.title = stripTags(extractElementByClass(block, 'compTitle'));
    if (!picked.title) continue;
    const snippetEl = extractElementByClass(block, 'compText') || extractElementByClass(block, 'p');
    const snippet = stripTags(snippetEl);
    results.push({ title: picked.title, url: picked.url, snippet });
  }
  return results;
}

export const ENGINES = Object.freeze({
  'bing-rss': {
    id: 'bing-rss',
    vertical: 'web',
    label: 'Bing RSS',
    buildUrl(query) {
      return 'https://www.bing.com/search?format=rss&q=' + encodeURIComponent(query);
    },
    parse(text, opts) {
      return parseRssItems(text, opts);
    },
  },
  'ddg-html': {
    id: 'ddg-html',
    vertical: 'web',
    label: 'DuckDuckGo HTML',
    buildUrl(query) {
      return 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query);
    },
    parse: parseDdgHtml,
  },
  'ddg-lite': {
    id: 'ddg-lite',
    vertical: 'web',
    label: 'DuckDuckGo Lite',
    buildUrl(query) {
      return 'https://lite.duckduckgo.com/lite/?q=' + encodeURIComponent(query);
    },
    parse: parseDdgLite,
  },
  'brave-html': {
    id: 'brave-html',
    vertical: 'web',
    label: 'Brave HTML',
    buildUrl(query) {
      return 'https://search.brave.com/search?q=' + encodeURIComponent(query);
    },
    parse: parseBraveHtml,
  },
  'yahoo-html': {
    id: 'yahoo-html',
    vertical: 'web',
    label: 'Yahoo HTML',
    buildUrl(query) {
      return 'https://search.yahoo.com/search?p=' + encodeURIComponent(query);
    },
    parse: parseYahooHtml,
  },
  'gnews-rss': {
    id: 'gnews-rss',
    vertical: 'news',
    label: 'Google News RSS',
    buildUrl(query) {
      const params = new URLSearchParams({ q: query, hl: 'en-US', gl: 'US', ceid: 'US:en' });
      return 'https://news.google.com/rss/search?' + params.toString();
    },
    parse: parseGoogleNewsRss,
  },
  'bing-news-rss': {
    id: 'bing-news-rss',
    vertical: 'news',
    label: 'Bing News RSS',
    buildUrl(query) {
      return 'https://www.bing.com/news/search?format=rss&q=' + encodeURIComponent(query);
    },
    parse(text, opts) {
      return parseRssItems(text, opts);
    },
  },
});
