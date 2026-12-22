import test from 'node:test';
import assert from 'node:assert/strict';
import { webSearch, searchNews, WEB_ENGINE_IDS, NEWS_ENGINE_IDS } from '../src/scrape/search.mjs';
import { bingRss, gnewsRss, bingNewsRss } from './fixtures.mjs';

function engineOfUrl(url) {
  if (url.startsWith('https://www.bing.com/search')) return 'bing-rss';
  if (url.startsWith('https://html.duckduckgo.com')) return 'ddg-html';
  if (url.startsWith('https://lite.duckduckgo.com')) return 'ddg-lite';
  if (url.startsWith('https://search.brave.com')) return 'brave-html';
  if (url.startsWith('https://search.yahoo.com')) return 'yahoo-html';
  if (url.startsWith('https://news.google.com')) return 'gnews-rss';
  if (url.startsWith('https://www.bing.com/news')) return 'bing-news-rss';
  return 'unknown';
}

function rss(title, url) {
  return '<rss version="2.0"><channel><item><title>' + title + '</title><link>' + url + '</link><description>snippet</description></item></channel></rss>';
}

function fakeResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    url: '',
    text: async () => body,
    body: { cancel: async () => {} },
  };
}

test('web search fans out to all five web engines concurrently', async () => {
  let active = 0;
  let maxActive = 0;
  const called = [];
  const fetchImpl = async (url) => {
    const engine = engineOfUrl(url);
    called.push(engine);
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 15));
    active -= 1;
    if (engine === 'bing-rss') {
      return fakeResponse(200, rss('Shared Title', 'https://shared.example/page?utm_source=bing'));
    }
    if (engine === 'ddg-html') {
      return fakeResponse(200, '<a rel="nofollow" class="result__a" href="https://shared.example/page">Shared from DDG</a><div class="result__snippet">ddg snippet</div>');
    }
    if (engine === 'ddg-lite') return fakeResponse(200, '<a class="result-link" href="https://lite.example/only">Lite only</a><td class="result-snippet">lite</td>');
    if (engine === 'brave-html') return fakeResponse(200, '');
    return fakeResponse(200, '');
  };

  const result = await webSearch('test query', { fetchImpl, firstAnswerDeadlineMs: 500 });
  assert.deepEqual([...called].sort(), [...WEB_ENGINE_IDS].sort());
  assert.equal(maxActive, 5);
  assert.equal(result.vertical, 'web');
  assert.equal(result.results[0].url, 'https://shared.example/page?utm_source=bing');
  assert.deepEqual(result.results[0].engines, ['bing-rss', 'ddg-html']);
  assert.equal(result.results[0].score, 0.032787);
  assert.deepEqual(result.notes, []);
});

test('engine failures produce the Superbot-style note and leave other engines working', async () => {
  const fetchImpl = async (url) => {
    const engine = engineOfUrl(url);
    if (engine === 'ddg-html') return fakeResponse(202, '<html>challenge</html>');
    if (engine === 'brave-html') return fakeResponse(429, '');
    if (engine === 'yahoo-html') return fakeResponse(500, '');
    if (engine === 'ddg-lite') return fakeResponse(200, '');
    return fakeResponse(200, rss('Bing Result', 'https://example.com/a'));
  };
  const result = await webSearch('hello', { fetchImpl });
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].url, 'https://example.com/a');
  assert.deepEqual(result.notes, [
    'web_search: ddg-html (202), brave-html (429), yahoo-html (500) failed; these results come from the other engines only.',
  ]);
  const byId = Object.fromEntries(result.engines.map((e) => [e.id, e]));
  assert.equal(byId['brave-html'].ok, false);
  assert.equal(byId['brave-html'].status, 429);
  assert.equal(byId['bing-rss'].ok, true);
  assert.equal(byId['ddg-lite'].ok, true);
});

test('a slow engine is abandoned once the first answer deadline passes', async () => {
  const fetchImpl = (url) => {
    if (engineOfUrl(url) === 'bing-rss') return Promise.resolve(fakeResponse(200, rss('Fast Engine', 'https://fast.example/')));
    return new Promise(() => {}); // never resolves, like a hanging engine
  };
  const started = Date.now();
  const result = await webSearch('slow engine', {
    engines: ['bing-rss', 'ddg-html'],
    fetchImpl,
    firstAnswerDeadlineMs: 80,
    overallTimeoutMs: 5000,
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 70 && elapsed < 2000, 'elapsed ' + elapsed + 'ms');
  assert.equal(result.results.length, 1);
  assert.deepEqual(result.notes, [
    'web_search: ddg-html (no answer within 80ms of the first engine — abandoned); these results come from the other engines only.',
  ]);
});

test('engines still stuck at the overall deadline are marked (deadline)', async () => {
  const fetchImpl = () => new Promise(() => {});
  const started = Date.now();
  const result = await webSearch('stuck engine', {
    engines: ['ddg-html'],
    fetchImpl,
    firstAnswerDeadlineMs: 4000,
    overallTimeoutMs: 90,
  });
  assert.ok(Date.now() - started < 2000);
  assert.equal(result.results.length, 0);
  assert.deepEqual(result.notes, ['web_search: ddg-html (deadline); no engine returned results.']);
});

test('news vertical queries gnews-rss and bing-news-rss', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    const engine = engineOfUrl(url);
    if (engine === 'gnews-rss') return fakeResponse(200, gnewsRss);
    if (engine === 'bing-news-rss') return fakeResponse(200, bingNewsRss);
    return fakeResponse(404, '');
  };
  const result = await searchNews('ai news', { fetchImpl, limit: 5 });
  assert.equal(result.vertical, 'news');
  assert.equal(urls.length, NEWS_ENGINE_IDS.length);
  assert.ok(urls.some((u) => u.startsWith('https://news.google.com/rss/search')));
  assert.ok(urls.some((u) => u.startsWith('https://www.bing.com/news/search?format=rss')));
  assert.ok(result.results.length >= 2);
  const enginesUsed = new Set(result.results.flatMap((r) => r.engines));
  assert.ok(enginesUsed.has('gnews-rss'));
  assert.ok(enginesUsed.has('bing-news-rss'));
  const gnewsHit = result.results.find((r) => r.engines.includes('gnews-rss'));
  assert.equal(gnewsHit.title, 'Big Story');
  assert.equal(gnewsHit.source, 'The Verge');
});

test('when every engine fails the note says no engine returned results', async () => {
  const fetchImpl = async () => fakeResponse(503, 'down');
  const result = await webSearch('down', { engines: ['bing-rss', 'ddg-html'], fetchImpl });
  assert.equal(result.results.length, 0);
  assert.deepEqual(result.notes, ['web_search: bing-rss (503), ddg-html (503) failed; no engine returned results.']);
});

test('network errors are reported as failures without sinking the call', async () => {
  const fetchImpl = async (url) => {
    if (engineOfUrl(url) === 'ddg-html') throw new TypeError('fetch failed');
    return fakeResponse(200, bingRss);
  };
  const result = await webSearch('net', { engines: ['bing-rss', 'ddg-html'], fetchImpl });
  assert.ok(result.results.length > 0);
  assert.equal(result.notes[0], 'web_search: ddg-html (fetch failed) failed; these results come from the other engines only.');
});

test('webSearch rejects an empty query', async () => {
  await assert.rejects(() => webSearch('   '), /query is required/);
});
