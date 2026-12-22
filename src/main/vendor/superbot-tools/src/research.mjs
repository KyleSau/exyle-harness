// Deep research built from the local search and fetch tools: run several
// queries, read the top sources, extract the sentences most relevant to the
// topic and emit a cited markdown report. Extractive, no model needed.
import { webSearch } from './scrape/search.mjs';
import { fetchOrScrape } from './scrape/fetch.mjs';

function terms(text) {
  return String(text).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !['the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'how', 'what', 'does', 'into', 'about'].includes(w));
}

function splitSentences(text) {
  return String(text).replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter((s) => s.length > 40 && s.length < 400);
}

export function pickSentences(text, topic, limit = 3) {
  const words = terms(topic);
  const sentences = splitSentences(text);
  const scored = sentences.map((s, i) => {
    const lower = s.toLowerCase();
    const hits = words.filter((w) => lower.includes(w)).length;
    return { s, i, score: hits * 10 + Math.min(s.length, 200) / 100 - i * 0.05 };
  });
  scored.sort((a, b) => b.score - a.score);
  const chosen = scored.slice(0, limit).sort((a, b) => a.i - b.i);
  return chosen.length ? chosen.map((x) => x.s) : sentences.slice(0, limit);
}

export async function deepResearch(topic, options = {}) {
  const { maxSources = options.sources || 4, resultsPerQuery = 6, limit = maxSources, timeoutMs = 25000 } = options;
  const searchImpl = options.searchImpl || webSearch;
  const fetchImpl = options.fetchImpl || fetchOrScrape;
  const started = Date.now();
  const queries = options.queries || [topic, topic + ' overview', topic + ' details'];
  const notes = [];
  const seen = new Set();
  const candidates = [];
  await Promise.all(queries.map(async (q) => {
    try {
      const res = await searchImpl(q, { limit: resultsPerQuery });
      for (const note of res.notes || []) notes.push(note);
      for (const r of res.results) {
        if (seen.has(r.url)) continue;
        seen.add(r.url);
        candidates.push({ ...r, query: q });
      }
    } catch (error) {
      notes.push('search failed for "' + q + '": ' + (error.message || error));
    }
  }));
  candidates.sort((a, b) => (b.score || 0) - (a.score || 0));
  const picked = candidates.slice(0, limit);
  const sources = await Promise.all(picked.map(async (c) => {
    try {
      const page = await fetchImpl(c.url, { fetchOptions: { timeoutMs }, renderOptions: { timeoutMs: Math.min(timeoutMs, 15000) } });
      return { url: page.finalUrl || c.url, title: page.title || c.title, ok: page.ok || page.text.length > 400, text: page.text || c.snippet || '' };
    } catch (error) {
      return { url: c.url, title: c.title, ok: false, text: c.snippet || '', error: error.message || String(error) };
    }
  }));
  const usable = sources.filter((s) => s.text && s.text.length > 120);
  const lines = ['# ' + topic, '', '## Findings', ''];
  if (!usable.length) lines.push('No usable sources were fetched for this topic.');
  usable.forEach((source, i) => {
    lines.push('### ' + (i + 1) + '. ' + (source.title || source.url));
    const sentences = pickSentences(source.text, topic, 3);
    for (const s of sentences) lines.push('- ' + s + ' [' + (i + 1) + ']');
    lines.push('');
  });
  lines.push('## Sources', '');
  usable.forEach((s, i) => lines.push((i + 1) + '. ' + s.url));
  if (!usable.length) picked.forEach((s, i) => lines.push((i + 1) + '. ' + s.url));
  return {
    topic,
    report: lines.join('\n'),
    sources: usable.map((s) => ({ url: s.url, title: s.title })),
    searched: queries.length,
    notes: [...new Set(notes)],
    elapsedMs: Date.now() - started,
  };
}
