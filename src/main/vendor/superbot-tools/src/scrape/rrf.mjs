// Reciprocal Rank Fusion (RRF) with k = 60.
// These are the exact score values observed in Superbot web_search responses:
// rank 1 -> 1/61 = 0.016393, rank 2 -> 1/62 = 0.016129.

export const RRF_K = 60;

export function rrfScore(rank, k = RRF_K) {
  return 1 / (k + rank);
}

const TRACKING_PARAM = /^(utm_.+|fbclid|gclid|mc_cid|mc_eid|ref_src)$/i;

// Canonical key used to merge the same page found by several engines.
export function normalizeUrl(rawUrl) {
  const raw = String(rawUrl ?? '').trim();
  let u;
  try {
    u = new URL(raw);
  } catch {
    return raw;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return raw;
  u.hash = '';
  for (const key of [...u.searchParams.keys()]) {
    if (TRACKING_PARAM.test(key)) u.searchParams.delete(key);
  }
  if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
    u.pathname = u.pathname.replace(/\/+$/, '');
  }
  return u.toString();
}

// engineResults: [{ engine: 'bing-rss', results: [{ title, url, snippet }] }, ...]
// Returns fused hits ordered by score, then best rank, then first seen.
export function fuseResults(engineResults, { k = RRF_K, limit = 10 } = {}) {
  const byUrl = new Map();
  let order = 0;

  for (const { engine, results } of engineResults) {
    const seen = new Set();
    let rank = 0;
    for (const item of results || []) {
      if (!item || !item.url) continue;
      const key = normalizeUrl(item.url);
      if (seen.has(key)) continue;
      seen.add(key);
      rank += 1;
      let entry = byUrl.get(key);
      if (!entry) {
        entry = {
          title: item.title || '',
          url: item.url,
          snippet: item.snippet || '',
          engines: [],
          score: 0,
          bestRank: Infinity,
          firstSeen: order++,
        };
        byUrl.set(key, entry);
      }
      if (!entry.title && item.title) entry.title = item.title;
      if (!entry.snippet && item.snippet) entry.snippet = item.snippet;
      if (item.source && !entry.source) entry.source = item.source;
      if (item.publishedAt && !entry.publishedAt) entry.publishedAt = item.publishedAt;
      entry.engines.push(engine);
      entry.score += rrfScore(rank, k);
      if (rank < entry.bestRank) entry.bestRank = rank;
    }
  }

  return [...byUrl.values()]
    .sort((a, b) => b.score - a.score || a.bestRank - b.bestRank || a.firstSeen - b.firstSeen)
    .slice(0, limit)
    .map((entry, index) => ({
      rank: index + 1,
      title: entry.title,
      url: entry.url,
      snippet: entry.snippet,
      engines: entry.engines,
      score: Math.round(entry.score * 1e6) / 1e6,
      ...(entry.source ? { source: entry.source } : {}),
      ...(entry.publishedAt ? { publishedAt: entry.publishedAt } : {}),
    }));
}
