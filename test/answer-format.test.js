'use strict';
// Formatted answers (markdown.js, activity-fold.js): the weather card from an exyle-card block, its
// fallbacks and hostile JSON, source chips, and the one line a finished answer's Activity folds into.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function renderer() {
  const window = {};
  const context = vm.createContext({ window });
  for (const name of ['highlight.js', 'markdown.js', 'activity-fold.js']) {
    const file = path.join(__dirname, '..', 'src', 'renderer', name);
    vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  }
  return window;
}
const { renderMarkdown: md, exyleFold: fold } = renderer();
const card = (data, tail = '\n```') => `\`\`\`exyle-card\n${typeof data === 'string' ? data : JSON.stringify(data)}${tail}`;
const DENVER = {
  type: 'weather',
  place: 'Denver',
  region: 'CO, US',
  now: { temp: 52, unit: 'F', condition: 'Partly cloudy', feels: 50, humidity: 92, wind: '5 mph' },
  days: [
    { name: 'Thu', high: 72, low: 37, condition: 'Sunny' },
    { name: 'Fri', high: 65, low: 35, condition: 'Showers' },
    { name: 'Sat', high: 58, low: 30, condition: 'Snow' },
    { name: 'Sun', high: 61, low: 33, condition: 'Thunderstorms' },
    { name: 'Mon', high: 60, low: 34, condition: 'Fog' },
  ],
  source: { name: 'weather.gov', url: 'https://forecast.weather.gov/MapClick.php?lat=39.74&lon=-104.99' },
};
const count = (html, re) => (html.match(re) || []).length;
/**
 * Every tag and attribute in some html must be one the renderer makes, with each value quoted (a value cannot hold
 * a quote: text is escaped), and nothing else may look like markup.
 */
