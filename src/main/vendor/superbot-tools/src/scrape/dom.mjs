// A small HTML parser: markup in, a tree of plain objects out. No dependencies.
//
// It is not a full HTML5 tree builder. It covers what real pages need for reading: void and raw-text elements,
// unclosed <p>, <li>, <td> and friends, stray end tags, comments, CDATA and unquoted attributes. It runs in one pass
// over the source, so a page of several megabytes stays fast, and it never throws on broken markup.
//
// Element: { tag, attrs, children, parent }    Text: { text, parent }

const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ', zwnj: '', zwj: '', shy: '',
  ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', sbquo: '‚', bdquo: '„', laquo: '«',
  raquo: '»', lsaquo: '‹', rsaquo: '›', copy: '©', reg: '®', trade: '™', deg: '°', plusmn: '±', times: '×', divide: '÷',
  frac12: '½', frac14: '¼', frac34: '¾', sup1: '¹', sup2: '²', sup3: '³', micro: 'µ', middot: '·', bull: '•', para: '¶',
  sect: '§', dagger: '†', Dagger: '‡', permil: '‰', prime: '′', Prime: '″', euro: '€', pound: '£', yen: '¥', cent: '¢',
  curren: '¤', iexcl: '¡', iquest: '¿', ordf: 'ª', ordm: 'º', not: '¬', larr: '←', uarr: '↑', rarr: '→', darr: '↓', harr: '↔',
  minus: '−', ne: '≠', le: '≤', ge: '≥', asymp: '≈', infin: '∞', sum: '∑', radic: '√', check: '✓',
  Agrave: 'À', Aacute: 'Á', Acirc: 'Â', Atilde: 'Ã', Auml: 'Ä', Aring: 'Å', AElig: 'Æ', Ccedil: 'Ç', Egrave: 'È', Eacute: 'É',
  Ecirc: 'Ê', Euml: 'Ë', Igrave: 'Ì', Iacute: 'Í', Icirc: 'Î', Iuml: 'Ï', ETH: 'Ð', Ntilde: 'Ñ', Ograve: 'Ò', Oacute: 'Ó',
  Ocirc: 'Ô', Otilde: 'Õ', Ouml: 'Ö', Oslash: 'Ø', Ugrave: 'Ù', Uacute: 'Ú', Ucirc: 'Û', Uuml: 'Ü', Yacute: 'Ý', THORN: 'Þ',
  szlig: 'ß', agrave: 'à', aacute: 'á', acirc: 'â', atilde: 'ã', auml: 'ä', aring: 'å', aelig: 'æ', ccedil: 'ç', egrave: 'è',
  eacute: 'é', ecirc: 'ê', euml: 'ë', igrave: 'ì', iacute: 'í', icirc: 'î', iuml: 'ï', eth: 'ð', ntilde: 'ñ', ograve: 'ò',
  oacute: 'ó', ocirc: 'ô', otilde: 'õ', ouml: 'ö', oslash: 'ø', ugrave: 'ù', uacute: 'ú', ucirc: 'û', uuml: 'ü', yacute: 'ý',
  thorn: 'þ', yuml: 'ÿ', OElig: 'Œ', oelig: 'œ', Scaron: 'Š', scaron: 'š', Yuml: 'Ÿ', fnof: 'ƒ', alpha: 'α', beta: 'β',
  gamma: 'γ', delta: 'δ', epsilon: 'ε', lambda: 'λ', mu: 'μ', pi: 'π', sigma: 'σ', omega: 'ω', Delta: 'Δ', Omega: 'Ω',
};
// Numeric references 128-159 are read as Windows-1252, as browsers do.
const C1 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ';

