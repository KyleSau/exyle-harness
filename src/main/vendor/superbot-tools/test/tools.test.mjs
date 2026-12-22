import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { parseBingImages } from '../src/images.mjs';
import { extractBrand } from '../src/brand.mjs';
import { desktopRead, desktopWrite, desktopEdit, desktopGlob, desktopGrep, todoRead, todoWrite, memoryRead, memoryWrite } from '../src/local.mjs';
import { gitIngest, gitRepos, gitRead, gitSearch, gitForget } from '../src/gitstore.mjs';

function tempDir() {
  return mkdtempSync(join(os.tmpdir(), 'sbt-test-'));
}

test('parseBingImages reads murl, title and page url and drops duplicates', () => {
  const html = '<a class="iusc" m="{&quot;murl&quot;:&quot;https://img.example/a.jpg&quot;,&quot;turl&quot;:&quot;https://t.example/a.jpg&quot;,&quot;purl&quot;:&quot;https://page.example/a&quot;,&quot;t&quot;:&quot;Red panda&quot;}"></a>' +
    '<a class="iusc" m="{&quot;murl&quot;:&quot;https://img.example/a.jpg&quot;,&quot;t&quot;:&quot;dup&quot;}"></a>' +
    '<a class="iusc" m="{&quot;murl&quot;:&quot;https://img.example/b.jpg&quot;,&quot;purl&quot;:&quot;https://page.example/b&quot;,&quot;t&quot;:&quot;Panda 2&quot;}"></a>';
  const results = parseBingImages(html, { limit: 10 });
  assert.equal(results.length, 2);
  assert.equal(results[0].imageUrl, 'https://img.example/a.jpg');
  assert.equal(results[0].title, 'Red panda');
  assert.equal(results[0].pageUrl, 'https://page.example/a');
  assert.equal(results[1].imageUrl, 'https://img.example/b.jpg');
});

test('extractBrand pulls name, description, logos and theme colors', () => {
  const html = '<html><head><title>Acme Tools</title>' +
    '<meta name="description" content="Tools for makers">' +
    '<meta property="og:site_name" content="Acme">' +
    '<meta property="og:image" content="/logo.png">' +
    '<meta name="theme-color" content="#ff5500">' +
    '<link rel="icon" href="/favicon.ico">' +
    '</head><body style="color:#123456"></body></html>';
  const brand = extractBrand(html, 'https://acme.example/');
  assert.equal(brand.name, 'Acme');
  assert.equal(brand.description, 'Tools for makers');
  assert.equal(brand.colors[0], '#ff5500');
  assert.ok(brand.logos.includes('https://acme.example/logo.png'));
  assert.ok(brand.logos.includes('https://acme.example/favicon.ico'));
});

test('desktop read, write, edit, glob and grep work on a temp tree', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'notes.txt');
    desktopWrite(file, 'alpha beta\nbeta gamma\n');
    assert.equal(desktopRead(file, { limit: 1 }).content, 'alpha beta');
    desktopEdit(file, 'gamma', 'delta');
    assert.equal(desktopRead(file).content, 'alpha beta\nbeta delta\n');
    assert.throws(() => desktopEdit(file, 'zzz', 'x'), /not found/);
    desktopWrite(join(dir, 'sub', 'deep.txt'), 'needle here');
    const globbed = desktopGlob('**/*.txt', { cwd: dir });
    assert.equal(globbed.length, 2);
    const hits = desktopGrep('needle', { path: dir });
    assert.equal(hits.length, 1);
    assert.match(hits[0].file, /deep\.txt$/);
    const literal = desktopGrep('beta', { path: file, literal: true });
    assert.equal(literal.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('todo and memory local stores persist to the state directory', () => {
  const dir = tempDir();
  const previous = process.env.SUPERBOT_TOOLS_STATE;
  process.env.SUPERBOT_TOOLS_STATE = dir;
  try {
    const list = todoWrite(['first step', 'second step']);
    assert.equal(list.length, 2);
    assert.equal(todoRead()[1].text, 'second step');
    memoryWrite([{ id: 1, text: 'likes tea' }]);
    assert.equal(memoryRead()[0].text, 'likes tea');
  } finally {
    process.env.SUPERBOT_TOOLS_STATE = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('git store ingests, lists, reads, searches and forgets a local repo', () => {
  const source = tempDir();
  const cache = tempDir();
  const previous = process.env.SUPERBOT_TOOLS_CACHE;
  process.env.SUPERBOT_TOOLS_CACHE = cache;
  try {
    mkdirSync(join(source, 'lib'));
    writeFileSync(join(source, 'lib', 'hello.js'), 'export const greeting = "hello world";\n');
    const git = (...args) => execFileSync('git', ['-C', source, '-c', 'user.email=t@example.com', '-c', 'user.name=T', ...args], { encoding: 'utf8' });
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    const ingested = gitIngest(source, { name: 'tiny-repo' });
    assert.equal(ingested.name, 'tiny-repo');
    assert.ok(existsSync(join(cache, 'tiny-repo', '.git')));
    assert.ok(gitRepos().some((r) => r.name === 'tiny-repo'));
    assert.match(gitRead('tiny-repo', 'lib/hello.js'), /hello world/);
    const hits = gitSearch('tiny-repo', 'greeting');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].file, 'lib/hello.js');
    assert.ok(gitSearch('tiny-repo', 'greeting', { literal: true }).length === 1);
    gitForget('tiny-repo');
    assert.ok(!gitRepos().some((r) => r.name === 'tiny-repo'));
  } finally {
    process.env.SUPERBOT_TOOLS_CACHE = previous;
    rmSync(source, { recursive: true, force: true });
    rmSync(cache, { recursive: true, force: true });
  }
});
