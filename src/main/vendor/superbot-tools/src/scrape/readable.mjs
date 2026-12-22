// Page markup in, readable content out: the main text as Markdown and as plain text, with the page's own facts
// (title, description, language, author, date) and its links. Works on the tree from dom.mjs. No dependencies.
//
// How the main text is found:
//   1. drop what is never text (scripts, forms, frames) and what the page hides
//   2. drop page furniture: menus, footers, sidebars, share bars, cookie notices, by tag, role and class name.
//      A piece that holds a large share of the page's own words is kept whatever it is called.
//   3. read <main> or <article> when it holds most of what is left, otherwise everything left
//   4. when the markup has almost no text, read the text the page carries as data (JSON-LD, app state)

import { decodeEntities, find, findAll, parseHtml, rawText, walk } from './dom.mjs';

const NEVER = new Set(['script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'object', 'embed', 'audio', 'video', 'map',
  'head', 'link', 'meta', 'title', 'select', 'datalist', 'input', 'textarea', 'progress', 'meter', 'dialog', 'noembed', 'noframes', 'portal']);
const BLOCK = new Set(['address', 'article', 'aside', 'blockquote', 'body', 'center', 'dd', 'details', 'dialog', 'dir', 'div', 'dl', 'dt', 'fieldset',
  'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'html', 'legend', 'li', 'main', 'menu', 'nav', 'ol',
  'optgroup', 'p', 'pre', 'section', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul']);
const HEADING = /^h[1-6]$/;

// Class and id words that name page furniture. Matched as whole words after splitting camelCase, "-" and "_".
const FURNITURE = new Set(['nav', 'navbar', 'navigation', 'menu', 'submenu', 'megamenu', 'offcanvas', 'breadcrumb', 'breadcrumbs', 'footer', 'sidebar',
  'share', 'sharing', 'sharethis', 'addtoany', 'social', 'socials', 'newsletter', 'subscribe', 'advert', 'advertisement', 'ads', 'adsense', 'sponsor',
  'pagination', 'pager', 'toolbar', 'topbar', 'masthead', 'skip', 'related', 'recommended', 'recommendations', 'comments', 'disqus', 'popup', 'modal',
  'lightbox', 'tooltip', 'copyright', 'minicart', 'searchform', 'searchbox', 'dropdown', 'colophon']);
// Of those, words that sites also give to boxes of real text: an answer that folds open, a legal notice, a closing part.
const MAYBE_TEXT = new Set(['dropdown', 'copyright', 'footer', 'menu', 'submenu', 'toolbar', 'skip', 'social', 'masthead', 'topbar']);
const CONSENT = /\b(cookie|cookies|consent|gdpr|onetrust|cookiebot|cmp (box|banner|container|modal|wrapper|ui)|privacy banner|didomi|usercentrics|truste|borlabs)\b/;
const ROLES = new Set(['navigation', 'banner', 'contentinfo', 'complementary', 'search', 'dialog', 'alertdialog', 'menu', 'menubar', 'toolbar', 'tooltip', 'tablist']);
const CONSENT_TEXT = /cookie|consent|datenschutz|privacidad|confidentialité|rgpd|gdpr/gi;

const len = (s) => { let n = 0; for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 32) n++; return n; };
const words = (el) => {
  if (el._w === undefined) {
    const s = (el.attrs.class || '') + ' ' + (el.attrs.id || '');
    el._w = s.length > 1 ? s.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[^A-Za-z0-9]+/g, ' ').toLowerCase().trim() : '';
  }
  return el._w;
};

function isHidden(el) {
  const a = el.attrs;
  if (a.hidden !== undefined && a.hidden !== 'until-found') return true;
  return !!a.style && /display\s*:\s*none/i.test(a.style); // "visibility: hidden" is mostly a gallery that has not loaded yet
}

/**
 * React sends slow parts of a page late, as <div hidden id="S:1">, and a script moves each one to its place, marked by
 * <template id="B:1">. Do that move here, so the text is read, and read in the right order.
 */
