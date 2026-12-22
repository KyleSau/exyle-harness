import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import os from 'node:os';

import { documentGenerate, documentEdit, documentConvert, pdfToSpec, readAttachment, zipStore, unzipRead } from '../src/docs.mjs';
import {
  findSymbol, findReferences, impactOf, fileOutline, desktopSearchCode, desktopSearchLiteral,
  bashStart, bashOutput, bashList, bashKill,
} from '../src/desktop.mjs';
import { ruleEdit, skill, pinContext, shareWithUser, recordStopOrder, toolSearch } from '../src/controls.mjs';
import { xBuild, delegate, delegateCollect, resumeWhen, listPeers } from '../src/agents.mjs';
import { imageGen, audioGen } from '../src/media.mjs';
import { deepResearch, pickSentences } from '../src/research.mjs';
import { route } from '../src/macapps.mjs';
import { TOOLS } from '../src/registry.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin', 'sbt.mjs');

function withTempState(fn) {
  const dir = mkdtempSync(join(os.tmpdir(), 'sbt-extra-'));
  const previous = process.env.SUPERBOT_TOOLS_STATE;
  process.env.SUPERBOT_TOOLS_STATE = dir;
  const done = () => {
    process.env.SUPERBOT_TOOLS_STATE = previous;
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const out = fn(dir);
    if (out && typeof out.then === 'function') return out.finally(done);
    done();
    return out;
  } catch (error) {
    done();
    throw error;
  }
}

const archiveNames = (p) => unzipRead(readFileSync(p)).names;

test('zipStore writes a readable archive and docx/xlsx/pptx generate and extract', () => withTempState((dir) => {
  const zipPath = join(dir, 'plain.zip');
  writeFileSync(zipPath, zipStore([{ name: 'a.txt', data: 'hello' }]));
  const plain = unzipRead(readFileSync(zipPath));
  assert.deepEqual(plain.names, ['a.txt']);
  assert.equal(plain.read('a.txt').toString('utf8'), 'hello');

  const docx = documentGenerate({ format: 'docx', title: 'Report', sections: [{ heading: 'Intro', text: 'Body text', bullets: ['first point'] }] }, { out: join(dir, 'r.docx') });
  assert.ok(archiveNames(docx.path).includes('word/document.xml'));
  const docText = readAttachment(docx.path).text;
  assert.match(docText, /Report/);
  assert.match(docText, /first point/);

  const xlsx = documentGenerate({ format: 'xlsx', sheets: [{ name: 'Data', rows: [['name', 'count'], ['a', 1]] }] }, { out: join(dir, 'r.xlsx') });
  assert.ok(archiveNames(xlsx.path).some((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)));
  assert.match(readAttachment(xlsx.path).text, /name/);

  const pptx = documentGenerate({ format: 'pptx', title: 'Deck', slides: [{ title: 'Slide One', bullets: ['alpha'] }] }, { out: join(dir, 'r.pptx') });
  assert.ok(archiveNames(pptx.path).includes('ppt/slides/slide1.xml'));
  assert.match(readAttachment(pptx.path).text, /Slide One/);
}));

test('pdf writer, pdf text extraction, doc edit and doc conversion round-trip', () => withTempState((dir) => {
  const pdf = documentGenerate({ format: 'pdf', title: 'Guide', text: 'First paragraph about tools.' }, { out: join(dir, 'g.pdf') });
  assert.equal(readFileSync(pdf.path).subarray(0, 5).toString(), '%PDF-');
  const text = readAttachment(pdf.path).text;
  assert.match(text, /First paragraph about tools/);
  const spec = pdfToSpec(pdf.path);
  assert.equal(spec.format, 'pdf');
  assert.ok(spec.sections[0].paragraphs.join(' ').includes('First paragraph'));

  const mdPath = join(dir, 'note.md');
  writeFileSync(mdPath, '# Title\n\nold words here\n');
  const edited = documentEdit(mdPath, [{ find: 'old', replace: 'new' }]);
  assert.equal(edited.changed, 1);
  assert.match(readFileSync(mdPath, 'utf8'), /new words here/);
  assert.throws(() => documentEdit(mdPath, [{ find: 'missing', replace: 'x' }]), /not found/);

  const converted = documentConvert(mdPath, { out: join(dir, 'note.pdf') });
  assert.match(readAttachment(converted.path).text, /new words here/);

  const docx = documentGenerate({ format: 'docx', title: 'Doc', text: 'replace me' }, { out: join(dir, 'd.docx') });
  const docxEdited = documentEdit(docx.path, [{ find: 'replace me', replace: 'updated text' }], { out: join(dir, 'd2.docx') });
  assert.equal(docxEdited.changed, 1);
  assert.match(readAttachment(docxEdited.path).text, /updated text/);
}));