export function decodeEntities(value) {
  const s = String(value ?? '');
  if (!s.includes('&')) return s;
  return s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z][a-z0-9]*));?/gi, (match, hex, dec, name) => {
    if (name) {
      if (Object.hasOwn(NAMED, name) && (match.endsWith(';') || name.length > 3 || /^(amp|lt|gt)$/.test(name))) return NAMED[name];
      const lower = name.toLowerCase();
      return match.endsWith(';') && Object.hasOwn(NAMED, lower) ? NAMED[lower] : match;
    }
    const n = hex ? parseInt(hex, 16) : parseInt(dec, 10);
    if (n >= 128 && n <= 159) return C1[n - 128];
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : match;
  });
}

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes']);
const CLOSES_P = new Set(['address', 'article', 'aside', 'blockquote', 'center', 'details', 'dialog', 'dir', 'div', 'dl', 'fieldset',
  'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'main', 'menu', 'nav', 'ol', 'p',
  'pre', 'section', 'summary', 'table', 'ul']);
// A start tag that ends an open sibling, and the elements the search for that sibling may not cross.
const SIBLING = {
  li: [['li'], ['ul', 'ol', 'menu', 'dir']],
  dt: [['dt', 'dd'], ['dl']],
  dd: [['dt', 'dd'], ['dl']],
  tr: [['tr', 'td', 'th'], ['table']],
  td: [['td', 'th'], ['tr', 'table']],
  th: [['td', 'th'], ['tr', 'table']],
  thead: [['thead', 'tbody', 'tfoot', 'tr', 'td', 'th'], ['table']],
  tbody: [['thead', 'tbody', 'tfoot', 'tr', 'td', 'th'], ['table']],
  tfoot: [['thead', 'tbody', 'tfoot', 'tr', 'td', 'th'], ['table']],
  option: [['option'], ['select', 'datalist']],
  optgroup: [['option', 'optgroup'], ['select']],
};
const MAX_DEPTH = 400; // deeper than this, elements are added flat, so walking the tree can use recursion safely

