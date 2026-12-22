// Live tests for the added tools. Skip with SBT_SKIP_LIVE=1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { papersSearch } from '../src/papers.mjs';
import { imageSearch } from '../src/images.mjs';
import { archiveUrl, cdxIndex } from '../src/archive.mjs';
import { repoSearch } from '../src/repos.mjs';
import { brandProfile } from '../src/brand.mjs';

const skip = process.env.SBT_SKIP_LIVE === '1' ? 'SBT_SKIP_LIVE=1' : false;
const live = (name, fn) => test(name, { skip, timeout: 60000 }, fn);

live('papers_search returns merged scholarly results', async () => {
  const result = await papersSearch('retrieval augmented generation', { limit: 6 });
  assert.ok(result.results.length >= 1, 'notes: ' + result.notes.join(' | '));
  assert.ok(result.results.every((r) => r.title && r.url && r.source));
});

live('image_search returns image urls', async () => {
  const result = await imageSearch('red panda', { limit: 3 });
  assert.ok(result.results.length >= 1, 'notes: ' + result.notes.join(' | '));
  assert.match(result.results[0].imageUrl, /^https?:\/\//);
});

live('archive_url finds a Wayback snapshot of example.com', async () => {
  const result = await archiveUrl('https://example.com', { includeText: false });
  assert.equal(result.available, true);
  assert.match(result.snapshotUrl, /web\.archive\.org/);
});

live('cdx_index returns capture rows', async () => {
  const rows = await cdxIndex('example.com', { limit: 3 });
  assert.ok(rows.length >= 1);
  assert.ok(rows[0].timestamp);
  assert.ok(rows[0].original);
});

live('repo_search returns GitHub repositories', async () => {
  const result = await repoSearch('superbot ai agent', { limit: 3 });
  assert.ok(result.results.length >= 1);
  assert.ok(result.results[0].fullName && result.results[0].url);
});

live('brand_profile reads a site title', async () => {
  const brand = await brandProfile('https://example.com');
  assert.match(brand.title, /Example Domain/i);
});
