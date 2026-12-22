import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHtml, find, rawText, decodeEntities } from '../src/scrape/dom.mjs';
import { readPage } from '../src/scrape/readable.mjs';

const BASE = 'https://site.example/docs/page';
const md = (body, o) => readPage(`<html><body>${body}</body></html>`, BASE, o).markdown;
const words = (n) => 'Plain words that make a sentence. '.repeat(n);

test('parser: unclosed and misnested tags, attributes, comments and raw text', () => {
  const root = parseHtml('<ul><li>One<li>Two</ul><p>A<p>B<div data-x=\'a>b\' class=c>In</div><!-- <p>no</p> --><script>if (a < b) "</p>"</script>');
  const ul = find(root, (e) => e.tag === 'ul');
  assert.deepEqual(ul.children.map((c) => rawText(c)), ['One', 'Two']);
  assert.equal(find(root, (e) => e.attrs.class === 'c').attrs['data-x'], 'a>b');
  assert.equal(rawText(find(root, (e) => e.tag === 'script')), 'if (a < b) "</p>"');
  assert.ok(!rawText(root).includes('<p>no'));
});

test('parser: text after </body>, a stray <head> and very deep nesting do no harm', () => {
  const out = readPage('<html><body><div class="menu"><li><head></head><a href="/a">Menu</a></li></div></body></html><p>' + words(20) + '</p>', BASE);
  assert.match(out.text, /Plain words that make a sentence/);
  assert.match(readPage('<div>'.repeat(20000) + 'deep text' + '</div>'.repeat(20000), BASE).text, /deep text/);
});

test('entities: named, numeric, Windows-1252 and unknown', () => {
  assert.equal(decodeEntities('&eacute;&#233;&#xE9; &#150; &amp;lt; &nope; AT&T &copy 2026'), 'ééé – &lt; &nope; AT&T © 2026');
});