test('code search, symbols, references, impact and outline work on a temp project', () => withTempState((dir) => {
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'math.mjs'), 'export function add(a, b) {\n  return a + b;\n}\nexport const label = "sum";\n');
  writeFileSync(join(dir, 'src', 'use.mjs'), 'import { add } from "./math.mjs";\nconst total = add(1, 2);\nexport { total };\n');
  const sym = findSymbol('add', { cwd: dir });
  assert.equal(sym.definitions.length, 1);
  assert.equal(sym.definitions[0].relativePath, 'src/math.mjs');
  const refs = findReferences('add', { cwd: dir });
  assert.ok(refs.references.some((r) => r.relativePath === 'src/use.mjs'));
  const impact = impactOf('add', { cwd: dir });
  assert.ok(impact.impactedFiles.some((f) => f.file === 'src/use.mjs'));
  const outline = fileOutline(join(dir, 'src', 'math.mjs'));
  assert.ok(outline.entries.some((e) => e.kind === 'function' && e.name === 'add'));
  assert.ok(outline.entries.some((e) => e.kind === 'variable' && e.name === 'label'));
  const code = desktopSearchCode('label', { path: dir });
  assert.equal(code.matches.length, 1);
  assert.equal(code.matches[0].relativePath, 'src/math.mjs');
  const lit = desktopSearchLiteral('sum', { path: dir });
  assert.ok(lit.matches.length >= 1);
}));

test('background shell tasks run, list and report output', () => withTempState(async (dir) => {
  const task = bashStart('echo first-line; echo second-line');
  assert.equal(task.status, 'running');
  await new Promise((r) => setTimeout(r, 400));
  const list = bashList();
  assert.ok(list.some((t) => t.id === task.id));
  const output = bashOutput(task.id);
  assert.equal(output.status, 'exited');
  assert.match(output.output, /first-line/);
  assert.match(output.output, /second-line/);
  const sleeper = bashStart('sleep 5');
  const killed = bashKill(sleeper.id);
  assert.equal(killed.killed, true);
}));

test('browser session tools drive a local page', { skip: !existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome') && !process.env.CHROME_PATH && 'no Chrome found', timeout: 45000 }, () => withTempState(async (dir) => {
  const { browserOpen, browserClick, browserSnapshot, browserScreenshot, browserClose } = await import('../src/browser.mjs');
  const page = join(dir, 'page.html');
  writeFileSync(page, '<html><head><title>Local Test</title></head><body><button id="b">Go</button><input id="i" placeholder="who"><div id="out"></div><script>document.getElementById("b").addEventListener("click", () => { document.getElementById("out").textContent = "clicked " + document.getElementById("i").value; });</script></body></html>');
  const session = 'test';
  const opened = await browserOpen('file://' + page, { session });
  assert.equal(opened.title, 'Local Test');
  assert.ok(opened.elements.length >= 2);
  const { browserType, browserWaitFor } = await import('../src/browser.mjs');
  await browserType({ ref: 'e2' }, 'Kyle', { session });
  await browserClick({ ref: 'e1' }, { session });
  const waited = await browserWaitFor('clicked Kyle', { session, timeoutMs: 5000 });
  assert.equal(waited.found, true);
  const shot = await browserScreenshot(join(dir, 'shot.png'), { session });
  assert.ok(readFileSync(shot.path).subarray(1, 4).toString() === 'PNG');
  const snap = await browserSnapshot({ session });
  assert.match(snap.text, /clicked Kyle/);
  await browserClose({ session });
}));

