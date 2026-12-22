import test from 'node:test';
import assert from 'node:assert/strict';
import { ENGINES, parseDdgHtml, parseDdgLite, parseBraveHtml, parseYahooHtml, decodeEntities, stripTags } from '../src/scrape/engines.mjs';
import {
  bingRss, gnewsRss, bingNewsRss, ddgHtml, ddgLite, braveHtml, yahooHtml, garbageHtml, makeRss,
} from './fixtures.mjs';

test('decodeEntities and stripTags clean markup', () => {
  assert.equal(decodeEntities('a &amp; b &#39;c&#x27; &lt;d&gt;'), "a & b 'c' <d>");
  assert.equal(stripTags('<b>Bold</b>   text &amp; more'), 'Bold text & more');
});

test('bing-rss parser extracts items with decoded URLs and dates', () => {
  const results = ENGINES['bing-rss'].parse(bingRss);
  assert.equal(results.length, 2);
  assert.equal(results[0].title, 'Example & Co');
  assert.equal(results[0].url, 'https://example.com/a?x=1&y=2');
  assert.equal(results[0].snippet, 'First result here');
  assert.equal(results[0].publishedAt, '2026-12-15T12:00:00.000Z');
  assert.equal(results[1].url, 'https://example.org/b');
});

test('bing-rss parser caps at the requested limit', () => {
  const items = Array.from({ length: 12 }, (_, i) => ({ title: 'T' + i, url: 'https://e.example/' + i }));
  const results = ENGINES['bing-rss'].parse(makeRss(items), { limit: 10 });
  assert.equal(results.length, 10);
});

test('gnews-rss parser strips the source suffix and keeps source metadata', () => {
  const results = ENGINES['gnews-rss'].parse(gnewsRss);
  assert.equal(results.length, 2);
  assert.equal(results[0].title, 'Big Story');
  assert.equal(results[0].source, 'The Verge');
  assert.equal(results[0].url, 'https://news.google.com/rss/articles/CBMi123');
  assert.equal(results[0].publishedAt, '2026-12-15T12:00:00.000Z');
  assert.equal(results[1].title, 'Another Headline');
});

test('bing-news-rss parser extracts news items', () => {
  const results = ENGINES['bing-news-rss'].parse(bingNewsRss);
  assert.equal(results.length, 1);
  assert.equal(results[0].title, 'Bing News Item');
  assert.equal(results[0].url, 'https://news.example.com/story');
});

test('ddg-html parser decodes uddg redirect links and pairs snippets', () => {
  const results = parseDdgHtml(ddgHtml);
  assert.equal(results.length, 2);
  assert.equal(results[0].title, 'Example Title');
  assert.equal(results[0].url, 'https://example.com/path?a=1&b=2');
  assert.equal(results[0].snippet, 'Snippet & text for example');
  assert.equal(results[1].url, 'https://direct.example.org/page');
  assert.equal(results[1].snippet, 'Second snippet here');
});

test('ddg-lite parser handles single-quoted attributes and redirects', () => {
  const results = parseDdgLite(ddgLite);
  assert.equal(results.length, 2);
  assert.equal(results[0].url, 'https://lite.example.com/x');
  assert.equal(results[0].snippet, 'Lite snippet text');
  assert.equal(results[1].url, 'https://lite2.example.com/y');
});

test('brave-html parser extracts titles, URLs and descriptions from web blocks', () => {
  const results = parseBraveHtml(braveHtml);
  assert.equal(results.length, 2);
  assert.equal(results[0].title, 'Brave Result Title');
  assert.equal(results[0].url, 'https://brave.example.com/article');
  assert.equal(results[0].snippet, 'Brave snippet description.');
  assert.equal(results[1].title, 'Second Brave Title');
  assert.equal(results[1].url, 'https://brave.example.com/second');
});

test('yahoo-html parser unwraps RU redirect links and reads snippets', () => {
  const results = parseYahooHtml(yahooHtml);
  assert.equal(results.length, 2);
  assert.equal(results[0].title, 'Yahoo Result One');
  assert.equal(results[0].url, 'https://yahoo.example.com/story');
  assert.equal(results[0].snippet, 'Yahoo snippet text.');
  assert.equal(results[1].url, 'https://direct.example.com/page');
});

test('every HTML parser returns an empty list for a page it does not recognise', () => {
  assert.deepEqual(parseDdgHtml(garbageHtml), []);
  assert.deepEqual(parseDdgLite(garbageHtml), []);
  assert.deepEqual(parseBraveHtml(garbageHtml), []);
  assert.deepEqual(parseYahooHtml(garbageHtml), []);
  assert.deepEqual(ENGINES['bing-rss'].parse(garbageHtml), []);
});

test('engine URL builders produce keyless public endpoints', () => {
  for (const engine of Object.values(ENGINES)) {
    const url = engine.buildUrl('hello world');
    assert.match(url, /^https:\/\//);
    assert.ok(url.includes('hello') && (url.includes('world') || url.includes('hello+world') || url.includes('hello%20world')));
  }
  assert.match(ENGINES['bing-rss'].buildUrl('a'), /bing\.com\/search\?format=rss/);
  assert.match(ENGINES['gnews-rss'].buildUrl('a'), /news\.google\.com\/rss\/search/);
  assert.match(ENGINES['ddg-lite'].buildUrl('a'), /lite\.duckduckgo\.com\/lite/);
});
