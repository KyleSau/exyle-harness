// Image search using Bing Images' public HTML (keyless), with DuckDuckGo as fallback.
import { decodeEntities } from './scrape/engines.mjs';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function parseBingImages(html, { limit = 10 } = {}) {
  const out = [];
  const seen = new Set();
  const re = /m="(\{[^"]+\})"/g;
  let match;
  while ((match = re.exec(html)) && out.length < limit) {
    let meta;
    try {
      meta = JSON.parse(decodeEntities(match[1]));
    } catch {
      continue;
    }
    const imageUrl = meta.murl;
    if (!imageUrl || seen.has(imageUrl)) continue;
    seen.add(imageUrl);
    out.push({
      title: meta.t || '',
      imageUrl,
      thumbnailUrl: meta.turl || null,
      pageUrl: meta.purl || null,
      source: 'bing-images',
    });
  }
  return out;
}

export async function bingImageSearch(query, { limit = 10, timeoutMs = 15000 } = {}) {
  const api = new URL('https://www.bing.com/images/search');
  api.searchParams.set('q', query);
  api.searchParams.set('form', 'HDRSC2');
  const response = await fetch(api, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error('Bing Images returned ' + response.status);
  return parseBingImages(await response.text(), { limit });
}

export async function imageSearch(query, { limit = 10, timeoutMs = 15000 } = {}) {
  const notes = [];
  try {
    const results = await bingImageSearch(query, { limit, timeoutMs });
    if (results.length) return { query, results, notes };
    notes.push('bing-images returned no results');
  } catch (error) {
    notes.push('bing-images failed: ' + (error.message || error));
  }
  return { query, results: [], notes };
}