function placeStreamed(body) {
  const late = findAll(body, (x) => x.tag === 'div' && x.attrs.hidden !== undefined && /^S:[0-9a-f]+$/i.test(x.attrs.id || ''));
  if (!late.length) return;
  const slots = new Map(findAll(body, (x) => x.tag === 'template' && /^[BP]:/.test(x.attrs.id || '')).map((x) => [x.attrs.id.slice(2), x]));
  for (const part of late) {
    delete part.attrs.hidden;
    const slot = slots.get(part.attrs.id.slice(2));
    if (!slot || !slot.parent) continue;
    let inside = false;
    for (let e = slot; e; e = e.parent) if (e === part) inside = true;
    if (inside) continue;
    part.parent.children.splice(part.parent.children.indexOf(part), 1);
    slot.parent.children.splice(slot.parent.children.indexOf(slot), 1, part);
    part.parent = slot.parent;
  }
}

/** A cookie notice with no telling name: a short box that talks about cookies more than once and has a button to accept. */
function asksConsent(el) {
  if (el._n > 1500 || el.tag === 'p' || el.tag === 'li') return false;
  const buttons = findAll(el, (b) => b.tag === 'button').map(rawText).join(' ');
  if (!/accept|agree|allow|reject|\bok\b|akzept|akkoord|zustimm|godta/i.test(buttons)) return false;
  return (visible(el).match(CONSENT_TEXT) || []).length > 1; // what people see: a script or style in it says nothing
}

/** Count each element's own words: `n` all text, `link` text inside links. Marks what is never read. */
function measure(el, inLink = false) {
  let n = 0;
  let link = 0;
  for (const c of el.children) {
    if (c.text !== undefined) { const k = len(c.text); n += k; if (inLink) link += k; continue; }
    // A shadow root arrives as <template shadowrootmode>: it is the visible part of its element.
    if (NEVER.has(c.tag) && c.attrs.shadowrootmode === undefined) { c._skip = true; continue; }
    if (/\bkatex html\b/.test(words(c))) { c._skip = true; continue; }
    if (c.tag === 'button' && !(HEADING.test(el.tag) || el.tag === 'summary' || (c.attrs['aria-expanded'] !== undefined && len(rawText(c)) > 12))) { c._skip = true; continue; }
    measure(c, inLink || c.tag === 'a');
    n += c._n;
    link += c._link;
  }
  el._n = n;
  el._link = link;
}

/**
 * Mark hidden parts and page furniture under `el` to be skipped (`_skip` says why). `all` is the whole page's text and
 * `total` the part of it outside links: a piece is kept, whatever it is called, when it is a large share of either.
 */
function prune(el, total, all, inMain) {
  for (const c of el.children) {
    if (c.text !== undefined || c._skip) continue;
    const own = c._n - c._link; // words that are not link text
    const share = total ? own / total : 0;
    const bulk = all ? c._n / all : 0;
    if (isHidden(c) && share < 0.4 && bulk < 0.6) { c._skip = 'hidden'; continue; }
    const w = words(c);
    const role = (c.attrs.role || '').toLowerCase();
    if (c._n < 3000 && c.tag !== 'body' && c.tag !== 'main' && c.tag !== 'article' && !HEADING.test(c.tag)) {
      const named = CONSENT.test(w) && !/\b(recipe|policy|content|page|article|post)\b/.test(w);
      if ((named || asksConsent(c)) && share < 0.9 && !find(c, (x) => x.tag === 'h1' || x.tag === 'main' || x.tag === 'article')) {
        c._skip = 'consent';
        continue;
      }
    }
    let furniture = c.tag === 'nav' || ROLES.has(role) || (c.tag === 'footer' && !inMain);
    if (!furniture && c.tag === 'footer') furniture = c._link > own;
    if (!furniture && c.tag === 'header' && !inMain) furniture = !find(c, (h) => h.tag === 'h1') || c._link > own * 2;
    // Inside an article, an <aside> of prose is a note or a warning; one of links is a sidebar.
    if (!furniture && c.tag === 'aside') furniture = !inMain || c._link > c._n * 0.4;
    if (!furniture && w && c.tag !== 'body' && c.tag !== 'main' && c.tag !== 'article' && !HEADING.test(c.tag)) {
      const named = w.split(' ').filter((x) => FURNITURE.has(x));
      furniture = named.length > 0 && !(c.tag === 'p' || c.tag === 'a' || c.tag === 'span');
      // Several sentences with hardly a link are text, whatever the box is called. A page's last lines stay out.
      if (furniture && own >= 250 && c._link <= own * 0.1 && named.every((x) => MAYBE_TEXT.has(x)) && !find(c, (x) => x.tag === 'form' || x.tag === 'nav')) furniture = false;
    }
    if (furniture) {
      const h1 = find(c, (h) => h.tag === 'h1' && len(rawText(h)) > 3);
      const menu = c.tag === 'nav' || c.tag === 'footer' || role === 'navigation' || role === 'contentinfo';
      if (share < (h1 ? 0.05 : 0.3) && (menu || bulk < 0.5)) { c._skip = 'furniture'; continue; }
    }
    prune(c, total, all, inMain || c.tag === 'main' || c.tag === 'article' || role === 'main');
  }
}

