'use strict';
/**
 * Attached documents (main/doc-files.js, main/doc-text.js): their text is read on this computer into a .txt file;
 * the picture tool's reference (media-mcp.js); and "exyle" taking pictures when a model that reads them is offered.
 * The documents are made in the test (fixtures/doc-fixtures.js); nothing real is read.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { documentText, isDocument } = require('../src/main/doc-files');
const media = require('../src/main/media-mcp');
const { engineConfig } = require('../src/main/engine-config');
const { makePdf, makeDocx, makeXlsx, makePptx, makeOdt } = require('./fixtures/doc-fixtures');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-docs-'));
async function read(name, bytes, opts = {}) {
  const dir = tmp();
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  return documentText(file, { outDir: path.join(dir, 'extracted'), ...opts });
}

test('a PDF\'s text, page by page, goes into a .txt file in the app\'s folder', async () => {
  const r = await read('report.pdf', makePdf([['Quarterly report', 'Sales went up.'], ['Second page']]));
  assert.equal(r.problem, undefined);
  assert.match(r.textPath, /extracted[\\/][0-9a-f]{10}-report\.pdf\.txt$/);
  assert.equal(fs.readFileSync(r.textPath, 'utf8'), 'Text of report.pdf (2 pages):\n\nPage 1\nQuarterly report\nSales went up.\n\nPage 2\nSecond page\n');
});

test('Word, Excel, PowerPoint and OpenDocument files give their text', async () => {
  const cases = [
    ['plan.docx', makeDocx(['Plan & goals', ['Step', 'Owner'], 'Done.']), 'Plan & goals\nStep\tOwner\nDone.'],
    ['fruit.xlsx', makeXlsx([['Name', 'Count'], ['apples', 3]], 'Fruit'), 'Sheet: Fruit\nName\tCount\napples\t3'],
    ['deck.pptx', makePptx([['Title slide'], ['Point one', 'Point two']]), 'Slide 1\nTitle slide\n\nSlide 2\nPoint one\nPoint two'],
    ['notes.odt', makeOdt(['First', 'Second']), 'First\nSecond'],
  ];
  for (const [name, bytes, want] of cases) {
    const r = await read(name, bytes);
    assert.equal(r.problem, undefined, name);
    assert.equal(fs.readFileSync(r.textPath, 'utf8'), `Text of ${name}:\n\n${want}\n`, name);
  }
});

test('what cannot be read says why: a scan, a broken file, an old .doc, one too big; a long one is cut and says so', async () => {
  assert.match((await read('scan.pdf', makePdf([[]]))).problem, /scan\.pdf has no text to read: its pages look like pictures \(a scan\)/);
  assert.match((await read('broken.pdf', Buffer.from('not a pdf'))).problem, /broken\.pdf could not be read/);
  assert.match((await read('broken.docx', Buffer.from('not a zip'))).problem, /broken\.docx could not be read/);
  assert.match((await read('old.doc', Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))).problem, /older Word file \(\.doc\).*save it as \.docx/);
  const dir = tmp();
  const big = path.join(dir, 'big.pdf');
  fs.writeFileSync(big, Buffer.alloc(26 * 1024 * 1024));
  assert.match((await documentText(big, { outDir: dir })).problem, /big\.pdf is too big\. A document can be up to 25 MB/);
  const long = await read('long.docx', makeDocx(['x'.repeat(500)]), { maxChars: 100 });
  assert.equal(long.cut, true);
  assert.match(fs.readFileSync(long.textPath, 'utf8'), /\[The rest of long\.docx was left out: the app takes the first 100 characters of a document\.\]/);
  assert.deepEqual(['a.pdf', 'b.DOCX', 'c.xlsx', 'd.pptx', 'e.odp', 'f.doc', 'g.txt', 'h.png'].map(isDocument), [true, true, true, true, true, true, false, false]);
});

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const env = { EXYLE_MEDIA_URL: 'http://forwarder.test/v1', EXYLE_KEY: 'throwaway' };
const reply = () => Response.json({ id: 'img_x', image: 'data:image/png;base64,' + PNG.toString('base64'), mime: 'image/png', width: 1, height: 1, edited: true, exyle: { credits: 150 } });

test('create_image can start from a picture this conversation made, or one on the computer; anything else is refused', async () => {
  const outDir = tmp();
  fs.writeFileSync(path.join(outDir, 'img-20261216-101500-abcdef.png'), PNG);
  const bodies = [];
  const fetchImpl = async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return reply();
  };
  await media.createImage({ prompt: 'the same lighthouse at night', reference: 'img-20261216-101500-abcdef.png' }, { outDir, env, fetchImpl });
  assert.equal(bodies[0].reference, 'data:image/png;base64,' + PNG.toString('base64'));
  const own = path.join(tmp(), 'photo.jpg');
  fs.writeFileSync(own, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  await media.createImage({ prompt: 'the same photo, brighter', reference: own }, { outDir, env, fetchImpl });
  assert.match(bodies[1].reference, /^data:image\/jpeg;base64,/);
  await media.createImage({ prompt: 'a new picture' }, { outDir, env, fetchImpl });
  assert.equal(bodies[2].reference, undefined);
  await assert.rejects(media.createImage({ prompt: 'x y z', reference: path.join(outDir, 'nope.png') }, { outDir, env, fetchImpl }), /There is no picture/);
  // A full path on this system (C:\\... is only absolute on Windows) to a file that is not a picture.
  await assert.rejects(media.createImage({ prompt: 'x y z', reference: path.join(tmp(), 'secrets.txt') }, { outDir, env, fetchImpl }), /PNG, JPEG or WebP/);
  assert.equal(bodies.length, 3);
  const listed = await media.handle({ id: 1, method: 'tools/list' }, outDir);
  assert.ok(listed.tools.find((t) => t.name === 'create_image').inputSchema.properties.reference);
});

test('"exyle" takes pictures only when a model that reads them is offered', () => {
  const base = { gatewayURL: 'https://exyle.test/v1', dataDir: tmp(), workspace: tmp(), browser: false, computer: false };
  const reads = engineConfig({ ...base, catalog: [{ id: 'deepseek-v4.1-flash-abliterated', name: 'DeepSeek', images: true }] }).provider.exyle.models.exyle;
  assert.deepEqual([reads.attachment, reads.modalities], [true, { input: ['text', 'image'], output: ['text'] }]);
  const none = engineConfig({ ...base, catalog: [{ id: 'glm-5.3-abliterated', name: 'GLM', images: false }] }).provider.exyle.models.exyle;
  assert.equal(none.attachment, undefined);
  assert.equal(engineConfig({ ...base }).provider.exyle.models.exyle.modalities, undefined);
});
