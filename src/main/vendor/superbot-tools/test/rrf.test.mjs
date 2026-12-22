import test from 'node:test';
import assert from 'node:assert/strict';
import { RRF_K, rrfScore, normalizeUrl, fuseResults } from '../src/scrape/rrf.mjs';

test('RRF constant and score values match the observed Superbot scores', () => {
  assert.equal(RRF_K, 60);
  assert.equal(rrfScore(1), 1 / 61);
  assert.equal(rrfScore(2), 1 / 62);
  assert.equal(rrfScore(1).toFixed(6), '0.016393');
  assert.equal(rrfScore(2).toFixed(6), '0.016129');
});

test('normalizeUrl strips hashes, tracking params and trailing slashes', () => {
  assert.equal(normalizeUrl('https://Example.com/a/?utm_source=x&utm_medium=y#top'), 'https://example.com/a');
  assert.equal(normalizeUrl('HTTPS://example.com:443/'), 'https://example.com/');
  assert.equal(normalizeUrl('https://example.com/a?b=2&fbclid=zzz'), 'https://example.com/a?b=2');
  assert.equal(normalizeUrl('https://example.com/a'), normalizeUrl('https://example.com/a/?utm_campaign=z'));
});

test('fuseResults merges the same URL from several engines and sums scores', () => {
  const fused = fuseResults([
    { engine: 'bing-rss', results: [
      { title: 'First', url: 'https://one.example/a', snippet: 'one snippet' },
      { title: 'Shared', url: 'https://shared.example/p?utm_source=bing', snippet: '' },
    ] },
    { engine: 'ddg-html', results: [
      { title: 'Shared again', url: 'https://shared.example/p/', snippet: 'from ddg' },
      { title: 'Other', url: 'https://two.example/b', snippet: 'two snippet' },
    ] },
  ]);

  assert.equal(fused.length, 3);
  assert.equal(fused[0].url, 'https://shared.example/p?utm_source=bing');
  assert.deepEqual(fused[0].engines, ['bing-rss', 'ddg-html']);
  assert.equal(fused[0].score, 0.032522);
  assert.equal(fused[0].snippet, 'from ddg');
  assert.equal(fused[1].score, 0.016393);
  assert.equal(fused[2].score, 0.016129);
  assert.deepEqual(fused.map((r) => r.rank), [1, 2, 3]);
});

test('fuseResults dedupes repeated URLs inside one engine and respects limit', () => {
  const results = [];
  for (let i = 0; i < 15; i++) results.push({ title: 'T' + i, url: 'https://site.example/' + i, snippet: '' });
  results.push({ title: 'Duplicate', url: 'https://site.example/0', snippet: '' });
  const fused = fuseResults([{ engine: 'bing-rss', results }], { limit: 5 });
  assert.equal(fused.length, 5);
  assert.equal(fused[0].url, 'https://site.example/0');
  assert.equal(fused[0].engines.length, 1);
  assert.equal(fused[4].rank, 5);
});

test('fuseResults returns higher rank over lower rank when only one engine answered', () => {
  const fused = fuseResults([
    { engine: 'bing-rss', results: [
      { title: 'A', url: 'https://a.example', snippet: '' },
      { title: 'B', url: 'https://b.example', snippet: '' },
    ] },
  ]);
  assert.equal(fused[0].title, 'A');
  assert.ok(fused[0].score > fused[1].score);
});