/** Visible text of an element, one line. */
function visible(el) {
  if (el.text !== undefined) return el.text;
  if (el._skip) return '';
  let s = '';
  for (const c of el.children) s += (c.text !== undefined ? c.text : (BLOCK.has(c.tag) || c.tag === 'br' ? ' ' + visible(c) + ' ' : visible(c)));
  return s;
}
const oneLine = (s) => s.replace(/\s+/g, ' ').trim();

function left(el) {
  if (el._skip) return { n: 0, link: 0 };
  let n = 0;
  let link = 0;
  for (const c of el.children) {
    if (c.text !== undefined) { n += len(c.text); continue; }
    const k = left(c);
    n += k.n;
    link += c.tag === 'a' ? k.n : k.link;
  }
  return { n, link };
}

// ---- Markdown ------------------------------------------------------------------------------------------------------

const hasBlock = (el) => {
  if (el._b === undefined) el._b = el.children.some((c) => c.text === undefined && !c._skip && (BLOCK.has(c.tag) || hasBlock(c)));
  return el._b;
};
const squeeze = (s) => s.replace(/[ \t\f\v\r\u00a0]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{2,}/g, '\n').trim();
/** Put marks around text but outside its edge spaces, so "** bold**" never happens. */
const wrap = (s, mark) => { const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(s); return m[2] && !m[2].includes('\n') ? m[1] + mark + m[2] + mark + m[3] : s; };

function address(href, ctx) {
  const raw = (href || '').trim();
  if (!raw || raw[0] === '#' || /^(javascript|data|blob|about):/i.test(raw)) return '';
  if (/^(mailto|tel):/i.test(raw)) return raw;
  try { return new URL(raw, ctx.base).toString().replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/ /g, '%20'); } catch { return ''; }
}

function altText(el) {
  const img = find(el, (x) => (x.tag === 'img' && x.attrs.alt) || x.attrs['aria-label']);
  return oneLine((img && (img.attrs.alt || img.attrs['aria-label'])) || el.attrs['aria-label'] || el.attrs.title || '');
}

function tex(el) {
  const note = find(el, (x) => x.tag === 'annotation' && /tex/i.test(x.attrs.encoding || ''));
  return oneLine(note ? rawText(note) : el.attrs.alttext || '');
}

const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;
const firstLetter = (s) => /[\p{L}\p{N}]/u.exec(s.slice(0, 40))?.[0] || '';
/** The last letter of the text so far, looking past the address when it ends in a link. */
const lastLetter = (s) => { const t = s.slice(-600).replace(/\]\([^()\s]*\)$/, ''); return /[\p{L}\p{N}](?=[^\p{L}\p{N}]*$)/u.exec(t)?.[0] || ''; };

