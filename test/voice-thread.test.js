'use strict';
/** A voice call inside the conversation (src/renderer/voice-thread.js): turn order, live turns, the HTML of a call. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load() {
  const window = {};
  const context = vm.createContext({ window });
  for (const name of ['highlight.js', 'markdown.js', 'voice-thread.js']) {
    const file = path.join(__dirname, '..', 'src', 'renderer', name);
    vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  }
  return window;
}
const w = load();
const v = w.exyleVoiceThread;
const esc = w.escapeHtml;
const figure = (n) => `<figure class="media-card" data-media="${esc(n)}"></figure>`;
const msg = (id, role, at) => ({ info: { id, role, time: { created: at } }, parts: new Map() });
const said = (id, kind, at, more = {}) => ({ id, call: 'vcall0001', kind, at, ...more });

test('a call goes in among the messages by time, and what happened at once keeps its order', () => {
  const messages = [msg('m1', 'user', 1000), msg('m2', 'assistant', 2000), msg('m3', 'user', 9000)];
  const turns = [said('vcall0001', 'call', 3000), said('vexa00001', 'exa', 3500, { text: 'Hi' }), said('vyou00001', 'you', 4000, { text: 'Hello' }), said('vexa00002', 'exa', 9000, { text: 'Same moment' })];
  const order = v.timeline(messages, turns).map((x) => (x.m ? x.m.info.id : x.t.id));
  assert.deepEqual(order, ['m1', 'm2', 'vcall0001', 'vexa00001', 'vyou00001', 'm3', 'vexa00002']);
  assert.deepEqual(v.timeline([], turns).map((x) => x.t.id), turns.map((t) => t.id), 'a chat of calls only');
  assert.deepEqual(v.timeline(messages, undefined).map((x) => x.m.info.id), ['m1', 'm2', 'm3'], 'a chat without calls');
});

test('a turn is added in time order, replaced in place by id, and taken out', () => {
  let list = [];
  list = v.upsert(list, said('va0000001', 'exa', 1000, { text: 'one' }));
  list = v.upsert(list, said('vc0000001', 'you', 3000, { text: 'three' }));
  list = v.upsert(list, said('vb0000001', 'exa', 2000, { text: 'two' }));
  assert.deepEqual(list.map((t) => t.text), ['one', 'two', 'three']);
  // A live line settles in its place: same id, same moment, final words.
  list = v.upsert(list, said('vd0000001', 'you', 4000, { text: 'Draw me a light', live: true }));
  const live = list[3];
  list = v.upsert(list, said('vd0000001', 'you', 4000, { text: 'Draw me a lighthouse.' }));
  assert.equal(list.length, 4);
  assert.deepEqual([list[3].text, list[3].live], ['Draw me a lighthouse.', undefined]);
  assert.equal(live.live, true, 'the old object is not changed');
  list = v.upsert(list, { id: 'vb0000001', remove: true });
  assert.deepEqual(list.map((t) => t.text), ['one', 'three', 'Draw me a lighthouse.']);
  assert.deepEqual(v.upsert(undefined, said('va0000001', 'exa', 1, { text: 'x' })).length, 1);
});

test('turns read back from the log join the ones the window holds, and the window wins', () => {
  const saved = [said('va0000001', 'exa', 1000, { text: 'saved' }), said('vb0000001', 'you', 2000, { text: 'old words' })];
  const mine = [said('vb0000001', 'you', 2000, { text: 'new words' }), said('vc0000001', 'exa', 1500, { text: 'live', live: true })];
  assert.deepEqual(v.merge(saved, mine).map((t) => t.text), ['saved', 'live', 'new words']);
  assert.deepEqual(v.merge(saved, undefined).map((t) => t.text), ['saved', 'old words']);
});

test('a call reads as a conversation: the person in bubbles, Exa in one answer with her pictures', () => {
  const html = v.html([
    said('vcall0001', 'call', 1000, { seconds: 133 }),
    said('vexa00001', 'exa', 1100, { text: 'Oh, hey. What are we making?' }),
    said('vyou00001', 'you', 1200, { text: 'Draw me a lighthouse.' }),
    said('vexa00002', 'exa', 1300, { text: 'On it.' }),
    said('vpic00001', 'media', 1400, { media: 'img-20261216-abcdef.png' }),
    said('vexa00003', 'exa', 1500, { text: 'There you go.' }),
    said('vyou00002', 'you', 1600, { text: 'Love it' }),
  ], { esc, figure, icon: '<svg></svg>' });
  const blocks = [...html.matchAll(/<div class="([^"]+)" data-key="([^"]+)"/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(blocks, [
    ['call-line', 'voice-vcall0001'],
    ['msg agent voice', 'voice-vexa00001'],
    ['msg user voice', 'voice-vyou00001'],
    ['msg agent voice', 'voice-vexa00002'],
    ['msg user voice', 'voice-vyou00002'],
  ]);
  assert.match(html, /<span>Call with Exa<\/span><span class="call-time">2:13<\/span>/);
  // Exa's second answer holds her line, the picture and the line after it, in that order.
  const second = html.slice(html.indexOf('voice-vexa00002'), html.indexOf('voice-vyou00002'));
  assert.match(second, /On it\.<\/p><figure class="media-card" data-media="img-20261216-abcdef\.png"><\/figure><p class="voice-line" data-key="voice-vexa00003">There you go\.<\/p>/);
  assert.doesNotMatch(html, /\blive\b/);
});

test('live turns are marked, a picture being made waits, and words are only text', () => {
  const html = v.html([
    said('vcall0001', 'call', 1000),
    said('vyou00001', 'you', 1100, { text: '<img src=x onerror=alert(1)> & "quotes"', live: true }),
    said('vexa00001', 'exa', 1200, { text: 'Thinking out loud', live: true }),
    said('vpic00001', 'media', 1300, { live: true }),
    said('vvid00001', 'media', 1400, { live: true, video: true }),
  ], { esc, figure });
  assert.match(html, /<div class="call-line" data-key="voice-vcall0001"><span>Call with Exa<\/span><\/div>/, 'no length while the call is on');
  assert.match(html, /<div class="msg user voice live" data-key="voice-vyou00001"><div class="bubble">&lt;img src=x onerror=alert\(1\)&gt; &amp; &quot;quotes&quot;<\/div><\/div>/);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /<p class="voice-line live" data-key="voice-vexa00001">Thinking out loud<\/p>/);
  assert.match(html, /<div class="media-card waiting" data-key="voice-vpic00001">.*Making the picture…/);
  assert.match(html, /<div class="media-card waiting" data-key="voice-vvid00001">.*Making the video… this takes a few minutes\./);
  assert.equal(v.html([], { esc, figure }), '');
});

test('the clock reads minutes and seconds', () => {
  assert.deepEqual([0, 5, 59, 60, 133, 3600, -4, undefined].map(v.clock), ['0:00', '0:05', '0:59', '1:00', '2:13', '60:00', '0:00', '0:00']);
});
