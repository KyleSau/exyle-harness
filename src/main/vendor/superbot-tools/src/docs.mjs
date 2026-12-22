// Document generation, editing and conversion without external dependencies:
// a stored-ZIP writer for docx/xlsx/pptx, a minimal PDF writer, PDF text
// extraction, text extraction from Office XML and read_attachment.
import { deflateSync, inflateSync, inflateRawSync } from 'node:zlib';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { stateDir } from './state.mjs';

// --- CRC32 + stored ZIP ------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function zipStore(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
  const dosDate = (((now.getFullYear() - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0xf) << 5) | (now.getDate() & 0x1f);
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

function xmlEscape(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// --- tiny PDF writer ---------------------------------------------------------
function pdfEscape(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function wrapLine(text, width) {
  const words = String(text).split(/\s+/);
  const lines = [];
  let line = '';
  for (const w of words) {
    if ((line + ' ' + w).trim().length > width) {
      if (line) lines.push(line);
      line = w;
    } else {
      line = (line + ' ' + w).trim();
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

export function textToPdf(title, blocks) {
  const pageW = 612;
  const pageH = 792;
  const margin = 64;
  const pages = [];
  let ops = [];
  let y = pageH - margin;
  const newPage = () => { pages.push(ops.join('\n')); ops = []; y = pageH - margin; };
  const put = (text, size, leading) => {
    if (y < margin + leading) newPage();
    ops.push('BT /F1 ' + size + ' Tf 1 0 0 1 ' + margin + ' ' + y + ' Tm (' + pdfEscape(text) + ') Tj ET');
    y -= leading;
  };
  const titleLines = wrapLine(title || '', 60);
  for (const t of titleLines) put(t, 20, 26);
  y -= 8;
  for (const block of blocks || []) {
    if (block.type === 'heading') {
      y -= 8;
      for (const l of wrapLine(block.text, 70)) put(l, 14, 19);
      y -= 4;
    } else if (block.type === 'bullet') {
      for (const l of wrapLine('- ' + block.text, 92)) put(l, 11, 16);
    } else if (block.type === 'table') {
      for (const row of block.rows || []) {
        for (const l of wrapLine((row || []).join(' | '), 100)) put(l, 10, 14);
      }
      y -= 4;
    } else {
      for (const para of String(block.text || '').split('\n')) {
        for (const l of wrapLine(para, 92)) put(l, 11, 16);
      }
      y -= 6;
    }
  }
  if (ops.length) pages.push(ops.join('\n'));
  if (!pages.length) pages.push('');
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [' + pages.map((_, i) => (4 + i * 2) + ' 0 R').join(' ') + '] /Count ' + pages.length + ' >>', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  for (let i = 0; i < pages.length; i++) {
    const stream = pages[i];
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + pageW + ' ' + pageH + '] /Resources << /Font << /F1 3 0 R >> >> /Contents ' + (5 + i * 2) + ' 0 R >>');
    objects.push('<< /Length ' + Buffer.byteLength(stream) + ' >>\nstream\n' + stream + '\nendstream');
  }
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += (i + 1) + ' 0 obj\n' + objects[i] + '\nendobj\n';
  }
  const xrefPos = Buffer.byteLength(pdf);
  pdf += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) pdf += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  pdf += 'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF\n';
  return Buffer.from(pdf, 'latin1');
}

// --- document_generate -------------------------------------------------------
function normalizeBlocks(spec) {
  const blocks = [];
  if (spec.text) blocks.push({ type: 'paragraph', text: spec.text });
  if (Array.isArray(spec.markdown)) blocks.push(...markdownToBlocks(spec.markdown.join('\n')));
  for (const section of spec.sections || []) {
    if (typeof section === 'string') { blocks.push({ type: 'paragraph', text: section }); continue; }
    if (section.heading) blocks.push({ type: 'heading', text: section.heading });
    if (section.text) for (const p of String(section.text).split(/\n{2,}/)) blocks.push({ type: 'paragraph', text: p });
    for (const p of section.paragraphs || []) blocks.push({ type: 'paragraph', text: p });
    for (const b of section.bullets || []) blocks.push({ type: 'bullet', text: b });
    for (const row of section.table?.rows || section.rows || []) blocks.push({ type: 'tableRow', cells: row });
    if (section.table?.headers) blocks.unshift({ type: 'table', rows: [section.table.headers] });
    if (section.table) blocks.push({ type: 'table', rows: section.table.rows || [] });
  }
  return blocks;
}

function markdownToBlocks(md) {
  const blocks = [];
  for (const raw of String(md).split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    let m;
    if ((m = /^(#{1,6})\s+(.*)/.exec(line))) blocks.push({ type: 'heading', text: m[2] });
    else if ((m = /^[-*]\s+(.*)/.exec(line))) blocks.push({ type: 'bullet', text: m[1] });
    else if ((m = /^\d+\.\s+(.*)/.exec(line))) blocks.push({ type: 'bullet', text: m[1] });
    else if (line.startsWith('|')) blocks.push({ type: 'tableRow', cells: line.replace(/^\||\|$/g, '').split('|').map((s) => s.trim()).filter((s) => !/^-+$/.test(s)) });
    else blocks.push({ type: 'paragraph', text: line });
  }
  return blocks;
}

function docxBuffer(title, blocks) {
  const paragraphs = [];
  if (title) paragraphs.push('<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t xml:space="preserve">' + xmlEscape(title) + '</w:t></w:r></w:p>');
  for (const b of blocks) {
    if (b.type === 'heading') paragraphs.push('<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t xml:space="preserve">' + xmlEscape(b.text) + '</w:t></w:r></w:p>');
    else if (b.type === 'bullet') paragraphs.push('<w:p><w:pPr><w:pStyle w:val="ListParagraph"/></w:pPr><w:r><w:t xml:space="preserve">- ' + xmlEscape(b.text) + '</w:t></w:r></w:p>');
    else if (b.type === 'tableRow') paragraphs.push('<w:p><w:r><w:t xml:space="preserve">' + xmlEscape((b.cells || []).join(' | ')) + '</w:t></w:r></w:p>');
    else paragraphs.push('<w:p><w:r><w:t xml:space="preserve">' + xmlEscape(b.text) + '</w:t></w:r></w:p>');
  }
  const documentXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    paragraphs.join('') + '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>';
  const stylesXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:rPr><w:b/><w:sz w:val="48"/></w:rPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/></w:style></w:styles>';
  return zipStore([
    { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>' },
    { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>' },
    { name: 'word/document.xml', data: documentXml },
    { name: 'word/_rels/document.xml.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>' },
    { name: 'word/styles.xml', data: stylesXml },
  ]);
}

function xlsxBuffer(sheets) {
  const sheetList = sheets.length ? sheets : [{ name: 'Sheet1', rows: [] }];
  const entries = [];
  entries.push({ name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' + sheetList.map((_, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('') + '</Types>' });
  entries.push({ name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' });
  entries.push({ name: 'xl/workbook.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' + sheetList.map((s, i) => '<sheet name="' + xmlEscape(s.name || 'Sheet' + (i + 1)) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join('') + '</sheets></workbook>' });
  entries.push({ name: 'xl/_rels/workbook.xml.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + sheetList.map((_, i) => '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join('') + '</Relationships>' });
  sheetList.forEach((sheet, i) => {
    const rows = sheet.rows || [];
    const colName = (n) => { let s = ''; n++; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };
    const rowXml = rows.map((row, ri) => '<row r="' + (ri + 1) + '">' + (row || []).map((cell, ci) => {
      const ref = colName(ci) + (ri + 1);
      if (typeof cell === 'number' && Number.isFinite(cell)) return '<c r="' + ref + '"><v>' + cell + '</v></c>';
      return '<c r="' + ref + '" t="inlineStr"><is><t xml:space="preserve">' + xmlEscape(cell ?? '') + '</t></is></c>';
    }).join('') + '</row>').join('');
    entries.push({ name: 'xl/worksheets/sheet' + (i + 1) + '.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + rowXml + '</sheetData></worksheet>' });
  });
  return zipStore(entries);
}

function pptxBuffer(title, slides) {
  const slideList = slides.length ? slides : [{ title: title || 'Slide', bullets: [] }];
  const entries = [];
  const typeOverrides = slideList.map((_, i) => '<Override PartName="/ppt/slides/slide' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>').join('');
  entries.push({ name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' + typeOverrides + '</Types>' });
  entries.push({ name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>' });
  entries.push({ name: 'ppt/presentation.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst>' + slideList.map((_, i) => '<p:sldId id="' + (256 + i) + '" r:id="rId' + (i + 1) + '"/>').join('') + '</p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>' });
  entries.push({ name: 'ppt/_rels/presentation.xml.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + slideList.map((_, i) => '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide' + (i + 1) + '.xml"/>').join('') + '</Relationships>' });
  slideList.forEach((slide, i) => {
    const body = (slide.bullets || []).map((b) => '<a:p><a:r><a:t>' + xmlEscape(b) + '</a:t></a:r></a:p>').join('');
    entries.push({ name: 'ppt/slides/slide' + (i + 1) + '.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="457200" y="274638"/><a:ext cx="8229600" cy="1143000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:t>' + xmlEscape(slide.title || '') + '</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="457200" y="1600200"/><a:ext cx="8229600" cy="4525963"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/>' + body + '</p:txBody></p:sp></p:spTree></p:cSld></p:sld>' });
  });
  return zipStore(entries);
}

export function documentGenerate(spec, options = {}) {
  const format = String(spec.format || spec.type || 'md').toLowerCase().replace(/^\./, '');
  const title = spec.title || 'Untitled';
  let outPath = options.out || spec.output || spec.path;
  if (!outPath) {
    const name = title.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase().replace(/^-|-$/g, '') || 'document';
    outPath = join(options.dir || stateDir('documents'), name + '.' + (format === 'markdown' ? 'md' : format));
  }
  mkdirSync(dirname(resolve(outPath)), { recursive: true });
  const blocks = normalizeBlocks(spec || {});
  let buf;
  if (format === 'md' || format === 'markdown') {
    const lines = ['# ' + title, ''];
    for (const b of blocks) {
      if (b.type === 'heading') lines.push('## ' + b.text, '');
      else if (b.type === 'bullet') lines.push('- ' + b.text);
      else if (b.type === 'tableRow') lines.push('| ' + (b.cells || []).join(' | ') + ' |');
      else lines.push(b.text, '');
    }
    buf = Buffer.from(lines.join('\n') + '\n');
  } else if (format === 'txt' || format === 'text') {
    const lines = [title, '='.repeat(title.length), ''];
    for (const b of blocks) {
      if (b.type === 'heading') lines.push('', b.text.toUpperCase());
      else if (b.type === 'bullet') lines.push('- ' + b.text);
      else if (b.type === 'tableRow') lines.push((b.cells || []).join('\t'));
      else lines.push(b.text, '');
    }
    buf = Buffer.from(lines.join('\n') + '\n');
  } else if (format === 'html') {
    const body = blocks.map((b) => b.type === 'heading' ? '<h2>' + xmlEscape(b.text) + '</h2>' : b.type === 'bullet' ? '<li>' + xmlEscape(b.text) + '</li>' : b.type === 'tableRow' ? '<p>' + xmlEscape((b.cells || []).join(' | ')) + '</p>' : '<p>' + xmlEscape(b.text) + '</p>').join('\n');
    buf = Buffer.from('<!doctype html><html><head><meta charset="utf-8"><title>' + xmlEscape(title) + '</title></head><body><h1>' + xmlEscape(title) + '</h1>\n' + body + '</body></html>\n');
  } else if (format === 'pdf') {
    buf = textToPdf(title, blocks);
  } else if (format === 'docx') {
    buf = docxBuffer(title, blocks);
  } else if (format === 'xlsx') {
    const sheets = spec.sheets || [{ name: spec.sheetName || 'Sheet1', rows: spec.rows || [] }];
    if (!spec.sheets && spec.sections) {
      const rows = [];
      if (spec.sections.some((s) => s.table?.headers)) {
        const t = spec.sections.find((s) => s.table?.headers).table;
        rows.push(t.headers, ...(t.rows || []));
      }
      sheets[0].rows = rows;
    }
    buf = xlsxBuffer(sheets);
  } else if (format === 'pptx' || format === 'deck') {
    const slides = spec.slides || (spec.sections || []).map((s) => ({ title: s.heading || s.title || '', bullets: s.bullets || [] }));
    buf = pptxBuffer(title, slides);
  } else {
    throw new Error('unsupported format "' + format + '" (md, txt, html, pdf, docx, xlsx, pptx)');
  }
  writeFileSync(outPath, buf);
  return { path: resolve(outPath), format, title, bytes: buf.length };
}

// --- in-process ZIP reader (no external unzip; deflate and stored entries) ---
export function unzipRead(buf) {
  // Walk the central directory: read each entry's name, method, sizes and local header offset.
  const findSig = (sig, from) => {
    for (let i = from; i + 4 <= buf.length; i++) if (buf.readUInt32LE(i) === sig) return i;
    return -1;
  };
  const eocd = findSig(0x06054b50, Math.max(0, buf.length - 65557));
  if (eocd < 0) throw new Error('not a zip file (no end of central directory)');
  const count = buf.readUInt16LE(eocd + 10);
  let pos = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('bad zip central directory');
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOff = buf.readUInt32LE(pos + 42);
    const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen);
    entries.push({ name, method, compSize, localOff });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return {
    names: entries.map((e) => e.name),
    read(name) {
      const e = entries.find((x) => x.name === name);
      if (!e) return null;
      const lh = e.localOff;
      if (buf.readUInt32LE(lh) !== 0x04034b50) throw new Error('bad zip local header');
      const lNameLen = buf.readUInt16LE(lh + 26);
      const lExtraLen = buf.readUInt16LE(lh + 28);
      const start = lh + 30 + lNameLen + lExtraLen;
      const raw = buf.subarray(start, start + e.compSize);
      if (e.method === 0) return raw;
      if (e.method === 8) return inflateRawSync(raw);
      throw new Error('unsupported zip compression method ' + e.method);
    },
  };
}

function readZipFile(path) {
  return unzipRead(readFileSync(path));
}

// --- read office XML / PDF text ---------------------------------------------
export function extractOfficeText(path) {
  const ext = extname(path).toLowerCase();
  if (!['.docx', '.xlsx', '.pptx'].includes(ext)) throw new Error('not an Office Open XML file: ' + path);
  const zip = readZipFile(path);
  const unzipEntry = (name) => zip.read(name) || Buffer.alloc(0);
  const clean = (xml) => xml.replace(/<\/(w:p|a:p|row)>/g, '\n').replace(/<w:tab\/>/g, '\t').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
  const tidy = (text) => text.split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).filter(Boolean).join('\n');
  if (ext === '.xlsx') {
    const names = zip.names.join('\n');
    const sharedXml = names.includes('xl/sharedStrings.xml') ? unzipEntry('xl/sharedStrings.xml').toString('utf8') : '';
    const shared = [...sharedXml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => [...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join(''));
    const sheets = zip.names.filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
    if (!sheets.length) throw new Error('workbook has no worksheets');
    const out = [];
    for (const sheet of sheets) {
      const xml = unzipEntry(sheet).toString('utf8');
      for (const row of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
        const cells = [];
        for (const cell of row[1].matchAll(/<c[^>]*?(?:\st="([^"]*)")?[^>]*>([\s\S]*?)<\/c>/g)) {
          const type = cell[1];
          const inner = cell[2];
          const t = /<t[^>]*>([\s\S]*?)<\/t>/.exec(inner);
          const v = /<v>([\s\S]*?)<\/v>/.exec(inner);
          if (type === 's' && v) cells.push(shared[Number(v[1])] ?? '');
          else if (t) cells.push(t[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
          else if (v) cells.push(v[1]);
          else cells.push('');
        }
        if (cells.some((c) => c !== '')) out.push(cells.join('\t'));
      }
    }
    return out.join('\n');
  }
  const entry = ext === '.docx' ? 'word/document.xml' : 'ppt/slides/slide1.xml';
  const data = unzipEntry(entry);
  if (!data.length) throw new Error('zip entry missing: ' + entry);
  return tidy(clean(data.toString('utf8')));
}

export function extractPdfText(path) {
  const buf = readFileSync(path);
  const raw = buf.toString('latin1');
  let text = '';
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m;
  while ((m = streamRe.exec(raw))) {
    let content = Buffer.from(m[1], 'latin1');
    if (buf[0]) {
      try { content = inflateSync(content); } catch { /* not compressed */ }
    }
    const s = content.toString('latin1');
    const bt = /BT([\s\S]*?)ET/g;
    let b;
    while ((b = bt.exec(s))) {
      const block = b[1];
      const parts = [];
      const strRe = /\(((?:\\.|[^\\()])*)\)\s*(?:Tj|TJ|'|")|\(((?:\\.|[^\\()])*)\)/g;
      let t;
      while ((t = strRe.exec(block))) {
        const val = (t[1] ?? t[2] ?? '').replace(/\\([nrtbf()\\])/g, (_, c) => ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' }[c] || c));
        parts.push(val);
      }
      if (parts.length) text += parts.join('') + '\n';
    }
  }
  if (!text.trim()) text = '[no extractable text found in PDF]';
  return text.trim();
}

export function documentEdit(path, edits, options = {}) {
  const full = resolve(path);
  const ext = extname(full).toLowerCase();
  if (!existsSync(full)) throw new Error('file not found: ' + full);
  if (ext === '.docx') {
    const zip = readZipFile(full);
    const entries = [];
    let changed = 0;
    for (const name of zip.names) {
      let data = zip.read(name) || Buffer.alloc(0);
      if (name === 'word/document.xml') {
        let xml = data.toString('utf8');
        for (const e of edits) {
          const find = e.find ?? e.old ?? e.oldString;
          const repl = e.replace ?? e.new ?? e.newString ?? '';
          const next = e.all ? xml.split(find).join(repl) : xml.replace(find, () => repl);
          if (next !== xml) changed++;
          xml = next;
        }
        data = Buffer.from(xml, 'utf8');
      }
      entries.push({ name, data });
    }
    const outPath = options.out || full;
    writeFileSync(outPath, zipStore(entries));
    return { path: resolve(outPath), format: 'docx', edits: edits.length, changed, bytes: readFileSync(outPath).length };
  }
  const text = readFileSync(full, 'utf8');
  let next = text;
  let changed = 0;
  for (const e of edits) {
    const find = e.find ?? e.old ?? e.oldString;
    const repl = e.replace ?? e.new ?? e.newString ?? '';
    if (!find) throw new Error('each edit needs {find, replace}');
    const before = next;
    next = e.all ? next.split(find).join(repl) : next.replace(find, () => repl);
    if (next !== before) changed++;
    else if (!e.all && !next.includes(find)) throw new Error('edit target not found: ' + find.slice(0, 60));
  }
  const outPath = options.out || full;
  writeFileSync(outPath, next);
  return { path: resolve(outPath), format: ext.slice(1) || 'txt', edits: edits.length, changed, bytes: Buffer.byteLength(next) };
}

export function documentConvert(path, options = {}) {
  const full = resolve(path);
  if (!existsSync(full)) throw new Error('file not found: ' + full);
  const ext = extname(full).toLowerCase();
  let text;
  if (ext === '.pdf') {
    const out = options.out || full.replace(/\.pdf$/i, '.md');
    const extracted = extractPdfText(full);
    writeFileSync(out, '# ' + basename(full, ext) + '\n\n' + extracted + '\n');
    return { path: resolve(out), format: 'md', bytes: readFileSync(out).length };
  }
  if (['.docx', '.xlsx', '.pptx'].includes(ext)) text = extractOfficeText(full);
  else {
    text = readFileSync(full, 'utf8');
    if (ext === '.html' || ext === '.htm') text = text.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  const outPath = options.out || full.replace(/\.[^.]+$/, '') + '.pdf';
  const blocks = markdownToBlocks(text.includes('# ') || /\n[-*] /.test(text) ? text : text.split(/\n+/).map((l) => l.trim()).filter(Boolean).join('\n\n'));
  const buf = textToPdf(options.title || basename(full, ext), blocks);
  mkdirSync(dirname(resolve(outPath)), { recursive: true });
  writeFileSync(outPath, buf);
  return { path: resolve(outPath), format: 'pdf', bytes: buf.length };
}

export function pdfToSpec(path) {
  const full = resolve(path);
  if (!existsSync(full)) throw new Error('file not found: ' + full);
  const text = extractPdfText(full);
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const title = lines[0] || basename(full, '.pdf');
  const paragraphs = [];
  let current = '';
  for (const line of lines.slice(1)) {
    if (/^(?:[A-Z][A-Za-z0-9 ,.&'-]{2,60})$/.test(line) && line.length < 60) {
      if (current) paragraphs.push(current);
      current = line;
    } else {
      current = (current ? current + ' ' : '') + line;
      if (current.length > 600) { paragraphs.push(current); current = ''; }
    }
  }
  if (current) paragraphs.push(current);
  return { format: 'pdf', title, source: full, pagesTextChars: text.length, sections: [{ heading: title, paragraphs: paragraphs.length ? paragraphs : [text] }] };
}

export function readAttachment(path) {
  const full = resolve(path);
  if (!existsSync(full)) throw new Error('file not found: ' + full);
  const ext = extname(full).toLowerCase();
  if (ext === '.pdf') return { path: full, kind: 'pdf', text: extractPdfText(full) };
  if (['.docx', '.xlsx', '.pptx'].includes(ext)) return { path: full, kind: ext.slice(1), text: extractOfficeText(full) };
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) return { path: full, kind: 'image', markdown: '![' + basename(full) + '](' + full + ')', note: 'Open the file with the image viewer or an image model to inspect it.' };
  return { path: full, kind: 'text', text: readFileSync(full, 'utf8') };
}

export function googleExport(path, options = {}) {
  const full = resolve(path);
  if (!existsSync(full)) throw new Error('file not found: ' + full);
  const remote = options.folder || process.env.SBT_GDRIVE_REMOTE || 'gdrive:superbot-export';
  let hasRclone = false;
  try { hasRclone = spawnSync('rclone', ['version'], { encoding: 'utf8' }).status === 0; } catch { hasRclone = false; }
  if (hasRclone) {
    const r = spawnSync('rclone', ['copyto', full, remote + '/' + basename(full)], { encoding: 'utf8' });
    if (r.status === 0) return { path: full, exported: true, destination: remote + '/' + basename(full) };
    return { path: full, exported: false, error: (r.stderr || '').trim(), note: 'rclone failed; configure a Google Drive remote with rclone config.' };
  }
  return { path: full, exported: false, note: 'Google Drive is not connected on this machine. Install rclone and configure a Drive remote, or use the live google_export tool in Superbot.' };
}