function inline(el, ctx) {
  let out = '';
  let prev = null; // the last element child, when nothing but it came before
  for (const c of el.children) {
    if (c.text !== undefined) { out += c.text.replace(/\s+/g, ' '); prev = null; continue; }
    if (c._skip) continue;
    let s;
    switch (c.tag) {
      case 'br': s = '\n'; break;
      case 'wbr': s = ''; break;
      case 'img': s = ctx.images && c.attrs.src && !/^data:/i.test(c.attrs.src) ? `![${oneLine(c.attrs.alt || '').replace(/[[\]]/g, '')}](${address(c.attrs.src, ctx)})` : ''; break;
      case 'a': {
        const text = squeeze(inline(c, ctx)).replace(/\n/g, ' ') || (ctx.plain ? '' : altText(c));
        const url = ctx.plain ? '' : address(c.attrs.href, ctx);
        const lead = /^\s/.test(visible(c)) ? ' ' : '';
        const tail = /\s$/.test(visible(c)) ? ' ' : '';
        s = text ? lead + (url ? `[${text.replace(/\]\(/g, '] (')}](${url})` : text) + tail : '';
        break;
      }
      case 'strong': case 'b': s = inline(c, ctx); if (!ctx.plain && !ctx.heading) s = wrap(s, '**'); break;
      case 'em': case 'i': s = inline(c, ctx); if (!ctx.plain && !ctx.heading) s = wrap(s, '*'); break;
      case 'del': case 's': case 'strike': s = inline(c, ctx); if (!ctx.plain) s = wrap(s, '~~'); break;
      case 'code': case 'kbd': case 'samp': case 'tt': {
        const t = oneLine(visible(c));
        s = !t || ctx.plain ? t : t.includes('`') ? '`` ' + t + ' ``' : '`' + t + '`';
        break;
      }
      case 'math': { const t = tex(c); s = t ? (ctx.plain ? t : `$${t}$`) : visible(c); break; }
      default: s = hasBlock(c) ? ' ' + inline(c, ctx) + ' ' : inline(c, ctx);
    }
    // Two elements side by side with no space between them are two pieces of text to a reader: a label and its value.
    // Chinese, Japanese and Thai put no space between words, so there it would break one in two.
    if (prev && s && /[\p{L}\p{N}%)\]*]$/u.test(out) && /^[\p{L}\p{N}[$€£*(]/u.test(s) && prev.size > 1 && !(UNSPACED.test(lastLetter(out)) && UNSPACED.test(firstLetter(s)))) out += ' ';
    out += s;
    prev = s ? { size: s.length } : prev;
  }
  return out;
}

const indent = (s, pad) => s.split('\n').map((l) => (l ? pad + l : l)).join('\n');

function list(el, ctx, ordered) {
  const items = [];
  let n = parseInt(el.attrs.start, 10) || 1;
  for (const c of el.children) {
    if (c.text !== undefined || c._skip) continue;
    const parts = c.tag === 'li' ? blocks(c, ctx) : (c.tag === 'ul' || c.tag === 'ol') ? list(c, ctx, c.tag === 'ol') : block(c, ctx);
    if (!parts.length) continue;
    if (c.tag !== 'li') { items.push(indent(parts.join('\n'), '  ')); continue; }
    const mark = ctx.plain ? '' : ordered ? `${n}. ` : '- ';
    const loose = parts.some((p) => p.includes('```') || p.includes('\n|'));
    const body = parts.join(loose ? '\n\n' : '\n');
    items.push(mark + indent(body, ' '.repeat(mark.length)).slice(mark.length));
    n++;
  }
  return items.length ? [items.join('\n')] : [];
}

function rowsOf(table) {
  const rows = [];
  const take = (el) => {
    for (const c of el.children) {
      if (c.text !== undefined || c._skip) continue;
      if (c.tag === 'tr') rows.push(c.children.filter((x) => (x.tag === 'td' || x.tag === 'th') && !x._skip));
      else if (c.tag === 'thead' || c.tag === 'tbody' || c.tag === 'tfoot') take(c);
    }
  };
  take(table);
  return rows.filter((r) => r.length);
}

function table(el, ctx) {
  const rows = rowsOf(el);
  const caption = el.children.find((c) => c.tag === 'caption' && !c._skip);
  const head = caption ? blocks(caption, ctx) : [];
  const wide = Math.max(0, ...rows.map((r) => r.length));
  const cells = rows.flat();
  const layout = wide < 2 || rows.length < 2 || el.attrs.role === 'presentation'
    || cells.some((c) => find(c, (x) => x.tag === 'table' && !x._skip) || HEADING.test(c.children.find((x) => x.tag)?.tag || ''))
    || cells.reduce((a, c) => a + left(c).n, 0) / Math.max(cells.length, 1) > 250;
  if (layout || ctx.plain) {
    if (!layout) return [...head, rows.map((r) => r.map((c) => oneLine(inline(c, ctx))).filter(Boolean).join('\t')).filter(Boolean).join('\n')].filter(Boolean);
    return [...head, ...cells.flatMap((c) => blocks(c, ctx))];
  }
  const line = (r) => {
    const out = [];
    for (const c of r) {
      out.push(squeeze(inline(c, ctx)).replace(/\n/g, ' ').replace(/\|/g, '\\|'));
      for (let k = Math.min(parseInt(c.attrs.colspan, 10) || 1, wide - out.length + 1); k > 1; k--) out.push('');
    }
    while (out.length < wide) out.push('');
    return out;
  };
  const lines = rows.map(line).filter((r) => r.some(Boolean));
  if (lines.length < 2) return [...head, ...lines.flat().filter(Boolean)];
  // Columns that are empty in every row are spacing, not data.
  const keep = lines[0].map((_, i) => lines.some((r) => r[i]));
  const text = lines.map((r) => '| ' + r.filter((_, i) => keep[i]).join(' | ') + ' |');
  text.splice(1, 0, '|' + ' --- |'.repeat(keep.filter(Boolean).length));
  return [...head, text.join('\n')];
}