const TAGS = new Set(['div', 'span', 'strong', 'em', 'ol', 'li', 'svg', 'path', 'circle', 'title', 'a', 'p', 'br', 'button', 'pre', 'code']);
const ATTRS = new Set(['class', 'role', 'aria-label', 'aria-hidden', 'viewBox', 'd', 'cx', 'cy', 'r', 'href', 'target', 'rel', 'title', 'type', 'data-copy-code']);
function onlyOurMarkup(html) {
  const rest = html.replace(/<([a-zA-Z][\w-]*)((?:\s+[\w-]+(?:="[^"<>]*")?)*)\s*\/?>|<\/([a-zA-Z][\w-]*)>/g, (_, tag, attrs, close) => {
    assert.ok(TAGS.has(tag || close), `tag ${tag || close}`);
    for (const a of (attrs || '').matchAll(/([\w-]+)(?:="[^"]*")?/g)) assert.ok(ATTRS.has(a[1]), `attribute ${a[1]}`);
    if (/href="/.test(attrs || '')) assert.match(attrs, /href="https?:\/\//, 'links are http(s)');
    return '';
  });
  assert.doesNotMatch(rest, /[<>"]/, 'nothing else looks like markup');
}
/** The text a person reads: tags dropped, entities back to characters. */
const text = (html) => html.replace(/<title>[^<]*<\/title>/g, '').replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

test('a weather block renders as a card: place, now, feels, humidity, wind, day tiles and the source', () => {
  const html = md(card(DENVER));
  onlyOurMarkup(html);
  assert.match(html, /^<div class="wx" role="group" aria-label="Weather: Denver, CO, US">/);
  assert.doesNotMatch(html, /codeblock|exyle-card|&quot;type/);
  assert.match(html, /<strong>Denver<\/strong><span>CO, US<\/span>/);
  assert.match(html, /<span class="wx-temp">52<span class="wx-unit">°F<\/span><\/span>/);
  assert.match(html, /<span class="wx-cond">Partly cloudy<\/span>/);
  assert.match(html, /<span class="wx-meta">Feels 50° · Humidity 92% · Wind 5 mph<\/span>/);
  assert.equal(count(html, /<li class="wx-day">/g), 5);
  assert.match(html, /<span class="wx-dname">Thu<\/span><svg class="wx-ico" viewBox="0 0 24 24" role="img" aria-label="Sunny"><title>Sunny<\/title>/);
  assert.match(html, /<span class="sr-only">High <\/span>72°<\/span><span class="wx-lo"><span class="sr-only">Low <\/span>37°/);
  // Each condition gets its own drawing, made here: no pictures, no addresses, no inline styles.
  for (const part of ['wx-sun', 'wx-fill', 'wx-drop', 'wx-flake', 'wx-bolt', 'wx-mist']) assert.match(html, new RegExp(`class="${part}"`), part);
  assert.doesNotMatch(html, /<img|<image|xlink|url\(|style=|<script/i);
  // The source is a chip that opens the way every answer link does.
  assert.match(html, /<a class="src" href="https:\/\/forecast\.weather\.gov\/MapClick\.php\?lat=39\.74&amp;lon=-104\.99" target="_blank" rel="noopener noreferrer"/);
  assert.match(html, /<span class="src-name">weather\.gov<\/span>/);
  assert.equal(text(html).includes('{'), false, 'no raw JSON');
});

test('a card shows what it has: every field is optional, but an empty one stays code', () => {
  const small = md(card({ type: 'weather', now: { temp: 18, unit: 'C' } }));
  assert.match(small, /class="wx"/);
  assert.match(small, /<strong>Weather<\/strong>/);
  assert.match(small, /<span class="wx-temp">18<span class="wx-unit">°C<\/span>/);
  assert.doesNotMatch(small, /wx-days|wx-meta|class="src"/);
  const daysOnly = md(card({ type: 'Weather', place: 'Lompoc', days: [{ name: 'Today', high: '68', low: 49.6 }] }));
  assert.match(daysOnly, /class="wx"/, 'type in any case, numbers as plain number strings');
  assert.match(daysOnly, /68°/);
  assert.match(daysOnly, /50°/);
  assert.doesNotMatch(daysOnly, /wx-now/);
  // Nothing to show at all: the block stays as the code it is.
  assert.match(md(card({ type: 'weather', place: 'Denver' })), /class="codeblock"/);
});

test('bad JSON, another type, or not an object falls back to the plain code block', () => {
  for (const body of ['{"type":"weather","place":"Denver",}', '{"type":"stocks","symbol":"ACME"}', '[{"type":"weather"}]', '"weather"', 'null', '42', '{"type":["weather"]}', 'not json at all']) {
    const html = md(card(body));
    assert.match(html, /class="codeblock"/, body);
    assert.doesNotMatch(html, /class="wx"|card-wait/, body);
  }
  // The code block still escapes what it shows.
  assert.match(md(card('{"type":"x","a":"<script>alert(1)</script>"}')), /&lt;script&gt;|&lt;<span class="hl-tag">/);
  assert.doesNotMatch(md(card('{"type":"x","a":"<script>alert(1)</script>"}')), /<script>/);
});

test('hostile JSON: markup is escaped, links must be http(s), numbers must be numbers, long text is cut', () => {
  const evil = {
    type: 'weather',
    place: '<script>alert(1)</script>',
    region: '"><img src=x onerror=alert(1)>',
    now: { temp: 'hot', unit: '<b>F</b>', condition: '<svg onload=alert(1)>', feels: { valueOf: 1 }, humidity: 150, wind: ['5 mph'] },
    days: [null, 5, 'Thu', { name: '<i>Fri</i>', high: '1e3', low: true, condition: 'Sunny" onmouseover="x' }, { name: { a: 1 }, high: 1e308 }],
    source: { name: '<b>weather.gov</b>', url: 'javascript:alert(1)' },
  };
  const html = md(card(evil));
  assert.match(html, /class="wx"/);
  onlyOurMarkup(html);
  assert.doesNotMatch(html, /<script|<img|<svg onload|<b>|<i>|javascript:/i);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /class="wx-temps?"|Feels|Humidity|Wind/, 'wrong types are left out');
  assert.equal(count(html, /<li class="wx-day">/g), 1, 'only the one real day');
  assert.doesNotMatch(html, /1000°|1e3/);
  assert.match(html, /<span class="src-plain">&lt;b&gt;weather\.gov&lt;\/b&gt;<\/span>/, 'a source without a web address is plain text');
  assert.doesNotMatch(html, /class="src"/);

  for (const url of ['data:text/html,<script>alert(1)</script>', 'https://ok.example/"onmouseover="alert(1)', 'https://ok.example/ space', 'https://ok.example/<x>', 'file:///C:/Windows/win.ini', '//weather.gov/x', ' https://weather.gov/x']) {
    const h = md(card({ ...DENVER, source: { name: 'weather.gov', url } }));
    assert.doesNotMatch(h, /<a /, url);
    onlyOurMarkup(h);
    assert.doesNotMatch(h, /onmouseover="|<script|data:text/, url);
  }
  // A link name that claims another site: the chip names where the link really goes.
  const claim = md(card({ ...DENVER, source: { name: 'weather.gov', url: 'https://weather.gov@evil.example/x' } }));
  assert.match(claim, /<span class="src-name">evil\.example<\/span>/);

  // Long text is cut, and a block bigger than a card can be is shown as code.
  const long = md(card({ ...DENVER, place: 'D'.repeat(5000), now: { ...DENVER.now, condition: 'x'.repeat(5000) } }));
  assert.match(long, new RegExp(`<strong>${'D'.repeat(59)}…</strong>`));
  assert.ok(long.length < 12000, `cut short (${long.length})`);
  const huge = md(card({ ...DENVER, region: 'R'.repeat(30000) }));
  assert.match(huge, /class="codeblock"/);
  assert.doesNotMatch(huge, /class="wx"/);
  // Prototype keys are plain data.
  assert.doesNotMatch(md(card('{"type":"weather","__proto__":{"now":{"temp":99}},"days":[{"name":"Thu","high":70}]}')), /99/);
  // Out of range and odd numbers are left out; a whole number never shows as "-0".
  const odd = md(card({ type: 'weather', now: { temp: -0.4, feels: 900, humidity: -3 }, days: [{ name: 'Thu', high: 151, low: -151 }] }));
  assert.match(odd, /wx-temp">0</);
  assert.doesNotMatch(odd, /-0|900|151|Humidity/);
});

test('while an answer streams, a card that is not closed shows a short note, never raw JSON', () => {
  const streaming = md(`**Denver today: sunny.**\n\n${card('{"type":"weather","place":"Denver","now":{"temp":5', '')}`);
  assert.match(streaming, /<div class="card-wait" role="status"><span class="spinner" aria-hidden="true"><\/span><span>Getting the forecast…<\/span><\/div>/);
  assert.doesNotMatch(streaming, /codeblock|&quot;|"temp"|Denver","now/);
  assert.match(md(card('{"type":"stocks","sym', '')), /Getting the details…/);
  assert.match(md(card('', '')), /Getting the forecast…/, 'just opened');
  // A complete object shows as the card even before the fence closes.
  assert.match(md(card(DENVER, '')), /class="wx"/);
  // Once the answer is done, an unclosed block that is no card is shown as the code it is.
  const done = md(card('{"type":"weather","place":"Den', ''), { done: true });
  assert.match(done, /class="codeblock"/);
  assert.doesNotMatch(done, /card-wait/);
  assert.match(md(card(DENVER, ''), { done: true }), /class="wx"/);
});

test('thinking and the person\'s own words never turn into cards or chips', () => {
  const plain = md(`${card(DENVER)}\n\n[weather.gov](https://forecast.weather.gov/x)`, { cards: false, chips: false });
  assert.match(plain, /class="codeblock"/);
  assert.match(plain, /class="codelang">exyle-card</);
  assert.doesNotMatch(plain, /class="wx"|class="src"/);
  assert.match(plain, /<a href="https:\/\/forecast\.weather\.gov\/x" target="_blank" rel="noopener noreferrer">weather\.gov<\/a>/);
  // Options do not linger into the next render.
  assert.match(md(card(DENVER)), /class="wx"/);
});

test('a link whose text names its site is a source chip; ordinary links stay links', () => {
  const lead = md('**Denver today: partly cloudy, high 72°F.** [weather.gov](https://forecast.weather.gov/x?a=1&b=2)');
  assert.match(lead, /^<p><strong>Denver today: partly cloudy, high 72°F\.<\/strong> <a class="src" href="https:\/\/forecast\.weather\.gov\/x\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer" title="https:\/\/forecast\.weather\.gov\/x\?a=1&amp;b=2"><span class="src-mark t\d" aria-hidden="true">W<\/span><span class="src-name">weather\.gov<\/span><\/a><\/p>$/);
  // The site's own name, anywhere in the answer.
  assert.match(md('More at [AccuWeather](https://www.accuweather.com/en/us/denver) today.'), /<span class="src-mark t\d" aria-hidden="true">A<\/span><span class="src-name">accuweather\.com<\/span>/);
  assert.match(md('See [The Verge](https://www.theverge.com/x).'), /src-name">theverge\.com</);
  assert.match(md('Per [BBC](https://www.bbc.co.uk/news/x).'), /src-name">bbc\.co\.uk</);
  assert.match(md('Read [en.wikipedia.org](https://en.wikipedia.org/wiki/Denver).'), /src-name">en\.wikipedia\.org</);
  // Words that are not the site's name, a file name, a domain the link does not go to: plain links.
  for (const s of ['Read [the full forecast](https://forecast.weather.gov/x) for more.', 'Open [package.json](https://github.com/a/b/blob/main/package.json).',
    'Try [weather.gov](https://evil.example/x).', 'Try [weather.gov](https://weather.gov@evil.example/x).', 'Go to [Denver](http://192.168.1.10/x).', 'See [münchen.de](https://münchen.de/x).']) {
    const h = md(s);
    assert.doesNotMatch(h, /class="src"/, s);
    assert.match(h, /<a href="http/, s);
  }
  // Hostile link text stays text.
  const hostile = md('[<img src=x onerror=alert(1)>weather.gov](https://weather.gov/x) [`weather.gov`](https://weather.gov/y)');
  assert.doesNotMatch(hostile, /<img/);
  onlyOurMarkup(hostile);
  assert.match(hostile, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('links right after the opening line, or on a Sources line, are chips whatever their words', () => {
  const same = md('**Denver today: sunny.** [National Weather Service](https://forecast.weather.gov/x)');
  assert.match(same, /<span class="src-name">forecast\.weather\.gov<\/span>/);
  assert.match(same, /title="National Weather Service: https:\/\/forecast\.weather\.gov\/x"/);
  const next = md('**Denver today: sunny.**\n\n[NWS](https://forecast.weather.gov/x) · [Weather Underground](https://www.wunderground.com/y)\n\nMore detail [here](https://example.com/z).');
  assert.equal(count(next, /class="src"/g), 2);
  assert.match(next, /<a href="https:\/\/example\.com\/z" target="_blank" rel="noopener noreferrer">here<\/a>/, 'later links stay links');
  const sameParagraph = md('**Denver today: sunny.**\nA cool start, then dry.\n[NWS](https://forecast.weather.gov/x)');
  assert.match(sameParagraph, /class="src"/);
  // A sources line anywhere; and the chip always names the link's real host.
  assert.equal(count(md('Answer.\n\nSources: [NWS](https://forecast.weather.gov/x), [Reuters wire](https://www.reuters.com/z)'), /class="src"/g), 2);
  assert.match(md('**A.** [weather.gov](https://weather.gov@evil.example/x)'), /src-name">evil\.example</);
  // No bold opening line, or more than links on the line: plain links.
  assert.doesNotMatch(md('Here are the docs:\n\n[Installation guide](https://docs.example.com/install)'), /class="src"/);
  assert.doesNotMatch(md('**Denver today: sunny.** See [the full forecast discussion](https://forecast.weather.gov/x) for details.'), /class="src"/);
  assert.doesNotMatch(md('**A.** [a sentence that is far too long to be the name of any site](https://example.com/)'), /class="src"/);
  // An opening line is split at its bold answer only when nothing but links follows: anything else renders as before.
  assert.equal(md('**Use `a**b`** now'), '<p><strong>Use <code>a**b</code></strong> now</p>');
  assert.equal(md('**Use `a**b`** [x](https://x.com/)'), '<p><strong>Use <code>a**b</code></strong> <a href="https://x.com/" target="_blank" rel="noopener noreferrer">x</a></p>');
});

test('a long line with a link where sources go is checked in time that grows with its length, not its square', () => {
  // Every streamed frame draws the answer again: 64,000 spaces took about 2 s a frame when the check backtracked.
  const gap = ' '.repeat(64000);
  for (const answer of [`**A.** [a](https://a.com/)${gap}x`, `**A.**\n\n[a](https://a.com/)${gap}x`, `**A.**\n\n[a](https://a.com/) ${'· '.repeat(32000)}x`]) {
    const started = Date.now();
    const html = md(answer);
    assert.ok(Date.now() - started < 500, `took ${Date.now() - started} ms`);
    assert.match(html, /<a href="https:\/\/a\.com\/" target="_blank" rel="noopener noreferrer">a<\/a>/, 'more than links: a plain link');
  }
  // A label between the separators still makes a sources line.
  assert.equal(count(md('**A.**\n\n[NWS](https://weather.gov/x) · Sources: [AW](https://www.accuweather.com/y)'), /class="src"/g), 2);
});

test('a finished answer\'s Activity folds into one line counted from its steps', () => {
  const done = (tool, extra = {}) => ({ type: 'tool', tool, state: { status: 'completed', ...extra } });
  const think = (ms, words = 'Looking it up') => ({ type: 'reasoning', text: words, time: { start: 1000, end: 1000 + ms } });
  assert.equal(fold.summary([think(8200), done('search_web'), done('search_web'), done('webfetch'), done('webfetch'), done('webfetch')]), 'Thought 8 s · Searched 2 sites · Read 3 pages');
  assert.equal(fold.summary([done('search_web'), done('webfetch')]), 'Searched 1 site · Read 1 page');
  // Thinking: summed, rounded, at least a second; minutes past a minute; no time known; no words, not counted.
  assert.equal(fold.summary([think(3000), think(4600)]), 'Thought 8 s');
  assert.equal(fold.summary([think(200)]), 'Thought 1 s');
  assert.equal(fold.summary([think(75_000)]), 'Thought 1 min 15 s');
  assert.equal(fold.summary([think(120_000)]), 'Thought 2 min');
  assert.equal(fold.summary([{ type: 'reasoning', text: 'x' }]), 'Thought');
  assert.equal(fold.summary([think(5000, '  '), done('bash')]), 'Ran 1 command');
  // Code work: files read, files edited (each file once), commands, searches through files.
  assert.equal(fold.summary([done('read'), done('read'), done('read'), done('edit', { input: { filePath: 'a.js' } }), done('edit', { input: { filePath: 'a.js' } }),
    done('write', { input: { filePath: 'b.js' } }), done('apply_patch'), done('bash'), done('bash'), done('grep'), done('glob')]),
  'Read 3 files · Edited 3 files · Ran 2 commands · 2 file searches');
  assert.equal(fold.summary([done('web_browser_navigate'), done('web_browser_snapshot'), done('computer_click'), done('todowrite'), done('task')]),
    '2 browser steps · 1 app step · 2 other steps');
  // Only what finished is told as done.
  assert.equal(fold.summary([done('search_web'), { type: 'tool', tool: 'webfetch', state: { status: 'error', error: 'timeout' } },
    { type: 'tool', tool: 'bash', state: { status: 'error', error: 'The user rejected permission to use this specific tool call.' } },
    { type: 'tool', tool: 'bash', state: { status: 'running' } }]), 'Searched 1 site · 1 failed · 1 declined · 1 stopped');
  assert.equal(fold.summary([]), 'Activity');
  assert.equal(fold.summary([null, 'x', { type: 'text', text: 'hi' }]), 'Activity');
});

test('nothing an answer shows is styled inline or says "credit"', () => {
  const samples = [md(card(DENVER)), md(card('{"type":"weather"', '')), md('**A.** [weather.gov](https://weather.gov/)'), fold.summary([{ type: 'tool', tool: 'x', state: { status: 'completed' } }])];
  for (const html of samples) {
    assert.doesNotMatch(html, /style=|<style|<script/i);
    assert.doesNotMatch(text(html), /credit|\u2014/i);
  }
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'answer.css'), 'utf8');
  assert.doesNotMatch(css, /url\(|@import|https?:/, 'the card loads nothing from outside');
});
