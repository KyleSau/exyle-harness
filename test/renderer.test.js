'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function renderer() {
  const window = {};
  const context = vm.createContext({ window });
  for (const name of ['highlight.js', 'markdown.js']) {
    const file = path.join(__dirname, '..', 'src', 'renderer', name);
    vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  }
  return window;
}

test('an allowance is counted in tokens as the website counts it, at what this app pays', () => {
  const window = {};
  const file = path.join(__dirname, '..', 'src', 'renderer', 'tokens.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), vm.createContext({ window }), { filename: file });
  const t = window.exyleTokens;
  const me = { message_credits: 3, message_tokens: 3100, factor: 5 };
  // Plus is 72,600 credits a month: 75M tokens in the chat and 15M through the API, as the pricing page says.
  assert.equal(t.left(72600, me), 15004000);
  assert.equal(t.short(t.left(72600, me)), '15M');
  assert.equal(t.short(t.left(72600, { ...me, factor: 1 })), '75M');
  assert.equal(t.short(t.left(387300, me)), '80M', 'Pro');
  assert.equal(t.short(t.left(774300, me)), '160M', 'Max');
  // Free's 15 credits a day are one typical message from the app, and nothing is ever rounded up.
  assert.equal(t.short(t.left(15, me)), '3,100');
  assert.equal(t.left(14, me), 0);
  assert.equal(t.left(-5, me), 0);
  // A server that says nothing about the rate: counted at the smaller number.
  assert.equal(t.left(72600, {}), 15004000);
  assert.equal(t.left(72600, null), 15004000);
  // What a task used: the engine reckons it at the chat's list price, and the answer is the same at either rate,
  // so a task that cost two typical messages takes two typical messages off the number in the title bar.
  assert.equal(t.used(6, me), 6200);
  assert.equal(t.used(6, { ...me, factor: 1 }), 6200);
  assert.equal(t.left(72600, me) - t.left(72600 - 6 * 5, me), 6200);
  assert.equal(t.used(0.04, me), 0, 'too little to show');
  assert.equal(t.short(1234567), '1.2M');
  assert.equal(t.short(1999999999), '1.9B');
  assert.equal(t.short(15999), '15,000');
  assert.deepEqual([t.low(179, me), t.low(180, me)], [true, false], 'low under a dozen typical messages');
  assert.deepEqual([t.countsMore(me), t.countsMore({ ...me, factor: 1 })], [true, false]);
});

test('a file in the working folder is named from the folder down, and any other file in full', () => {
  const window = {};
  const file = path.join(__dirname, '..', 'src', 'renderer', 'paths.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), vm.createContext({ window }), { filename: file });
  const { inFolder } = window.exylePaths;
  // Windows: either slash, any case, with or without a slash at the folder's end.
  assert.equal(inFolder('C:\\Users\\kay\\Sites\\Alpine\\pages\\welcome.html', 'C:\\Users\\kay\\Sites\\Alpine'), 'pages\\welcome.html');
  assert.equal(inFolder('c:/users/kay/sites/alpine/pages/welcome.html', 'C:\\Users\\kay\\Sites\\Alpine\\'), 'pages/welcome.html');
  // A folder whose name only starts the same is another folder, and the folder itself is not a file in it.
  assert.equal(inFolder('C:\\Users\\kay\\Sites\\Alpine2\\index.html', 'C:\\Users\\kay\\Sites\\Alpine'), 'C:\\Users\\kay\\Sites\\Alpine2\\index.html');
  assert.equal(inFolder('C:\\Users\\kay\\Sites\\Alpine', 'C:\\Users\\kay\\Sites\\Alpine'), 'C:\\Users\\kay\\Sites\\Alpine');
  // Outside the folder: in full, so it is plain to see.
  assert.equal(inFolder('C:\\Windows\\System32\\drivers\\etc\\hosts', 'C:\\Users\\kay\\Sites\\Alpine'), 'C:\\Windows\\System32\\drivers\\etc\\hosts');
  // macOS and Linux: case counts there.
  assert.equal(inFolder('/home/kay/sites/alpine/pages/welcome.html', '/home/kay/sites/alpine'), 'pages/welcome.html');
  assert.equal(inFolder('/home/kay/sites/Alpine/pages/welcome.html', '/home/kay/sites/alpine'), '/home/kay/sites/Alpine/pages/welcome.html');
  assert.equal(inFolder('/etc/hosts', '/home/kay/sites/alpine/'), '/etc/hosts');
  // Something that is not a path, or no folder chosen yet: left as it is.
  assert.equal(inFolder('maps/*', 'C:\\Users\\kay\\Sites\\Alpine'), 'maps/*');
  assert.equal(inFolder('npm test', '/home/kay/sites/alpine'), 'npm test');
  assert.equal(inFolder('/etc/hosts', ''), '/etc/hosts');
  assert.equal(inFolder(undefined, '/home/kay'), '');
});

test('the window never says "credits" to a person', () => {
  const dir = path.join(__dirname, '..', 'src', 'renderer');
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8').replace(/<script[^>]*>[\s\S]*?<\/script>/g, '');
  // What a person can read in the page: text between tags, and titles, labels and placeholders.
  const said = [...html.matchAll(/>([^<>]+)</g)].map((m) => m[1]).concat([...html.matchAll(/(?:title|aria-label|placeholder|alt)="([^"]*)"/g)].map((m) => m[1]));
  assert.deepEqual(said.filter((s) => /credit/i.test(s)), []);
  // What the window's code writes into the page: the text inside its quoted strings and templates.
  const code = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
  // (code inside ${...} is not text)
  const written = [...code.matchAll(/(['`])((?:\\.|(?!\1)[^\\\n])*)\1/g)].map((m) => m[2].replace(/\$\{[^}]*\}/g, '')).filter((s) => /\bcredits?\b/i.test(s) && /\s/.test(s));
  assert.deepEqual(written, []);
  // And the text between tags in the page pieces it builds, which run over several lines.
  assert.deepEqual([...code.matchAll(/>([^<>\n]*)</g)].map((m) => m[1].replace(/\$\{[^}]*\}/g, '')).filter((s) => /credit/i.test(s)), []);
});

test('desktop Markdown renders labelled, highlighted code with a copy action', () => {
  const window = renderer();
  const html = window.renderMarkdown('```js\nconst message = "hello"; // note\n```');
  assert.match(html, /class="codeblock"/);
  assert.match(html, /class="codelang">js</);
  assert.match(html, /data-copy-code>Copy</);
  assert.match(html, /class="hl-kw">const</);
  assert.match(html, /class="hl-str">&quot;hello&quot;</);
  assert.match(html, /class="hl-com">\/\/ note</);
});

test('streaming an unfinished fence keeps the code and escapes markup', () => {
  const window = renderer();
  const html = window.renderMarkdown('```html\n<script>alert("x")</script>');
  assert.match(html, /class="codeblock"/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;<span class="hl-tag">script<\/span>&gt;/);
});

test('unknown languages fall back to escaped text rather than dropping code', () => {
  const window = renderer();
  const html = window.renderMarkdown('```madeup\n<tag> & text\n```');
  assert.match(html, /class="codelang">madeup</);
  assert.match(html, /&lt;tag&gt; &amp; text/);
  assert.doesNotMatch(html, /hl-/);
});

test('rich Markdown keeps tables, quotes and task lists safe', () => {
  const window = renderer();
  const html = window.renderMarkdown('| A | B |\n|---|---:|\n| <img src=x onerror=alert(1)> | 2 |\n\n> Quote\n\n- [x] Done');
  assert.match(html, /class="table-wrap"/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /<blockquote>/);
  assert.match(html, /class="task"/);
  assert.match(html, /checkbox" disabled checked/);
});