const ATTR = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
function parseAttrs(source) {
  const attrs = Object.create(null);
  if (!source) return attrs;
  ATTR.lastIndex = 0;
  let m;
  while ((m = ATTR.exec(source))) {
    const name = m[1].toLowerCase();
    if (!(name in attrs)) attrs[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

/** Index of the `>` that ends the tag starting at `from`, skipping any inside quoted attribute values; -1 if none. */
function tagEnd(html, from) {
  let quote = 0;
  let afterEquals = false;
  for (let i = from; i < html.length; i++) {
    const c = html.charCodeAt(i);
    if (quote) { if (c === quote) quote = 0; continue; }
    if (c === 62) return i;
    if ((c === 34 || c === 39) && afterEquals) { quote = c; afterEquals = false; continue; }
    if (c === 61) afterEquals = true;
    else if (c !== 32 && c !== 10 && c !== 9 && c !== 13) afterEquals = false;
  }
  return -1;
}

/** Parse markup into a root element (tag '#root'). */
export function parseHtml(source) {
  const html = String(source ?? '');
  const root = { tag: '#root', attrs: Object.create(null), children: [], parent: null };
  let stack = [root];
  const top = () => stack[stack.length - 1];
  const addText = (raw, decode = true) => {
    if (!raw) return;
    const text = decode ? decodeEntities(raw) : raw;
    const kids = top().children;
    const last = kids[kids.length - 1];
    if (last && last.text !== undefined) last.text += text;
    else kids.push({ text, parent: top() });
  };
  const closeTo = (index) => { stack = stack.slice(0, index); };

  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) { addText(html.slice(i)); break; }
    if (lt > i) addText(html.slice(i, lt));
    const next = html[lt + 1];

    if (next === '!' || next === '?') {
      if (html.startsWith('<!--', lt)) {
        const end = html.indexOf('-->', lt + 4);
        i = end < 0 ? html.length : end + 3;
      } else if (html.startsWith('<![CDATA[', lt)) {
        const end = html.indexOf(']]>', lt + 9);
        addText(html.slice(lt + 9, end < 0 ? html.length : end), false);
        i = end < 0 ? html.length : end + 3;
      } else {
        const end = html.indexOf('>', lt);
        i = end < 0 ? html.length : end + 1;
      }
      continue;
    }

    if (next === '/') {
      const end = html.indexOf('>', lt);
      if (end < 0) break;
      const m = /^[a-z][^\s/>]*/i.exec(html.slice(lt + 2, Math.min(end, lt + 66)));
      i = end + 1;
      if (!m) continue;
      const tag = m[0].toLowerCase();
      if (tag === 'body' || tag === 'html') continue; // content after </body> still belongs to the page
      if (tag === 'br') { top().children.push({ tag: 'br', attrs: Object.create(null), children: [], parent: top() }); continue; }
      for (let k = stack.length - 1; k > 0; k--) {
        const open = stack[k].tag;
        if (open === tag) { closeTo(k); break; }
        // A stray </div> inside a cell must not end the table around it.
        if ((open === 'td' || open === 'th' || open === 'table') && tag !== 'table' && tag !== 'tr' && tag !== 'tbody' && tag !== 'thead' && tag !== 'tfoot') break;
      }
      continue;
    }

    const m = /^[a-z][^\s/>]*/i.exec(html.slice(lt + 1, lt + 65));
    if (!m) { addText('<'); i = lt + 1; continue; }
    const end = tagEnd(html, lt + 1 + m[0].length);
    if (end < 0) break;
    const tag = m[0].toLowerCase();
    const selfClosed = html[end - 1] === '/';
    const attrs = parseAttrs(html.slice(lt + 1 + m[0].length, selfClosed ? end - 1 : end));
    i = end + 1;

    if (tag === 'html' || tag === 'body') {
      // Only one of each: a second <body> adds its attributes to nothing and its content to the page.
      if (stack.some((e) => e.tag === tag)) continue;
      if (tag === 'body') { const h = stack.findIndex((e) => e.tag === 'head'); if (h > 0) closeTo(h); }
    }
    if (tag === 'head' && stack.some((e) => e.tag === 'body')) continue;
    if (CLOSES_P.has(tag)) {
      for (let k = stack.length - 1; k > 0; k--) {
        const open = stack[k].tag;
        if (open === 'p') { closeTo(k); break; }
        if (CLOSES_P.has(open) || open === 'td' || open === 'th' || open === 'li' || open === 'button' || open === 'object') break;
      }
    }
    const rule = SIBLING[tag];
    if (rule) {
      let cut = -1;
      for (let k = stack.length - 1; k > 0; k--) {
        if (rule[1].includes(stack[k].tag)) break;
        if (rule[0].includes(stack[k].tag)) cut = k;
      }
      if (cut > 0) closeTo(cut);
    }

    const el = { tag, attrs, children: [], parent: top() };
    top().children.push(el);
    if (VOID.has(tag)) continue;
    if (RAW_TEXT.has(tag)) {
      if (selfClosed && tag !== 'script' && tag !== 'style') continue;
      const close = new RegExp('</' + tag + '(?=[\\s/>])', 'gi');
      close.lastIndex = i;
      const found = close.exec(html);
      const stop = found ? found.index : html.length;
      const raw = html.slice(i, stop);
      if (raw) el.children.push({ text: tag === 'title' || tag === 'textarea' ? decodeEntities(raw) : raw, parent: el });
      const gt = found ? html.indexOf('>', stop) : -1;
      i = gt < 0 ? html.length : gt + 1;
      continue;
    }
    if (selfClosed && (tag === 'path' || tag === 'use' || stack.some((e) => e.tag === 'svg' || e.tag === 'math'))) continue;
    if (stack.length < MAX_DEPTH) stack.push(el);
  }
  return root;
}

/** Every element under `node`, in document order. Return false from `visit` to skip an element's contents. */
export function walk(node, visit) {
  for (const child of node.children) {
    if (child.text !== undefined) continue;
    if (visit(child) !== false) walk(child, visit);
  }
}

export function find(node, test) {
  for (const child of node.children) {
    if (child.text !== undefined) continue;
    if (test(child)) return child;
    const deeper = find(child, test);
    if (deeper) return deeper;
  }
  return null;
}

export function findAll(node, test) {
  const out = [];
  walk(node, (el) => { if (test(el)) out.push(el); });
  return out;
}

/** The text inside an element as it is in the source, scripts included. */
export function rawText(node) {
  if (node.text !== undefined) return node.text;
  let out = '';
  for (const child of node.children) out += rawText(child);
  return out;
}