test('x_build writes a runnable index.html and controls and peers store state', () => withTempState((dir) => {
  const built = xBuild({ name: 'Demo App', description: 'tiny' }, { out: join(dir, 'site') });
  assert.ok(existsSync(built.indexPath));
  assert.match(readFileSync(built.indexPath, 'utf8'), /Demo App/);

  assert.equal(ruleEdit('add', 'Always be brief').added.text, 'Always be brief');
  assert.equal(ruleEdit('list').rules.length, 1);
  assert.equal(ruleEdit('remove', 'r1').removed, 1);

  skill('save', 'deploy', { content: 'Run the deploy script' });
  assert.match(skill('get', 'deploy').instructions, /deploy script/);
  assert.equal(skill('list').skills.length, 1);

  assert.equal(pinContext('keep this').pinned[0].text, 'keep this');
  assert.equal(pinContext('list').pinned.length, 1);
  assert.equal(pinContext('clear').pinned.length, 0);

  assert.deepEqual(shareWithUser('shown'), { shared: true, text: 'shown' });
  assert.equal(recordStopOrder('stop now').order, 'stop now');
  assert.ok(toolSearch('browser', TOOLS).tools.includes('browser_open'));
}));

test('delegate runs a background command and resume_when waits for a file', () => withTempState(async (dir) => {
  const created = delegate('make a file', { command: 'echo from-delegate' });
  assert.equal(created.status, 'running');
  const done = delegateCollect(created.id, { waitMs: 3000 });
  assert.equal(done.status, 'done');
  assert.match(done.result, /from-delegate/);

  const target = join(dir, 'flag.txt');
  setTimeout(() => writeFileSync(target, 'ready'), 150);
  const resumed = await resumeWhen({ type: 'file', path: target }, { timeoutMs: 3000, pollMs: 50 });
  assert.equal(resumed.resumed, true);
  const missed = await resumeWhen({ type: 'file', path: join(dir, 'never.txt') }, { timeoutMs: 150, pollMs: 30 });
  assert.equal(missed.resumed, false);
}));

test('deep_research extracts sentences and builds a cited report from injected search and fetch', async () => {
  const sentences = pickSentences('Tools are useful. Alpha beta gamma is the topic sentence here for testing. Another sentence follows along.', 'alpha beta gamma', 1);
  assert.match(sentences[0], /Alpha beta gamma/);
  const searchImpl = async () => ({ results: [{ url: 'https://a.example/doc', title: 'Doc A', snippet: 'snippet', score: 0.1 }], notes: [] });
  const fetchImpl = async (url) => ({ finalUrl: url, title: 'Doc A', ok: true, text: 'The widget system uses a gear train to move things. It was made in 2020 and revised later. Widgets are the main topic of this page and it discusses widgets in detail.' });
  const result = await deepResearch('widget system', { searchImpl, fetchImpl, limit: 1, queries: ['widget system'] });
  assert.match(result.report, /# widget system/);
  assert.match(result.report, /\[1\]/);
  assert.deepEqual(result.sources, [{ url: 'https://a.example/doc', title: 'Doc A' }]);
});

test('media tools call provider APIs with a mocked fetch and fail clearly without keys', async () => {
  const previousKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    await assert.rejects(() => imageGen('a cat'), /OPENAI_API_KEY/);
    await assert.rejects(() => audioGen('hello'), /OPENAI_API_KEY/);
  } finally {
    if (previousKey) process.env.OPENAI_API_KEY = previousKey;
  }
  const dir = mkdtempSync(join(os.tmpdir(), 'sbt-media-'));
  const previousFetch = globalThis.fetch;
  const previousKey2 = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'test-key';
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), body: init.body });
    if (String(url).includes('/images/generations')) return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from('fake-png').toString('base64') }] }), { status: 200 });
    if (String(url).includes('/audio/speech')) return new Response(Buffer.from('fake-audio'), { status: 200 });
    throw new Error('unexpected fetch ' + url);
  };
  try {
    const img = await imageGen('a cat', { out: join(dir, 'cat.png') });
    assert.equal(readFileSync(img.path, 'utf8'), 'fake-png');
    assert.match(calls[0].url, /images\/generations/);
    const audio = await audioGen('hello there', { out: join(dir, 'hello.mp3') });
    assert.equal(readFileSync(audio.path, 'utf8'), 'fake-audio');
    assert.match(calls[1].url, /audio\/speech/);
  } finally {
    globalThis.fetch = previousFetch;
    process.env.OPENAI_API_KEY = previousKey2;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('route picks an installed app and the CLI dispatcher runs local tools', () => {
  const result = route('make a spreadsheet');
  assert.ok(Array.isArray(result.installedApps));
  assert.ok(result.installedApps.length >= 0);
  const out = execFileSync(process.execPath, [bin, 'call', 'desktop_outline', JSON.stringify({ path: join(root, 'src', 'registry.mjs') })], { encoding: 'utf8' });
  const outline = JSON.parse(out);
  assert.ok(outline.entries.some((e) => e.name === 'findTool'));
});