function pre(el, ctx) {
  const parts = [];
  const take = (n) => {
    for (const c of n.children) {
      if (c.text !== undefined) { parts.push(c.text); continue; }
      if (c._skip || /\b(line numbers?|linenos?|gutter|copy)\b/.test(words(c))) continue;
      if (c.tag === 'br') { parts.push('\n'); continue; }
      take(c);
      if (BLOCK.has(c.tag) && !/\n$/.test(parts[parts.length - 1] || '\n')) parts.push('\n');
    }
  };
  take(el);
  const text = parts.join('').replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, '');
  if (!text) return [];
  if (ctx.plain) return [text];
  const code = find(el, (x) => x.tag === 'code');
  const named = `${el.attrs.class || ''} ${(code && code.attrs.class) || ''} ${(el.parent && el.parent.attrs.class) || ''}`;
  const lang = (/\b(?:language|lang|highlight-source|brush)[-:]\s*([a-z0-9+#]+)/i.exec(named) || [])[1] || '';
  const fence = text.includes('```') ? '````' : '```';
  return [fence + lang.toLowerCase() + '\n' + text + '\n' + fence];
}

function block(el, ctx) {
  if (el._skip) return [];
  if (HEADING.test(el.tag)) {
    const s = squeeze(inline(el, { ...ctx, heading: true })).replace(/\n/g, ' ');
    return s ? [ctx.plain ? s : '#'.repeat(+el.tag[1]) + ' ' + s] : [];
  }
  switch (el.tag) {
    case 'ul': case 'menu': case 'dir': return list(el, ctx, false);
    case 'ol': return list(el, ctx, true);
    case 'table': return table(el, ctx);
    case 'pre': return pre(el, ctx);
    case 'hr': return [];
    case 'dt': { const b = blocks(el, ctx); return ctx.plain || b.length !== 1 || /^[#*\-|`[]/.test(b[0]) ? b : [wrap(b[0], '**')]; }
    case 'blockquote': { const b = blocks(el, ctx); return ctx.plain || !b.length ? b : [b.join('\n\n').split('\n').map((l) => ('> ' + l).trimEnd()).join('\n')]; }
    case 'a': {
      const b = blocks(el, ctx);
      const url = ctx.plain ? '' : address(el.attrs.href, ctx);
      if (!url || !b.length) return b;
      // A card that is one big link: link its first line, keep the rest as text.
      const k = b.findIndex((x) => !x.includes('](') && !x.includes('\n'));
      if (k < 0) return b;
      const h = /^(#{1,6} |- )?([\s\S]*)$/.exec(b[k]);
      return b.map((x, i) => (i === k ? `${h[1] || ''}[${h[2]}](${url})` : x));
    }
    default: return blocks(el, ctx);
  }
}

function blocks(el, ctx) {
  const out = [];
  let run = { tag: 'span', attrs: {}, children: [] };
  const flush = () => {
    if (!run.children.length) return;
    const s = squeeze(inline(run, ctx));
    if (s) out.push(s);
    run = { tag: 'span', attrs: {}, children: [] };
  };
  for (const c of el.children) {
    if (c.text === undefined && c._skip) continue;
    if (c.text !== undefined || !(BLOCK.has(c.tag) || hasBlock(c))) { run.children.push(c); continue; }
    flush();
    out.push(...block(c, ctx));
  }
  flush();
  return out;
}

function join(parts) {
  const out = [];
  for (const p of parts) if (p !== out[out.length - 1]) out.push(p); // carousels repeat their slides
  return out;
}

// ---- Facts and data the page carries -------------------------------------------------------------------------------

function metaOf(root) {
  const m = Object.create(null);
  for (const el of findAll(root, (x) => x.tag === 'meta')) {
    const key = (el.attrs.property || el.attrs.name || el.attrs.itemprop || '').toLowerCase();
    if (key && el.attrs.content && !(key in m)) m[key] = oneLine(el.attrs.content);
  }
  return m;
}

function jsonLd(root) {
  const out = [];
  const add = (x, depth = 0) => {
    if (!x || typeof x !== 'object' || depth > 6) return;
    if (Array.isArray(x)) { x.forEach((y) => add(y, depth + 1)); return; }
    if (x['@type']) out.push(x);
    if (x['@graph']) add(x['@graph'], depth + 1);
    if (x.mainEntity) add(x.mainEntity, depth + 1);
  };
  for (const el of findAll(root, (x) => x.tag === 'script' && /ld\+json/i.test(x.attrs.type || ''))) {
    const raw = rawText(el).trim().replace(/^<!--|-->$/g, '');
    try { add(JSON.parse(raw)); } catch { try { add(JSON.parse(raw.replace(/[\u0000-\u001f]+/g, ' '))); } catch { /* not JSON */ } }
  }
  return out;
}

const fromMarkup = (s, ctx) => {
  const t = decodeEntities(String(s));
  if (!/<[a-z][\s\S]*>/i.test(t)) return t.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  const root = parseHtml(t);
  measure(root);
  return join(blocks(root, ctx)).join('\n\n');
};

/** The article, product or posting text a page repeats in its JSON-LD. */
function ldText(items, ctx) {
  let best = '';
  for (const x of items) {
    const body = [x.articleBody, x.text, x.description].filter((s) => typeof s === 'string').sort((a, b) => b.length - a.length)[0];
    if (!body) continue;
    const name = typeof (x.headline || x.name) === 'string' ? oneLine(decodeEntities(x.headline || x.name)) : '';
    const steps = Array.isArray(x.recipeIngredient) ? '\n\n' + x.recipeIngredient.filter((s) => typeof s === 'string').map((s) => '- ' + oneLine(s)).join('\n') : '';
    const text = (name ? (ctx.plain ? name : '# ' + name) + '\n\n' : '') + fromMarkup(body, ctx) + steps;
    if (text.length > best.length) best = text;
  }
  return best;
}

/** Sentences inside the state an app page ships for its scripts (Next.js, Nuxt and the like), in the order they appear. */
function stateText(root, ctx) {
  const out = [];
  const seen = new Set();
  let size = 0;
  const take = (v, depth) => {
    if (size > 60000 || depth > 40) return;
    if (typeof v === 'string') {
      const s = v.trim();
      if (s.length < 40 || seen.has(s) || !/\p{L}{2,}\s+\p{L}{2,}\s+\p{L}{2,}/u.test(s) || /^(https?:|\/|data:|[{[#.])|[{};]\s*\n|function\s*\(|=>|\bvar\(/.test(s)) return;
      seen.add(s);
      const text = fromMarkup(s, ctx);
      if (text) { out.push(text); size += text.length; }
    } else if (Array.isArray(v)) v.forEach((x) => take(x, depth + 1));
    else if (v && typeof v === 'object') for (const k of Object.keys(v)) if (!/translation|locale|i18n|messages|seo|cookie|config/i.test(k)) take(v[k], depth + 1);
  };
  for (const el of findAll(root, (x) => x.tag === 'script' && (x.attrs.id === '__NEXT_DATA__' || /^application\/json$/i.test(x.attrs.type || '')))) {
    try { take(JSON.parse(rawText(el)), 0); } catch { /* not JSON */ }
  }
  return out.join('\n\n');
}

const APP_ROOT = /^(root|app|__next|__nuxt|___gatsby|main-app|app-root|react-root|application|svelte)$/i;
const NEEDS_JS = /(enable|requires?|activate|turn on|without|aktivier\w*|activer|habilit\w*)\s+(your\s+|du\s+|le\s+)?java\s?script|java\s?script\s+(is\s+)?(required|disabled|not enabled|must be)|^\W*loading\W*$|couldn.t load|browser (is )?(not supported|out of date)/im;

function linksOf(root, base) {
  const links = [];
  const seen = new Set();
  walk(root, (el) => {
    if (links.length >= 500) return false;
    if (el.tag !== 'a' || !el.attrs.href) return true;
    const raw = el.attrs.href.trim();
    if (!raw || raw.startsWith('#') || /^(javascript|mailto|tel|data):/i.test(raw)) return true;
    let url;
    try { url = new URL(raw, base).toString(); } catch { return true; }
    if (!/^https?:\/\//i.test(url) || seen.has(url)) return true;
    seen.add(url);
    links.push({ url, text: oneLine(visible(el)) || altText(el) });
    return true;
  });
  return links;
}

/**
 * Read a page. Returns { title, description, markdown, text, links, meta, size, needsScript, from }.
 *   size         characters of readable text found, spaces not counted
 *   needsScript  true when the markup looks like a shell that a browser has to fill in
 *   from         where the text came from: 'main', 'page' or 'data'
 * `raw` keeps menus, footers and hidden parts. `images` keeps pictures as Markdown images.
 * `debug` (an object) receives the marked tree as `debug.body`, to see which rule dropped a part.
 */
export function readPage(html, baseUrl = 'https://example.invalid/', { raw = false, images = false, debug = null } = {}) {
  const root = parseHtml(html);
  const facts = metaOf(root);
  const ld = jsonLd(root);
  const titleEl = find(root, (x) => x.tag === 'title' && !(x.parent && x.parent.tag === 'svg'));
  const title = oneLine(titleEl ? rawText(titleEl) : '') || facts['og:title'] || facts['twitter:title'] || '';
  const description = facts.description || facts['og:description'] || facts['twitter:description'] || '';
  let base = baseUrl;
  const baseEl = find(root, (x) => x.tag === 'base' && x.attrs.href);
  if (baseEl) { try { base = new URL(baseEl.attrs.href, baseUrl).toString(); } catch { /* keep the page's own address */ } }

  const body = find(root, (x) => x.tag === 'body') || root;
  if (debug) debug.body = body;
  placeStreamed(body);
  measure(body);
  const links = linksOf(body, base);
  const all = { n: body._n, link: body._link };
  if (!raw) prune(body, all.n - all.link, all.n, false);

  if (!raw && all.n > 600 && left(body).n < 200) {
    // Nearly everything is hidden: the page shows itself by script. What it hides is its content.
    walk(body, (el) => { if (el._skip === 'hidden') { el._skip = false; prune(el, all.n - all.link, all.n, false); } });
  }

  // Almost nothing is left although the page has text: what looked like furniture is the page (an index, a list of
  // classes, a table of odds). Take back the side parts first, then the menus.
  if (!raw && left(body).n < 250) {
    const back = (keep) => walk(body, (el) => { if (el._skip === 'furniture' && !keep(el)) { el._skip = false; prune(el, all.n - all.link, all.n, false); } });
    const outer = (el) => el.tag === 'nav' || el.tag === 'footer' || el.tag === 'header' || /^(navigation|contentinfo|banner|search|menu|menubar|dialog)$/i.test(el.attrs.role || '');
    const before = left(body).n;
    if (all.n > before * 2 + 100) back(outer);
    if (left(body).n < 60 && all.n > 200) back(() => false);
  }

  let pick = body;
  let from = 'page';
  let lead = null;
  if (!raw) {
    const rest = left(body);
    const candidates = [
      find(body, (x) => !x._skip && (x.tag === 'main' || x.attrs.role === 'main')),
      ...findAll(body, (x) => !x._skip && (x.tag === 'article' || x.attrs.itemprop === 'articleBody')).sort((a, b) => left(b).n - left(a).n).slice(0, 1),
    ].filter(Boolean);
    for (const c of candidates) {
      const k = left(c);
      if (k.n >= 150 && k.n - k.link >= (rest.n - rest.link) * 0.6) { pick = c; from = 'main'; }
    }
    if (pick !== body && !find(pick, (x) => x.tag === 'h1' && !x._skip)) lead = find(body, (x) => x.tag === 'h1' && !x._skip && len(visible(x)) > 2);
    // Take the short block the title stands in: the intro line, the date and the author are often there.
    for (let up = lead && lead.parent; up && up !== body; up = up.parent) {
      const k = left(up);
      if (k.n > 600 || k.link > k.n * 0.5) break;
      let holds = false;
      for (let e = pick; e; e = e.parent) if (e === up) holds = true;
      if (holds) break;
      lead = up;
    }
  }

  const render = (plain) => {
    const ctx = { base, plain, images };
    return join([...(lead ? block(lead, ctx) : []), ...blocks(pick, ctx)]).join(plain ? '\n' : '\n\n');
  };
  let markdown = render(false);
  let text = render(true);
  let size = len(text);

  const seen = left(pick);
  const prose = seen.n - seen.link + (lead ? left(lead).n : 0); // words that are not links: a page of only menus has none
  let emptyRoot = false;
  let scripts = 0;
  walk(root, (el) => {
    if (el.tag === 'script') scripts++;
    else if (APP_ROOT.test(el.attrs.id || '') && el._n !== undefined && el._n < 40) emptyRoot = true;
  });
  const needsScript = scripts > 0 && (size < 200 || (size < 1500 && (emptyRoot || NEEDS_JS.test(text))));

  if (!raw && (size < 500 || needsScript)) {
    const ctx = { base, plain: false, images };
    const data = [ldText(ld, ctx), stateText(root, ctx)].sort((a, b) => b.length - a.length)[0];
    if (len(data) > Math.max(300, size * 2)) {
      markdown = [markdown, data].filter(Boolean).join('\n\n');
      text = [text, data.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^#{1,6} /gm, '')].filter(Boolean).join('\n');
      size = len(text);
      from = 'data';
    }
  }

  if (!raw && from !== 'data') {
    // Some news pages send the headline as markup and the article only as data, for their scripts to place.
    const ctx = { base, plain: false, images };
    const article = ld.map((x) => (typeof x.articleBody === 'string' ? x.articleBody : '')).sort((a, b) => b.length - a.length)[0] || '';
    if (len(article) > Math.max(400, size * 0.5) && size < 6000) {
      const body = fromMarkup(article, ctx);
      const has = new Set(text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || []);
      const its = [...new Set(body.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || [])];
      if (its.length > 40 && its.filter((w) => has.has(w)).length < its.length * 0.5) {
        const at = /^# .+$/m.exec(markdown); // under the headline when there is one, before the rest
        const cut = at ? at.index + at[0].length : 0;
        markdown = [markdown.slice(0, cut), body, markdown.slice(cut)].map((x) => x.trim()).filter(Boolean).join('\n\n');
        const head = at ? at[0].slice(2).trim() : '';
        const spot = head ? text.indexOf(head) : -1;
        const end = spot < 0 ? 0 : spot + head.length;
        text = [text.slice(0, end), body.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^#{1,6} /gm, ''), text.slice(end)].map((x) => x.trim()).filter(Boolean).join('\n');
        size = len(text);
        from = 'data';
      }
    }
  }

  const ldFact = (key) => { for (const x of ld) { const v = x[key]; if (typeof v === 'string') return v; const o = Array.isArray(v) ? v[0] : v; if (o && typeof o.name === 'string') return o.name; } return ''; };
  const htmlEl = find(root, (x) => x.tag === 'html');
  const meta = {
    language: (htmlEl && htmlEl.attrs.lang) || facts['og:locale'] || undefined,
    siteName: facts['og:site_name'] || undefined,
    author: facts.author || facts['article:author'] || ldFact('author') || undefined,
    published: facts['article:published_time'] || ldFact('datePublished') || undefined,
    modified: facts['article:modified_time'] || ldFact('dateModified') || undefined,
  };
  const refresh = findAll(root, (x) => x.tag === 'meta' && /^refresh$/i.test(x.attrs['http-equiv'] || ''))[0];
  const target = refresh && /^\s*[0-5]?\s*[;,]\s*url\s*=\s*['"]?([^'"]+)/i.exec(refresh.attrs.content || '');
  return { title, description, markdown, text, links, meta, size, prose: from === 'data' ? size : prose, needsScript, from, refresh: target ? target[1].trim() : undefined };
}
