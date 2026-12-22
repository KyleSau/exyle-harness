'use strict';
/**
 * Text out of documents, read where the file is (the browser, or the desktop app), never on a server:
 *   PDF                                       with pdf.js (the caller hands its module in: /vendor/pdfjs-6.5.438)
 *   Word .docx, Excel .xlsx, PowerPoint .pptx  Office files are zip folders of XML: unzipped and read here
 *   OpenDocument .odt, .ods, .odp             the same, content.xml
 * Old binary Office files (.doc, .xls, .ppt) are not read: the caller is told to save them in the newer form.
 * No OCR: a PDF that is only pictures of pages has no text to give, and says so.
 *
 * The same file is desktop/src/main/doc-text.js (the desktop test checks they are the same). It runs in a page
 * (window.exyleDocText) and in Node (module.exports); both have DecompressionStream for the zip parts.
 */
(function (root) {
  const KINDS = {
    pdf: 'pdf', docx: 'docx', docm: 'docx', xlsx: 'xlsx', xlsm: 'xlsx', pptx: 'pptx', pptm: 'pptx',
    odt: 'odf', ods: 'odf', odp: 'odf', doc: 'old', xls: 'old', ppt: 'old',
  };
  const OLD = { doc: 'Word', xls: 'Excel', ppt: 'PowerPoint' };

  /** What kind of document a file is, by its name: 'pdf', 'docx', 'xlsx', 'pptx', 'odf', 'old', or '' for none of these. */
  function kindOf(name) {
    const ext = String(name || '').toLowerCase().split('.').pop();
    return KINDS[ext] || '';
  }

  /** A problem to show the person as it is: `message` is written for them. */
  class DocError extends Error {}

  // ---------------------------------------------------------------- zip

  /** The entries of a zip archive that `want(name)` picks, as name -> bytes. Stored and deflated entries only. */
  async function unzip(bytes, want) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    // the end-of-directory record is in the last 64 KB + 22 bytes
    let end = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65_557); i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        end = i;
        break;
      }
    }
    if (end < 0) throw new DocError('');
    const count = view.getUint16(end + 10, true);
    let at = view.getUint32(end + 16, true);
    const out = new Map();
    const names = new TextDecoder('utf-8');
    for (let n = 0; n < count; n++) {
      if (at + 46 > u8.length || view.getUint32(at, true) !== 0x02014b50) throw new DocError('');
      const method = view.getUint16(at + 10, true);
      const size = view.getUint32(at + 20, true);
      const nameLen = view.getUint16(at + 28, true);
      const extraLen = view.getUint16(at + 30, true);
      const commentLen = view.getUint16(at + 32, true);
      const local = view.getUint32(at + 42, true);
      const name = names.decode(u8.subarray(at + 46, at + 46 + nameLen));
      at += 46 + nameLen + extraLen + commentLen;
      if (!want(name)) continue;
      if (local + 30 > u8.length || view.getUint32(local, true) !== 0x04034b50) throw new DocError('');
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      const data = u8.subarray(start, start + size);
      if (method === 0) out.set(name, data);
      else if (method === 8) out.set(name, await inflate(data));
      else throw new DocError('');
    }
    return out;
  }

  async function inflate(data) {
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  // ---------------------------------------------------------------- XML, read as text

  const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  const unescape = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try {
        return String.fromCodePoint(code);
      } catch {
        return '';
      }
    }
    return ENTITIES[e] ?? all;
  });
  const utf8 = (bytes) => new TextDecoder('utf-8').decode(bytes);
  /** Lines without trailing spaces, and no more than one empty line in a row. */
  const tidy = (s) => s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

  /**
   * The text of an XML part. `marks` maps a tag (with its prefix) to what it stands for: a closing tag in `ends`
   * adds that string after the element, a tag in `marks` (empty or opening) adds that string where it is. Text is
   * kept only inside the elements named in `texts` (all text when that list is empty).
   */
  function xmlText(xml, { texts = [], ends = {}, marks = {} } = {}) {
    let out = '';
    let inside = 0;
    const re = /<(\/?)([\w:.-]+)([^>]*?)(\/?)>|([^<]+)/g;
    let m;
    const keep = new Set(texts);
    while ((m = re.exec(xml))) {
      if (m[5] !== undefined) {
        if (!keep.size || inside > 0) out += unescape(m[5]);
        continue;
      }
      const [, close, tag, , self] = m;
      if (close) {
        if (keep.has(tag)) inside = Math.max(0, inside - 1);
        if (ends[tag] !== undefined) out += ends[tag];
      } else {
        if (marks[tag] !== undefined) out += marks[tag];
        if (keep.has(tag) && !self) inside += 1;
        if (self && ends[tag] !== undefined) out += ends[tag];
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- each kind

  async function docxText(bytes) {
    const parts = await unzip(bytes, (n) => n === 'word/document.xml');
    const xml = parts.get('word/document.xml');
    if (!xml) throw new DocError('');
    return tidy(xmlText(utf8(xml), {
      texts: ['w:t'],
      ends: { 'w:p': '\n', 'w:tc': '\t', 'w:tr': '\n' },
      marks: { 'w:tab': '\t', 'w:br': '\n', 'w:cr': '\n' },
    }).replace(/\n\t/g, '\t').replace(/\t\n/g, '\n')); // a table row: its cells on one line
  }

  async function pptxText(bytes) {
    const parts = await unzip(bytes, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
    const slides = [...parts.keys()].sort((a, b) => Number(a.match(/(\d+)\.xml$/)[1]) - Number(b.match(/(\d+)\.xml$/)[1]));
    if (!slides.length) throw new DocError('');
    return tidy(slides.map((name, i) => `Slide ${i + 1}\n` + xmlText(utf8(parts.get(name)), { texts: ['a:t'], ends: { 'a:p': '\n' }, marks: { 'a:br': '\n' } }).trim()).join('\n\n'));
  }

  /** Column letters of a cell reference ("BC12" -> 54) as a number from 1. */
  const column = (ref) => [...String(ref).replace(/\d+$/, '')].reduce((n, ch) => n * 26 + (ch.toUpperCase().charCodeAt(0) - 64), 0);

  async function xlsxText(bytes) {
    const parts = await unzip(bytes, (n) => n === 'xl/sharedStrings.xml' || n === 'xl/workbook.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
    const shared = [];
    const strings = parts.get('xl/sharedStrings.xml');
    if (strings) for (const si of utf8(strings).match(/<si>[\s\S]*?<\/si>/g) || []) shared.push(xmlText(si, { texts: ['t'] }));
    const titles = [...utf8(parts.get('xl/workbook.xml') || new Uint8Array()).matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)].map((x) => unescape(x[1]));
    const sheets = [...parts.keys()].filter((n) => n.startsWith('xl/worksheets/')).sort((a, b) => Number(a.match(/(\d+)\.xml$/)[1]) - Number(b.match(/(\d+)\.xml$/)[1]));
    if (!sheets.length) throw new DocError('');
    const out = [];
    sheets.forEach((name, i) => {
      const rows = [];
      for (const row of utf8(parts.get(name)).match(/<row\b[\s\S]*?<\/row>/g) || []) {
        const cells = [];
        for (const c of row.match(/<c\b[^>]*?(?:\/>|>[\s\S]*?<\/c>)/g) || []) {
          const head = c.match(/^<c\b([^>]*)/)[1];
          const ref = (head.match(/\br="([A-Z]+\d+)"/) || [])[1];
          const type = (head.match(/\bt="(\w+)"/) || [])[1] || '';
          const v = (c.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
          let value = '';
          if (type === 's') value = shared[Number(v)] ?? '';
          else if (type === 'inlineStr') value = xmlText(c, { texts: ['t'] });
          else if (v !== undefined) value = unescape(v);
          const at = ref ? column(ref) - 1 : cells.length;
          while (cells.length < at) cells.push('');
          cells[at] = value.replace(/[\t\n\r]+/g, ' ');
        }
        if (cells.some((x) => x !== '')) rows.push(cells.join('\t'));
      }
      out.push(`Sheet: ${titles[i] || `Sheet ${i + 1}`}\n${rows.join('\n')}`);
    });
    return tidy(out.join('\n\n'));
  }

  async function odfText(bytes) {
    const parts = await unzip(bytes, (n) => n === 'content.xml');
    const xml = parts.get('content.xml');
    if (!xml) throw new DocError('');
    const body = (utf8(xml).match(/<office:body>([\s\S]*)<\/office:body>/) || [])[1] || '';
    return tidy(xmlText(body, {
      ends: { 'text:p': '\n', 'text:h': '\n', 'table:table-cell': '\t', 'table:table-row': '\n', 'draw:page': '\n\n' },
      marks: { 'text:s': ' ', 'text:tab': '\t', 'text:line-break': '\n' },
    }));
  }

  /**
   * A PDF's text, page by page. `pdfjs` is pdf.js's module. A PDF that is locked, broken, or has no text at all
   * (pictures of pages) throws a DocError that says which.
   */
  async function pdfText(bytes, pdfjs, name = 'This PDF') {
    if (!pdfjs || typeof pdfjs.getDocument !== 'function') throw new DocError(`${name} could not be read: the PDF reader did not load. Try again.`);
    let doc;
    let task;
    try {
      task = pdfjs.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, disableFontFace: true, useSystemFonts: false, stopAtErrors: false, verbosity: 0 });
      doc = await task.promise;
    } catch (e) {
      if (task) task.destroy();
      if (e && e.name === 'PasswordException') throw new DocError(`${name} is locked with a password. Save a copy without the password and attach that.`);
      throw new DocError(`${name} could not be read. It may be damaged, or not a PDF.`);
    }
    const pages = [];
    try {
      for (let p = 1; p <= doc.numPages; p++) {
        const page = await doc.getPage(p);
        const tc = await page.getTextContent();
        let s = '';
        for (const it of tc.items) {
          if (typeof it.str !== 'string') continue;
          s += it.str + (it.hasEOL ? '\n' : '');
        }
        pages.push(tidy(s));
        page.cleanup();
      }
    } finally {
      task.destroy();
    }
    const text = pages.map((t, i) => (pages.length > 1 ? `Page ${i + 1}\n${t}` : t)).join('\n\n');
    if (!pages.some((t) => /\p{L}|\p{N}/u.test(t))) {
      throw new DocError(`${name} has no text to read: its pages look like pictures (a scan). exyle cannot read text in pictures of pages yet.`);
    }
    return { text: tidy(text), pages: pages.length };
  }

  /**
   * The text of document `name` (bytes: Uint8Array or ArrayBuffer), as { text, pages? }. `pdfjs` is needed for a
   * PDF. Throws a DocError with a message for the person when the file cannot be read.
   */
  async function extract(name, bytes, { pdfjs = null } = {}) {
    const kind = kindOf(name);
    const ext = String(name).toLowerCase().split('.').pop();
    if (kind === 'old') throw new DocError(`${name} is an older ${OLD[ext]} file (.${ext}). exyle reads the newer kind: open it in ${OLD[ext]} and save it as .${ext}x, then attach that.`);
    if (kind === 'pdf') return pdfText(bytes, pdfjs, name);
    let text;
    try {
      if (kind === 'docx') text = await docxText(bytes);
      else if (kind === 'xlsx') text = await xlsxText(bytes);
      else if (kind === 'pptx') text = await pptxText(bytes);
      else if (kind === 'odf') text = await odfText(bytes);
      else throw new DocError(`${name} is not a document exyle reads.`);
    } catch (e) {
      if (e instanceof DocError && e.message) throw e;
      throw new DocError(`${name} could not be read. It may be damaged, or saved in another format than its name says.`);
    }
    if (!/\p{L}|\p{N}/u.test(text)) throw new DocError(`${name} has no text in it.`);
    return { text };
  }

  const api = { kindOf, extract, unzip, DocError };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.exyleDocText = api;
})(typeof window !== 'undefined' ? window : globalThis);
