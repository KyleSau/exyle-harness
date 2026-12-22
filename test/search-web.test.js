'use strict';

// The search tool (src/main/search-mcp.js): results read from the search engine's HTML page (test path), and the
// local metasearch (superbot-tools) that runs on this computer. No exyle server or key is involved.
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseResults, searchAny, metasearch, format, TOOLS } = require('../src/main/search-mcp');

const PAGE = `<html><body>
<div class="result results_links result--ad"><a class="result__a" href="https://ad.example/buy">Ad</a></div>
<div class="result results_links results_links_deep web-result "><div class="links_main links_deep result__body">
<h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.nba.com%2Fgames&amp;rut=abc">NBA Games - All NBA matchups | NBA.com</a></h2>
<a class="result__snippet" href="//duckduckgo.com/l/?uddg=x">Follow the game, <b>scores</b> &amp; stats</a></div></div>
<div class="result results_links web-result "><div class="result__body">
<h2 class="result__title"><a rel="nofollow" class="result__a" href="https://weather.example/santa-barbara">Santa Barbara, CA Weather &#x27;Today&#x27;</a></h2>
<a class="result__snippet" href="#">Sunny, high of 68&deg;</a></div></div>
<div class="result results_links web-result "><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.nba.com%2Fgames">Duplicate</a></div>
</body></html>`;

test('search page: titles, real addresses and snippets; ads, its own links and repeats left out', () => {
  const r = parseResults(PAGE, 8);
  assert.deepEqual(r.map((x) => x.url), ['https://www.nba.com/games', 'https://weather.example/santa-barbara']);
  assert.equal(r[0].title, 'NBA Games - All NBA matchups | NBA.com');
  assert.equal(r[0].snippet, 'Follow the game, scores & stats');
  assert.equal(r[1].title, "Santa Barbara, CA Weather 'Today'");
  assert.equal(parseResults(PAGE, 1).length, 1);
  assert.equal(parseResults(PAGE.slice(PAGE.indexOf('<div')), 8).length, 2, 'a page that starts with a result keeps it');
  assert.equal(TOOLS[0].name, 'web');
});

test('local metasearch: fused results from this computer, no server involved', async () => {
  // The vendored metasearch fans out to several engines. A fetch stub answers the Bing RSS engine with items and
  // fails the rest; the fused result carries the Bing titles through.
  const xml = `<?xml version="1.0"?><rss><channel>
    <item><title>NBA schedule today</title><link>https://www.nba.com/games</link><description>Lakers at Celtics, 7:30 PM</description></item>
    <item><title>Weather Santa Barbara</title><link>https://weather.example/santa-barbara</link><description>Sunny</description></item>
  </channel></rss>`;
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('bing.com') && u.includes('format=rss')) return { ok: true, status: 200, text: async () => xml };
    return { ok: true, status: 200, text: async () => '<html></html>' };
  };
  const out = await metasearch({ query: 'nba games today', max_results: 5 }, { fetchImpl });
  assert.equal(out.via, undefined, 'metasearch itself does not tag a source');
  assert.ok(Array.isArray(out.results));
  assert.ok(out.results.some((r) => /nba\.com\/games/.test(r.url)), 'the Bing result came through the fuse');
  const formatted = format({ ...out, via: 'this computer' });
  assert.match(formatted, /searched from this computer/);
  assert.match(formatted, /nba\.com/);
});

test('searchAny (no test endpoint): local only, errors surface without any server fallback', async () => {
  // With EXYLE_SEARCH_ENDPOINT unset, searchAny uses the local metasearch. An injected fetch that fails every engine
  // makes webSearch return no results (engines fail independently), so the tool answers with an empty list, not an
  // exyle fallback.
  const out = await searchAny({ query: 'x' }, { fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(out.via, 'this computer');
  assert.deepEqual(out.results, []);
});