test('Markdown: headings, emphasis, links, lists, quotes and code', () => {
  const out = md(`<main><h1>Title</h1><p>Some <b>bold</b> and <em>soft</em> text with <a href="../x?a=1">a link</a>.</p>
    <ul><li>One<ul><li>Inner</li></ul></li><li>Two</li></ul><ol start="3"><li>Three</li></ol>
    <blockquote><p>Said so.</p></blockquote><pre><code class="language-js">const a = 1;\n  b();</code></pre><p>Run <code>npm test</code>.</p></main>`);
  assert.match(out, /^# Title\n\nSome \*\*bold\*\* and \*soft\* text with \[a link\]\(https:\/\/site\.example\/x\?a=1\)\./);
  assert.match(out, /- One\n {2}- Inner\n- Two/);
  assert.match(out, /3\. Three/);
  assert.match(out, /> Said so\./);
  assert.match(out, /```js\nconst a = 1;\n {2}b\(\);\n```/);
  assert.match(out, /Run `npm test`\./);
});

test('Markdown: data tables become tables, layout tables become text', () => {
  const data = md('<table><tr><th>Size</th><th>Price</th></tr><tr><td>S | M</td><td>$5</td></tr></table>');
  assert.equal(data, '| Size | Price |\n| --- | --- |\n| S \\| M | $5 |');
  const layout = md('<table><tr><td><h2>News</h2><p>Hello there</p></td></tr></table>');
  assert.equal(layout, '## News\n\nHello there');
});

test('a label and its value side by side are kept apart, letters of one word are not', () => {
  assert.match(md('<p><span>Color</span><span>Red</span></p>'), /Color Red/);
  assert.match(md('<p><span>O</span>nce</p>'), /Once/);
});

test('page furniture is dropped, and kept when it is really the content', () => {
  const page = `<div class="site-menu"><a href="/a">Alpha</a></div><div id="cookieConsentBanner">We use cookies <button>Accept</button></div>
    <div class="content"><h1>Story</h1><p>${words(20)}</p><aside class="related-posts"><a href="/b">Other story</a></aside></div><footer>Copyright line</footer>`;
  const out = md(page);
  assert.match(out, /# Story/);
  for (const gone of ['Alpha', 'We use cookies', 'Other story', 'Copyright line']) assert.ok(!out.includes(gone), gone);
  assert.ok(md(page, { raw: true }).includes('Alpha'));
  assert.match(md(`<div class="sidebar-layout"><p>${words(30)}</p></div><p>Tail</p>`), /Plain words/);
});

test('a container that also holds a cookie notice is not dropped with it', () => {
  const out = md(`<div id="container"><h1>Court rejects claim</h1><p>${words(8)}</p><p>We use cookies. Read our cookie policy. <button>Accept</button></p></div><p>${words(12)}</p>`);
  assert.match(out, /Court rejects claim/);
});

test('ordinary parts are not taken for a cookie notice by their class names or by a script inside them', () => {
  const out = md(`<main><h1>Healthy weight</h1><div class="cmp-text__paragraph"><p>Adobe sites call every part "cmp".</p></div>
    <div><style>.cookie{}.cookie-ok{}</style><script>cookie();cookie()</script><label>Reason for the refund</label><button>Accept</button></div><p>${words(12)}</p></main>`);
  assert.match(out, /Adobe sites call every part/);
  assert.match(out, /Reason for the refund/);
});

test('a page that shows only its menus counts as having no prose', () => {
  const links = Array.from({ length: 40 }, (_, i) => `<div><a href="/${i}">Menu entry number ${i}</a></div>`).join('');
  const page = readPage(`<html><body>${links}<script src="/a.js"></script></body></html>`, BASE);
  assert.ok(page.size > 400 && page.prose < 20, `${page.size} ${page.prose}`);
});

test('notes inside an article stay, link sidebars go', () => {
  const out = md(`<article><h1>Guide</h1><p>${words(15)}</p><aside class="note"><p>You need an account before you start this step.</p></aside><aside><a href="/1">First link</a> <a href="/2">Second link</a></aside></article>`);
  assert.match(out, /You need an account/);
  assert.ok(!out.includes('First link'));
});

test('text React sends late is read where it belongs', () => {
  const out = md(`<main><h1>Fund</h1><template id="B:1"></template><p>After the late part. ${words(8)}</p></main><div hidden id="S:1"><p>Late facts about the fund.</p></div>`);
  assert.ok(out.indexOf('Late facts') > out.indexOf('# Fund') && out.indexOf('Late facts') < out.indexOf('After the late part'));
});

test('a page that hides everything until its script runs is still read', () => {
  assert.match(md(`<div style="display:none"><h1>Shown by script</h1><p>${words(30)}</p></div><p>Loading</p>`), /Shown by script/);
});

test('an app shell is reported, and the text in its data is read', () => {
  const shell = readPage('<html><body><div id="root"></div><script src="/app.js"></script></body></html>', BASE);
  assert.equal(shell.needsScript, true);
  const story = 'The mayor opened the bridge on Monday after three years of work. '.repeat(10);
  const next = readPage(`<html><body><div id="__next"></div><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { a: { body: `<p>${story}</p>`, css: 'a{color:red}' } } })}</script></body></html>`, BASE);
  assert.equal(next.from, 'data');
  assert.match(next.markdown, /The mayor opened the bridge/);
  assert.ok(!next.markdown.includes('color:red'));
  const ld = readPage(`<html><body><p>Subscribe</p><script type="application/ld+json">${JSON.stringify({ '@graph': [{ '@type': 'NewsArticle', headline: 'Bridge opens', articleBody: story, datePublished: '2026-01-02', author: { name: 'A. Writer' } }] })}</script></body></html>`, BASE);
  assert.match(ld.markdown, /# Bridge opens\n\nThe mayor/);
  assert.deepEqual([ld.meta.published, ld.meta.author], ['2026-01-02', 'A. Writer']);
});

test('a page is never stripped down to nothing: its side parts, then its menus, are taken back', () => {
  const side = `<div class="page"><p>Education</p><aside class="sidebar"><ul>${['Japanese classes', 'Courses for undergraduate students', 'Pre-sessional intensive training', 'Study support'].map((x) => `<li><a href="/x">${x}</a><p>How to join, with dates and rooms.</p></li>`).join('')}</ul></aside></div>`;
  assert.match(md(side), /Pre-sessional intensive training/);
  const menus = `<nav>${Array.from({ length: 30 }, (_, i) => `<a href="/${i}">Match number ${i}</a>`).join(' ')}</nav>`;
  assert.match(md(menus), /Match number 7/);
  // With an article there, the same parts stay out.
  assert.doesNotMatch(md(`${side}${menus}<article><h1>Real text</h1><p>${words(40)}</p></article>`), /Match number 7|Pre-sessional/);
});

test('an article the page only sends as data is put under its headline, once', () => {
  const story = Array.from({ length: 60 }, (_, i) => `sentence${i} about subject${i} written plainly`).join('. ');
  const ld = `<script type="application/ld+json">${JSON.stringify({ '@type': 'NewsArticle', headline: 'Law panel', articleBody: story })}</script>`;
  const around = `<div><h1>Law panel</h1><p>April 20, 2012</p><p>${'Trending elsewhere today. '.repeat(30)}</p></div>`;
  const out = md(ld + around);
  assert.ok(out.indexOf('# Law panel') < out.indexOf('sentence5 about') && out.indexOf('sentence5 about') < out.indexOf('April 20, 2012'), out.slice(0, 200));
  const shown = md(`${ld}<div><h1>Law panel</h1><p>${story}</p></div>`);
  assert.equal(shown.split('sentence5 about').length, 2, 'text that is on the page is not repeated');
});

test('paragraphs stay when only the name of their box sounds like page furniture', () => {
  const main = `<div class="intro"><h1>Payments</h1><p>${words(30)}</p></div>`;
  assert.match(md(`${main}<div class="section interactive-dropdown-section"><p>Opened answer. ${words(12)}</p></div>`), /Opened answer/);
  assert.match(md(`${main}<div class="copyright-notice"><p>Legal notice. ${words(12)}</p></div>`), /Legal notice/);
  // Links, short lines, a real footer and boxes that are never the text still go.
  const links = Array.from({ length: 40 }, (_, i) => `<a href="/${i}">Product group ${i}</a>`).join(' ');
  assert.doesNotMatch(md(`${main}<div class="dropdown">${links}</div>`), /Product group/);
  assert.doesNotMatch(md(`${main}<div class="copyright">Copyright 2026 Somebody</div>`), /Somebody/);
  assert.doesNotMatch(md(`${main}<footer class="footer"><p>About the firm. ${words(4)}</p></footer>`), /About the firm/);
  assert.doesNotMatch(md(`${main}<div class="newsletter"><p>Sign up today. ${words(12)}</p></div>`), /Sign up today/);
});

test('no space is put between words that are written without one', () => {
  assert.equal(readPage('<p><a href="/a">军用</a><a href="/b">无人机</a><span>是由遥控</span><b>设备</b></p>').text, '军用无人机是由遥控设备');
  assert.match(md('<p><a href="/a">軍用</a><a href="/b">無人機</a></p>'), /\[軍用\]\([^)]*\)\[無人機\]/);
  assert.equal(readPage('<p><span>Price</span><b>Free</b></p>').text, 'Price Free');
  assert.equal(readPage('<p><span>价格</span><b>Free</b></p>').text, '价格 Free');
});

test('formulas are read once, as TeX', () => {
  const out = md('<p>Energy is <span class="katex"><span class="katex-mathml"><math><semantics><mrow><mi>E</mi></mrow><annotation encoding="application/x-tex">E=mc^2</annotation></semantics></math></span><span class="katex-html" aria-hidden="true">E=mc2</span></span>.</p>');
  assert.equal(out, 'Energy is $E=mc^2$.');
});

test('a large page is read in one pass', () => {
  // Every row differs: the same block twice in a row is read once.
  const big = '<main>' + Array.from({ length: 20000 }, (_, i) => `<div class="row"><p>Row ${i}. ${words(3)}<a href="/a">x</a></p></div>`).join('') + '</main>';
  const t = performance.now();
  assert.ok(readPage(big, BASE).size > 1e6);
  assert.ok(performance.now() - t < 5000, 'took ' + Math.round(performance.now() - t) + 'ms');
});
