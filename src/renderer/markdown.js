'use strict';
/**
 * A small, safe Markdown renderer for model answers.
 *
 * Everything is escaped first; the only tags that come out are the ones built here. No raw HTML passes
 * through, links are http/https only, and nothing the text says can add an attribute. It is safe to call
 * on a half-finished answer while it streams: an unfinished code fence renders as an open code block.
 *
 * Handles: fenced code (language label + Copy button), inline code, headings, bold, italic, strikethrough,
 * links, nested ordered and unordered lists, task items, blockquotes, pipe tables with alignment, rules.
 * Answers also get source chips (a link whose text names its own site) and cards: a fenced block in the language
 * exyle-card holding one JSON object the model was asked for (main/engine-config.js), so far only the weather.
 *
 *   window.renderMarkdown(text, { done, cards, chips }) -> html        window.escapeHtml(text) -> html
 *     done   the text is finished: a card block that never closed shows what it holds, not "Getting the forecast…"
 *     cards  false: exyle-card blocks stay code (thinking, the person's own words)
 *     chips  false: links stay plain links
 */
(function () {
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const unesc = (s) => String(s).replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" }[e]));
  const MAX_DEPTH = 8;
  let opts = {}; // the options of the render running now

  // ---------------------------------------------------------------- sources
  // A link whose text names its site, like [weather.gov](https://forecast.weather.gov/...) or [AccuWeather](...),
  // shows as a small chip: the site's first letter and its domain. The domain is always the link's own host, so a
  // chip never names a site the link does not go to. No icon is fetched: the window loads no outside pictures
  // (index.html, img-src).
  const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
  const SECOND_LEVEL = new Set(['ac', 'co', 'com', 'edu', 'go', 'gob', 'gov', 'mil', 'ne', 'net', 'or', 'org']);

  /** The host of an http(s) address in plain letters, or '' (a numeric address or odd characters: no chip). */
  function hostOf(url) {
    const m = /^https?:\/\/([^/?#\\]*)/i.exec(url);
    if (!m) return '';
    const host = m[1].slice(m[1].lastIndexOf('@') + 1).replace(/:\d*$/, '').replace(/\.$/, '').toLowerCase();
    return host.length <= 253 && DOMAIN.test(host) ? host : '';
  }
  const bareHost = (host) => host.replace(/^www\d*\./, '');
  /** The name a site goes by: "accuweather" for www.accuweather.com, "bbc" for bbc.co.uk. */
  function siteLabel(host) {
    const p = host.split('.');
    const n = p.length;
    return n > 2 && p[n - 1].length === 2 && SECOND_LEVEL.has(p[n - 2]) ? p[n - 3] : p[Math.max(0, n - 2)];
  }
  /**
   * What a chip shows for a link with these words: the domain the words name when the link goes there (or below
   * it: weather.gov for forecast.weather.gov), the link's host when the words are the site's name, else ''.
   */
  function siteShown(words, host) {
    const h = bareHost(host);
    const t = String(words).toLowerCase().replace(/^https?:\/\//, '').replace(/^www\d*\./, '').replace(/\/$/, '');
    if (!t || t.length > 60) return '';
    if (DOMAIN.test(t)) return h === t || h.endsWith(`.${t}`) ? t : '';
    const name = t.replace(/[^a-z0-9]/g, '');
    const label = siteLabel(h);
    return name.length > 1 && (name === label || `the${name}` === label || name === `the${label}`) ? h : '';
  }
  /** `href` and `title` are escaped already; `shown` is a checked domain. */
  function chip(href, shown, title) {
    const letter = (siteLabel(shown).match(/[a-z0-9]/) || ['?'])[0].toUpperCase();
    let tone = 0;
    for (const ch of shown) tone = (tone * 31 + ch.charCodeAt(0)) % 9973;
    return `<a class="src" href="${href}" target="_blank" rel="noopener noreferrer" title="${title}"><span class="src-mark t${tone % 5}" aria-hidden="true">${letter}</span><span class="src-name">${shown}</span></a>`;
  }
  /**
   * A Markdown link as a source chip, or '' to keep it a plain link. `url` and `text` are escaped already.
   * `sources`: the link sits where sources go (after the opening line, or on a "Sources:" line), so any short
   * text will do, and the chip shows the link's host.
   */
  function sourceLink(url, text, sources) {
    if (opts.chips === false) return '';
    const raw = unesc(url);
    const host = hostOf(raw);
    if (!host) return '';
    const words = unesc(text.replace(/\u0000\d+\u0000/g, '')).replace(/[*_~`]/g, '').replace(/\s+/g, ' ').trim();
    const shown = siteShown(words, host) || (sources && words && words.length <= 60 && words.split(' ').length <= 6 ? bareHost(host) : '');
    if (!shown) return '';
    return chip(url, shown, esc(words && words.toLowerCase() !== shown ? `${words}: ${raw}` : raw));
  }

  // Where sources go: right after an answer's opening line (engine-config.js asks for a bold one), or on a line
  // that starts "Sources:". Such a line holds nothing but links, with commas, dots or bars between them.
  const LEAD = /^(\*\*(?=\S)[^\n]*?\S\*\*(?!\*))(.*)$/;
  const LABELLED = /^\s*(?:sources?|via)\s*:/i;
  const RAW_LINK = /!?\[[^\]\n]*\]\([^)\n]*\)\)?/g;
  // One run of separators, then at most a label and another run: never two runs side by side, which would take
  // time that grows with the square of a long line's length.
  const BETWEEN = /^[\s,;|/()\u00b7\u2022\u2013-]*(?:(?:sources?|via)\s*:[\s,;|/()\u00b7\u2022\u2013-]*)?$/i;
  function linksOnly(line) {
    let n = 0;
    const rest = line.replace(RAW_LINK, () => {
      n += 1;
      return ' ';
    });
    return n > 0 && BETWEEN.test(rest.replace(/\band\b/gi, ' '));
  }

  // ---------------------------------------------------------------- inline

  function emphasis(t) {
    return t
      .replace(/\*\*\*(?=\S)([^\n]*?\S)\*\*\*/g, '<strong><em>$1</em></strong>')
      .replace(/\*\*(?=\S)([^\n]*?\S)\*\*(?!\*)/g, '<strong>$1</strong>')
      .replace(/(^|[^\w])__(?=\S)([^\n]*?\S)__(?!\w)/g, '$1<strong>$2</strong>')
      .replace(/\*(?=[^\s*])([^*\n]*?[^\s*])\*(?!\*)/g, '<em>$1</em>')
      .replace(/(^|[^\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?!\w)/g, '$1<em>$2</em>')
      .replace(/~~(?=\S)([^\n]*?\S)~~/g, '<del>$1</del>');
  }

  // A web address: no spaces, no angle brackets, one level of balanced brackets, and never a placeholder
  // (so nothing kept aside can ever land inside an href).
  const URL_RE = 'https?:\\/\\/(?:[^\\s()<>\\u0000]|\\([^\\s()<>\\u0000]*\\))+';
  const LINK_RE = new RegExp(`!?\\[([^\\]\\n]*)\\]\\(\\s*(${URL_RE})(?:\\s+(?:&quot;|&#39;)[^\\n]*?(?:&quot;|&#39;))?\\s*\\)`, 'g');
  const BARE_RE = new RegExp(URL_RE, 'g');
  const anchor = (url, text) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${text}</a>`;

  /** One line of text. `sources`: its links are sources (sourceLink). */
  function inline(src, sources) {
    const kept = [];
    const keep = (html) => `\u0000${kept.push(html) - 1}\u0000`;
    let t = String(src).replace(/\u0000/g, '');
    // code spans first: nothing inside them is formatted
    t = t.replace(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, (_, ticks, code) => {
      let c = code;
      if (c.length > 2 && c.startsWith(' ') && c.endsWith(' ') && c.trim()) c = c.slice(1, -1);
      return keep(`<code>${esc(c)}</code>`);
    });
    // backslash escapes
    t = t.replace(/\\([\\`*_{}[\]()#+\-.!|~<>])/g, (_, ch) => keep(esc(ch)));
    t = esc(t);
    // [text](address) and ![alt](address); an image becomes a link, since outside pictures are not loaded.
    // A link that names its site is a source chip.
    t = t.replace(LINK_RE, (_, text, url) => keep(sourceLink(url, text, sources) || anchor(url, emphasis(text) || url)));
    // bare addresses
    t = t.replace(BARE_RE, (url) => {
      let u = url;
      let tail = '';
      for (;;) {
        const m = u.match(/(?:[.,;:!?*_~]|&quot;|&#39;|&gt;|&lt;)$/);
        if (m) {
          tail = m[0] + tail;
          u = u.slice(0, -m[0].length);
          continue;
        }
        if (u.endsWith(')') && u.split(')').length > u.split('(').length) {
          tail = `)${tail}`;
          u = u.slice(0, -1);
          continue;
        }
        break;
      }
      return /^https?:\/\/[^/]/.test(u) ? keep(anchor(u, u)) + tail : url;
    });
    t = emphasis(t);
    for (let n = 0; n < 6 && t.includes('\u0000'); n++) t = t.replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)] || '');
    return t;
  }

  // ---------------------------------------------------------------- cards
  // ```exyle-card holds one JSON object (engine-config.js). Every field is optional. Text is escaped and cut short,
  // a number must be a number, a link must be http(s). Anything that is not a card this app knows shows as code.
  const CARD_MAX = 20000; // characters of JSON; a bigger block is shown as code
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  /** Short plain text from a string (or a number), cut at `max` characters; anything else is ''. */
  function cut(v, max) {
    const s = typeof v === 'number' && Number.isFinite(v) ? String(v) : typeof v === 'string' ? v : '';
    const chars = Array.from(s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim());
    return chars.length > max ? `${chars.slice(0, max - 1).join('').trimEnd()}…` : chars.join('');
  }
  /** A whole number from a number (or a string of only digits) between lo and hi, or null. */
  function num(v, lo, hi) {
    const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*-?\d{1,4}(?:\.\d{1,3})?\s*$/.test(v) ? Number(v) : NaN;
    if (!Number.isFinite(n) || n < lo || n > hi) return null;
    return Math.round(n) || 0; // never "-0"
  }
  function unitOf(u) {
    const s = typeof u === 'string' ? u.replace(/[\s°º]/g, '').toLowerCase() : '';
    return s === 'f' || s === 'fahrenheit' ? 'F' : s === 'c' || s === 'celsius' ? 'C' : '';
  }
  const SAFE_URL = /^https?:\/\/[^\s"'<>\\^`{|}\u0000-\u001f\u007f]{1,2040}$/i;

  // Weather icons drawn here (no pictures are loaded): stroked like the app's other icons, sun and rain in the
  // theme's warm and cool colors (answer.css).
  const CLOUD = '<path d="M6.5 18a4 4 0 0 1-.4-7.98A6 6 0 0 1 17.7 9a4.5 4.5 0 0 1-.2 9Z"/>';
  const HIGH_CLOUD = '<path d="M6.5 15a4 4 0 0 1-.4-7.98A6 6 0 0 1 17.7 6a4.5 4.5 0 0 1-.2 9Z"/>';
  const SKY = {
    sun: '<circle class="wx-sun" cx="12" cy="12" r="4"/><path class="wx-sun" d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/>',
    partly: '<circle class="wx-sun" cx="9.5" cy="10" r="3.6"/><path class="wx-sun" d="M4.5 10H3M6 6.5 4.9 5.4M9.5 5V3.5M13 6.5l1.1-1.1M6 13.5l-1.1 1.1"/><path class="wx-fill" d="M9.5 20.5a3.2 3.2 0 0 1-.3-6.38A4.8 4.8 0 0 1 18.4 13a3.75 3.75 0 0 1-.15 7.5Z"/>',
    cloud: CLOUD,
    rain: `${HIGH_CLOUD}<path class="wx-drop" d="M8 18.5 7 21M12.5 18.5l-1 2.5M17 18.5 16 21"/>`,
    storm: `${HIGH_CLOUD}<path class="wx-bolt" d="M13 15.5 10.5 19h3.5l-2.5 3.5"/>`,
    snow: `${HIGH_CLOUD}<path class="wx-flake" d="M8 18.5h.01M12 18.5h.01M16 18.5h.01M10 21.5h.01M14 21.5h.01"/>`,
    fog: `${HIGH_CLOUD}<path class="wx-mist" d="M4 18.5h16M7 21.5h10"/>`,
    wind: '<path d="M3 9h11a2.5 2.5 0 1 0-2.5-2.5M3 13h15.5a2.5 2.5 0 1 1-2.5 2.5M3 17h7"/>',
    temp: '<path d="M10 13.7V5a2 2 0 0 1 4 0v8.7a4 4 0 1 1-4 0Z"/><path d="M12 9.5V17"/>',
  };
  function skyKind(condition) {
    const c = condition.toLowerCase();
    if (/thunder|storm|lightning/.test(c)) return 'storm';
    if (/snow|sleet|flurr|blizzard|ice|hail|wintry/.test(c)) return 'snow';
    if (/rain|shower|drizzle/.test(c)) return 'rain';
    if (/fog|mist|haze|smoke|dust/.test(c)) return 'fog';
    if (/partly|mostly sunny|partial|intervals|few clouds|scattered clouds|some sun/.test(c)) return 'partly';
    if (/cloud|overcast/.test(c)) return 'cloud';
    if (/clear|sun|fair|hot/.test(c)) return 'sun';
    if (/wind|breez|gust/.test(c)) return 'wind';
    return 'temp';
  }
  /** The icon for a condition; `named`: it says the condition itself (no text next to it). */
  function skyIcon(condition, cls, named) {
    const label = named && condition ? ` role="img" aria-label="${esc(condition)}"><title>${esc(condition)}</title>` : ' aria-hidden="true">';
    return `<svg class="wx-ico${cls}" viewBox="0 0 24 24"${label}${SKY[skyKind(condition)]}</svg>`;
  }

  function weatherCard(d) {
    const now = obj(d.now);
    const unit = unitOf(now.unit !== undefined ? now.unit : d.unit);
    const temp = num(now.temp, -150, 150);
    const sky = cut(now.condition, 40);
    const feels = num(now.feels, -150, 150);
    const humidity = num(now.humidity, 0, 100);
    const wind = cut(now.wind, 30);
    const days = (Array.isArray(d.days) ? d.days : [])
      .slice(0, 10)
      .map((x) => {
        const day = obj(x);
        return { name: cut(day.name, 14), high: num(day.high, -150, 150), low: num(day.low, -150, 150), sky: cut(day.condition, 40) };
      })
      .filter((x) => x.name || x.high !== null || x.low !== null);
    if (temp === null && !sky && !days.length) return ''; // nothing to show: the block stays code
    const place = cut(d.place, 60);
    const region = cut(d.region, 60);
    const src = obj(d.source);
    const name = cut(src.name, 60);
    const url = typeof src.url === 'string' && SAFE_URL.test(src.url) ? src.url : '';
    const host = url && hostOf(url);
    let source = '';
    if (host) {
      const shown = siteShown(name, host) || bareHost(host);
      source = chip(esc(url), shown, esc(name && name.toLowerCase() !== shown ? `${name}: ${url}` : url));
    } else if (name) source = `<span class="src-plain">${esc(name)}</span>`;

    const meta = [feels !== null && `Feels ${feels}°`, humidity !== null && `Humidity ${humidity}%`, wind && `Wind ${esc(wind)}`].filter(Boolean).join(' · ');
    const head = `<div class="wx-head"><div class="wx-place"><strong>${esc(place || 'Weather')}</strong>${region ? `<span>${esc(region)}</span>` : ''}</div>${source}</div>`;
    const reading = temp === null ? '' : `<span class="wx-temp">${temp}<span class="wx-unit">°${unit}</span></span>`;
    const said = (sky ? `<span class="wx-cond">${esc(sky)}</span>` : '') + (meta ? `<span class="wx-meta">${meta}</span>` : '');
    const current = reading || said ? `<div class="wx-now">${skyIcon(sky, ' wx-big', false)}${reading}<div class="wx-sky">${said}</div></div>` : '';
    const tile = (x) => {
      const high = x.high === null ? '' : `<span class="wx-hi"><span class="sr-only">High </span>${x.high}°</span>`;
      const low = x.low === null ? '' : `<span class="wx-lo"><span class="sr-only">Low </span>${x.low}°</span>`;
      return `<li class="wx-day"><span class="wx-dname">${esc(x.name)}</span>${skyIcon(x.sky, '', true)}${high || low ? `<span class="wx-temps">${high}${low}</span>` : ''}</li>`;
    };
    const tiles = days.length ? `<ol class="wx-days">${days.map(tile).join('')}</ol>` : '';
    return `<div class="wx" role="group" aria-label="${esc(`Weather: ${[place, region].filter(Boolean).join(', ') || 'forecast'}`)}">${head}${current}${tiles}</div>`;
  }

  /** The card a block holds, or '' when it holds none this app knows. */
  function cardHtml(json) {
    if (json.length > CARD_MAX) return '';
    let data;
    try {
      data = JSON.parse(json);
    } catch {
      return '';
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return '';
    const type = typeof data.type === 'string' ? data.type.trim().toLowerCase() : '';
    return type === 'weather' ? weatherCard(data) : '';
  }
  /** A card block. Until it is finished (closed, or the answer done) a half-written card is a short note, not JSON. */
  function cardBlock(json, finished) {
    const card = cardHtml(json);
    if (card) return card;
    if (finished) return codeBlock(json, 'json');
    const kind = (/"type"\s*:\s*"([^"]*)"/.exec(json) || [])[1];
    const note = !kind || kind.trim().toLowerCase() === 'weather' ? 'Getting the forecast…' : 'Getting the details…';
    return `<div class="card-wait" role="status"><span class="spinner" aria-hidden="true"></span><span>${note}</span></div>`;
  }

  // ---------------------------------------------------------------- blocks

  const FENCE = /^( {0,3})(`{3,}|~{3,})[ \t]*([^\s`]*)(.*)$/;
  const HEADING = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
  const RULE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
  const QUOTE = /^ {0,3}>[ \t]?/;
  const ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)(\S.*)$/;
  const DELIM = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

  const blank = (line) => /^\s*$/.test(line);
  /** Leading white space in columns (a tab counts as four). */
  function indentOf(line) {
    let n = 0;
    for (const ch of line) {
      if (ch === ' ') n += 1;
      else if (ch === '\t') n += 4;
      else break;
    }
    return n;
  }
  /** The line without its first `cols` columns of white space. */
  function outdent(line, cols) {
    let n = 0;
    let i = 0;
    while (i < line.length && n < cols) {
      if (line[i] === ' ') n += 1;
      else if (line[i] === '\t') n += 4;
      else break;
      i += 1;
    }
    return line.slice(i);
  }

  function fenceAt(line) {
    const m = line.match(FENCE);
    if (!m) return null;
    if (m[2][0] === '`' && (m[3] + m[4]).includes('`')) return null; // inline code that happens to start a line
    return { indent: m[1].length, char: m[2][0], size: m[2].length, lang: (m[3].match(/^[\w+#.-]{1,24}/) || [''])[0] };
  }

  function splitRow(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    const cells = [];
    let cur = '';
    for (let k = 0; k < s.length; k++) {
      if (s[k] === '\\' && s[k + 1] === '|') {
        cur += '\\|';
        k += 1;
      } else if (s[k] === '|') {
        cells.push(cur.trim());
        cur = '';
      } else cur += s[k];
    }
    cells.push(cur.trim());
    return cells;
  }

  function tableAt(lines, i) {
    if (i + 1 >= lines.length || !lines[i].includes('|') || !lines[i + 1].includes('-') || !DELIM.test(lines[i + 1])) return null;
    const head = splitRow(lines[i]);
    const marks = splitRow(lines[i + 1]);
    if (head.length !== marks.length) return null;
    return { head, align: marks.map((c) => (/^:-+:$/.test(c) ? 'c' : /-+:$/.test(c) ? 'r' : '')) };
  }

  /** Can this line start a block in the middle of a paragraph? */
  function interrupts(lines, i) {
    const line = lines[i];
    if (fenceAt(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line)) return true;
    const item = line.match(ITEM);
    if (item && (!/\d/.test(item[2]) || /^1[.)]$/.test(item[2]))) return true;
    return !!tableAt(lines, i);
  }

  function codeBlock(code, lang) {
    const label = String(lang || '').toLowerCase();
    const hl = window.exyleHighlight;
    let body;
    try {
      body = hl ? hl(code, label) : esc(code);
    } catch {
      body = esc(code);
    }
    return `<div class="codeblock"><div class="codebar"><span class="codelang">${esc(label || 'text')}</span><button type="button" class="codecopy" data-copy-code>Copy</button></div><pre><code>${body}</code></pre></div>`;
  }

  function list(lines, start, depth) {
    const first = lines[start].match(ITEM);
    const base = indentOf(first[1]);
    const ordered = /\d/.test(first[2]);
    const from = ordered ? Number(first[2].slice(0, -1)) : 1;
    const items = [];
    let i = start;
    while (i < lines.length) {
      const m = lines[i].match(ITEM);
      if (!m) break;
      const ind = indentOf(m[1]);
      if (ind < base || ind > base + 1 || /\d/.test(m[2]) !== ordered) break;
      const content = base + m[2].length + Math.min(m[3].length, 4);
      const body = [m[4]];
      i += 1;
      while (i < lines.length) {
        if (blank(lines[i])) {
          let j = i + 1;
          while (j < lines.length && blank(lines[j])) j += 1;
          if (j < lines.length && indentOf(lines[j]) >= base + 2) {
            body.push('');
            i = j;
            continue;
          }
          break;
        }
        if (indentOf(lines[i]) >= base + 2) {
          body.push(outdent(lines[i], content));
          i += 1;
          continue;
        }
        break;
      }
      items.push(body);
      // a blank line between two items of the same list does not end the list
      if (i < lines.length && blank(lines[i])) {
        let j = i + 1;
        while (j < lines.length && blank(lines[j])) j += 1;
        const next = j < lines.length ? lines[j].match(ITEM) : null;
        if (next && indentOf(next[1]) >= base && indentOf(next[1]) <= base + 1 && /\d/.test(next[2]) === ordered) i = j;
      }
    }
    const html = items
      .map((body) => {
        const task = body[0].match(/^\[([ xX])\][ \t]+(.*)$/);
        if (task) body[0] = task[2];
        const parts = blocks(body, depth + 1);
        const inner = parts.map((b, k) => (b.p && k === 0 ? b.h : b.p ? `<p>${b.h}</p>` : b.h)).join('');
        return task ? `<li class="task"><input type="checkbox" disabled${task[1] === ' ' ? '' : ' checked'}> ${inner}</li>` : `<li>${inner}</li>`;
      })
      .join('');
    const tag = ordered ? 'ol' : 'ul';
    return { html: `<${tag}${ordered && from !== 1 ? ` start="${from}"` : ''}>${html}</${tag}>`, next: i };
  }

  /** Turn lines into blocks: [{ h: html, p: true when it is a plain paragraph }]. */
  function blocks(lines, depth) {
    const out = [];
    let i = 0;
    let lead = false; // the first block is an answer's bold opening line
    const deep = depth >= MAX_DEPTH;
    while (i < lines.length) {
      const line = lines[i];
      if (blank(line)) {
        i += 1;
        continue;
      }
      const fence = fenceAt(line);
      if (fence) {
        const body = [];
        i += 1;
        const close = new RegExp(`^ {0,3}\\${fence.char}{${fence.size},}[ \\t]*$`);
        while (i < lines.length && !close.test(lines[i])) body.push(outdent(lines[i++], fence.indent));
        const closed = i < lines.length;
        i += 1;
        const card = fence.lang.toLowerCase() === 'exyle-card' && opts.cards !== false;
        out.push({ h: card ? cardBlock(body.join('\n'), closed || opts.done === true) : codeBlock(body.join('\n'), fence.lang) });
        continue;
      }
      const h = line.match(HEADING);
      if (h) {
        const n = Math.min(6, h[1].length + 2);
        out.push({ h: `<h${n}>${inline(h[2])}</h${n}>` });
        i += 1;
        continue;
      }
      if (RULE.test(line)) {
        out.push({ h: '<hr>' });
        i += 1;
        continue;
      }
      if (!deep && QUOTE.test(line)) {
        const body = [];
        while (i < lines.length && QUOTE.test(lines[i])) body.push(lines[i++].replace(QUOTE, ''));
        out.push({ h: `<blockquote>${blocks(body, depth + 1).map((b) => (b.p ? `<p>${b.h}</p>` : b.h)).join('')}</blockquote>` });
        continue;
      }
      if (!deep && ITEM.test(line)) {
        const l = list(lines, i, depth);
        out.push({ h: l.html });
        i = l.next;
        continue;
      }
      const table = tableAt(lines, i);
      if (table) {
        const cls = (k) => (table.align[k] ? ` class="al-${table.align[k]}"` : '');
        const rows = [];
        i += 2;
        while (i < lines.length && !blank(lines[i]) && lines[i].includes('|')) rows.push(splitRow(lines[i++]));
        const head = table.head.map((c, k) => `<th${cls(k)}>${inline(c)}</th>`).join('');
        const body = rows.map((r) => `<tr>${table.head.map((_, k) => `<td${cls(k)}>${inline(r[k] || '')}</td>`).join('')}</tr>`).join('');
        out.push({ h: `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>` });
        continue;
      }
      const para = [line];
      i += 1;
      while (i < lines.length && !blank(lines[i]) && (deep || !interrupts(lines, i))) para.push(lines[i++]);
      // An answer that opens with its answer in bold: the links right after that line are its sources (chips).
      const opening = depth === 0 && !out.length && LEAD.test(para[0].trim());
      const afterOpening = depth === 0 && out.length === 1 && lead;
      if (opening) lead = true;
      const html = para.map((l, k) => {
        const s = l.trim();
        if (opening && k === 0) {
          // Split only when nothing but links follows the bold answer, so every other line renders as it always has.
          const [, bold, rest] = LEAD.exec(s);
          return rest && linksOnly(rest) ? inline(bold) + inline(rest, true) : inline(s);
        }
        return inline(s, (opening || afterOpening || LABELLED.test(s)) && linksOnly(s));
      });
      out.push({ p: true, h: html.join('<br>') });
    }
    return out;
  }

  function render(md, options) {
    opts = options && typeof options === 'object' ? options : {};
    try {
      const lines = String(md == null ? '' : md).replace(/\r\n?/g, '\n').split('\n');
      return blocks(lines, 0)
        .map((b) => (b.p ? `<p>${b.h}</p>` : b.h))
        .join('');
    } finally {
      opts = {};
    }
  }

  window.renderMarkdown = render;
  window.escapeHtml = esc;
})();
