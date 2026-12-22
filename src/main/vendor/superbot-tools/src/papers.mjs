// Scholarly search across OpenAlex, arXiv and Crossref (keyless).
const UA = 'superbot-tools/1.0 (mailto:noreply@example.com)';

function cleanText(value) {
  return String(value ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function abstractFromInverted(index) {
  if (!index || typeof index !== 'object') return '';
  const words = [];
  for (const [word, positions] of Object.entries(index)) {
    for (const pos of positions) words[pos] = word;
  }
  return words.filter(Boolean).join(' ').slice(0, 600);
}

export async function openAlexSearch(query, { limit = 10, timeoutMs = 15000 } = {}) {
  const api = new URL('https://api.openalex.org/works');
  api.searchParams.set('search', query);
  api.searchParams.set('per-page', String(limit));
  api.searchParams.set('select', 'id,doi,title,publication_year,cited_by_count,primary_location,authorships,abstract_inverted_index');
  const response = await fetch(api, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error('OpenAlex returned ' + response.status);
  const data = await response.json();
  return (data.results || []).map((work) => ({
    title: cleanText(work.title || work.display_name || 'Untitled'),
    url: work.doi || (work.primary_location && work.primary_location.landing_page_url) || work.id,
    year: work.publication_year || null,
    authors: (work.authorships || []).slice(0, 4).map((a) => a.author && a.author.display_name).filter(Boolean),
    citations: work.cited_by_count ?? null,
    abstract: abstractFromInverted(work.abstract_inverted_index),
    source: 'openalex',
  }));
}

export async function arxivSearch(query, { limit = 10, timeoutMs = 15000 } = {}) {
  const api = new URL('https://export.arxiv.org/api/query');
  api.searchParams.set('search_query', 'all:' + query.split(/\s+/).filter(Boolean).join(' AND '));
  api.searchParams.set('max_results', String(limit));
  api.searchParams.set('sortBy', 'relevance');
  const response = await fetch(api, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error('arXiv returned ' + response.status);
  const xml = await response.text();
  const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) || [];
  return entries.map((entry) => {
    const pick = (tag) => {
      const m = entry.match(new RegExp('<' + tag + '[^>]*>([\\s\\S]*?)<\\/' + tag + '>'));
      return m ? cleanText(m[1]) : '';
    };
    const authors = [...entry.matchAll(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>/g)].map((m) => cleanText(m[1])).slice(0, 4);
    const id = pick('id');
    const published = pick('published');
    return {
      title: pick('title').replace(/\s+/g, ' '),
      url: id,
      year: published ? Number(published.slice(0, 4)) : null,
      authors,
      citations: null,
      abstract: pick('summary').slice(0, 600),
      source: 'arxiv',
    };
  });
}

export async function crossrefSearch(query, { limit = 10, timeoutMs = 15000 } = {}) {
  const api = new URL('https://api.crossref.org/works');
  api.searchParams.set('query', query);
  api.searchParams.set('rows', String(limit));
  api.searchParams.set('select', 'DOI,title,issued,is-referenced-by-count,author');
  const response = await fetch(api, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error('Crossref returned ' + response.status);
  const data = await response.json();
  const items = (data.message && data.message.items) || [];
  return items.map((item) => ({
    title: cleanText((item.title && item.title[0]) || 'Untitled'),
    url: 'https://doi.org/' + item.DOI,
    year: (item.issued && item.issued['date-parts'] && item.issued['date-parts'][0] && item.issued['date-parts'][0][0]) || null,
    authors: (item.author || []).slice(0, 4).map((a) => [a.given, a.family].filter(Boolean).join(' ')),
    citations: item['is-referenced-by-count'] ?? null,
    abstract: '',
    source: 'crossref',
  }));
}

function dedupeKey(item) {
  if (item.url) {
    const doi = String(item.url).match(/10\.\d{4,9}\/[^\s?#]+/);
    if (doi) return 'doi:' + doi[0].toLowerCase();
  }
  return 'title:' + item.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export async function papersSearch(query, { limit = 10, sources = ['openalex', 'arxiv', 'crossref'], timeoutMs = 15000 } = {}) {
  const runners = { openalex: openAlexSearch, arxiv: arxivSearch, crossref: crossrefSearch };
  const notes = [];
  const perSource = await Promise.all(
    sources.map(async (name) => {
      const runner = runners[name];
      if (!runner) return [];
      try {
        return await runner(query, { limit, timeoutMs });
      } catch (error) {
        notes.push(name + ' failed: ' + (error.message || error));
        return [];
      }
    })
  );
  const seen = new Set();
  const merged = [];
  for (let rank = 0; merged.length < limit && rank < limit; rank++) {
    let any = false;
    for (const list of perSource) {
      const item = list[rank];
      if (!item) continue;
      any = true;
      const key = dedupeKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
      if (merged.length >= limit) break;
    }
    if (!any && perSource.every((l) => rank >= l.length)) break;
  }
  return { query, results: merged, notes };
}
