'use strict';
/**
 * The text of an attached document, read on this computer: a PDF (pdf.js, src/main/vendor/pdfjs-6.5.438, the same
 * build the website uses) or a Word, Excel, PowerPoint or OpenDocument file (doc-text.js, the website's own reader).
 * The text is written to a .txt file in the app's data folder and attached in the document's place, so the model
 * reads it as it reads any text file. The document itself goes nowhere.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const docText = require('./doc-text');

const DOC_BYTES = 25 * 1024 * 1024; // a document bigger than this is not read
const MAX_CHARS = 200_000; // the most text kept from one document; the rest is named as left out
const PDFJS = path.join(__dirname, 'vendor', 'pdfjs-6.5.438');

let loading = null;
/** pdf.js, loaded the first time a PDF is attached. */
function pdfjs() {
  if (!loading) {
    loading = import(pathToFileURL(path.join(PDFJS, 'pdf.min.mjs')).href).then((m) => {
      m.GlobalWorkerOptions.workerSrc = pathToFileURL(path.join(PDFJS, 'pdf.worker.min.mjs')).href;
      return m;
    });
    loading.catch(() => { loading = null; });
  }
  return loading;
}

/** True for a file this module reads (by its name): PDF, .docx, .xlsx, .pptx, OpenDocument, or an old Office file. */
const isDocument = (name) => Boolean(docText.kindOf(name));

/**
 * Read document `file` into a text file under `outDir`. Resolves to { textPath, chars, cut } or { problem } with a
 * sentence for the person. Never throws.
 */
async function documentText(file, { outDir, maxChars = MAX_CHARS } = {}) {
  const name = path.basename(file);
  try {
    const size = fs.statSync(file).size;
    if (size > DOC_BYTES) return { problem: `${name} is too big. A document can be up to ${DOC_BYTES / 1024 / 1024} MB.` };
    const bytes = new Uint8Array(fs.readFileSync(file));
    const kind = docText.kindOf(name);
    const got = await docText.extract(name, bytes, { pdfjs: kind === 'pdf' ? await pdfjs() : null });
    let text = got.text;
    const cut = text.length > maxChars;
    if (cut) text = text.slice(0, maxChars) + `\n\n[The rest of ${name} was left out: the app takes the first ${maxChars.toLocaleString('en-US')} characters of a document.]`;
    fs.mkdirSync(outDir, { recursive: true });
    const id = crypto.createHash('sha256').update(file).update(String(size)).digest('hex').slice(0, 10);
    const textPath = path.join(outDir, `${id}-${name}.txt`);
    fs.writeFileSync(textPath, `Text of ${name}${got.pages ? ` (${got.pages} ${got.pages === 1 ? 'page' : 'pages'})` : ''}:\n\n${text}\n`);
    return { textPath, chars: text.length, cut };
  } catch (e) {
    return { problem: e instanceof docText.DocError && e.message ? e.message : `${name} could not be read.` };
  }
}

module.exports = { documentText, isDocument, DOC_BYTES };
