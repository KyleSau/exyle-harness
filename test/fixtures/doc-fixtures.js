'use strict';
/**
 * Small documents made on the spot for tests and checks: a one-page PDF with text, a PDF with no text (as a scan
 * has none), and the least a .docx, .xlsx, .pptx and .odt can be. Each returns a Buffer. Nothing here is real data.
 */
const zlib = require('node:zlib');

/** A PDF of one page per entry of `pages` (each a list of lines), in Helvetica. An empty list makes a page with no text. */
function makePdf(pages = [['Hello from a PDF']]) {
  const esc = (s) => s.replace(/[\\()]/g, (c) => '\\' + c);
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', null];
  const kids = [];
  for (const lines of pages) {
    const stream = lines.length ? 'BT /F1 14 Tf 72 720 Td 18 TL ' + lines.map((l) => '(' + esc(l) + ') Tj T*').join(' ') + ' ET' : '0 0 1 rg 72 72 200 200 re f';
    const page = objs.length + 1;
    kids.push(page + ' 0 R');
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${page + 1} 0 R /Resources << /Font << /F1 FONT 0 R >> >> >>`);
    objs.push('<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream');
  }
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const font = objs.length;
  objs[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
  let out = '%PDF-1.4\n';
  const at = [];
  objs.forEach((o, i) => {
    at.push(out.length);
    out += (i + 1) + ' 0 obj\n' + o.replace('FONT', String(font)) + '\nendobj\n';
  });
  const x = out.length;
  out += 'xref\n0 ' + (objs.length + 1) + '\n0000000000 65535 f \n' + at.map((n) => String(n).padStart(10, '0') + ' 00000 n \n').join('');
  out += 'trailer\n<< /Size ' + (objs.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + x + '\n%%EOF\n';
  return Buffer.from(out, 'latin1');
}

/** A zip archive of { name: text } entries, each deflated (as Office saves them). */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const raw = Buffer.from(content, 'utf8');
    const data = zlib.deflateRawSync(raw);
    const n = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(raw) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    centrals.push(central, n);
    offset += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centrals.length / 2, 8);
  end.writeUInt16LE(centrals.length / 2, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
/** A .docx: one paragraph per entry; an entry that is a list is a table row of those cells. */
function makeDocx(paragraphs = ['Hello from Word']) {
  const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const body = paragraphs.map((p) => (Array.isArray(p)
    ? `<w:tbl><w:tr>${p.map((c) => `<w:tc><w:p><w:r><w:t>${xml(c)}</w:t></w:r></w:p></w:tc>`).join('')}</w:tr></w:tbl>`
    : `<w:p><w:r><w:t xml:space="preserve">${xml(p)}</w:t></w:r></w:p>`)).join('');
  return makeZip({
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document ${W}><w:body>${body}</w:body></w:document>`,
  });
}

/** A .xlsx with one sheet: rows of cells (strings shared, numbers as numbers). */
function makeXlsx(rows = [['Name', 'Count'], ['apples', 3]], sheet = 'Fruit') {
  const shared = [];
  const sheetRows = rows.map((r, y) => `<row r="${y + 1}">${r.map((v, x) => {
    const ref = String.fromCharCode(65 + x) + (y + 1);
    if (typeof v === 'number') return `<c r="${ref}"><v>${v}</v></c>`;
    shared.push(v);
    return `<c r="${ref}" t="s"><v>${shared.length - 1}</v></c>`;
  }).join('')}</row>`).join('');
  return makeZip({
    'xl/workbook.xml': `<?xml version="1.0"?><workbook><sheets><sheet name="${sheet}" sheetId="1"/></sheets></workbook>`,
    'xl/sharedStrings.xml': `<?xml version="1.0"?><sst>${shared.map((s) => `<si><t>${s}</t></si>`).join('')}</sst>`,
    'xl/worksheets/sheet1.xml': `<?xml version="1.0"?><worksheet><sheetData>${sheetRows}</sheetData></worksheet>`,
  });
}

/** A .pptx: one slide per entry, each a list of lines. */
function makePptx(slides = [['Hello from PowerPoint']]) {
  const files = {};
  slides.forEach((lines, i) => {
    files[`ppt/slides/slide${i + 1}.xml`] = `<?xml version="1.0"?><p:sld xmlns:a="a" xmlns:p="p"><p:cSld><p:spTree><p:sp><p:txBody>${lines.map((l) => `<a:p><a:r><a:t>${l}</a:t></a:r></a:p>`).join('')}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
  });
  return makeZip(files);
}

/** An .odt: one paragraph per entry. */
function makeOdt(paragraphs = ['Hello from OpenDocument']) {
  return makeZip({
    mimetype: 'application/vnd.oasis.opendocument.text',
    'content.xml': `<?xml version="1.0"?><office:document-content xmlns:office="o" xmlns:text="t"><office:body><office:text>${paragraphs.map((p) => `<text:p>${p}</text:p>`).join('')}</office:text></office:body></office:document-content>`,
  });
}

module.exports = { makePdf, makeZip, makeDocx, makeXlsx, makePptx, makeOdt };
