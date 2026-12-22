// Keyless metasearch: fan out to several public engine endpoints in parallel,
// fuse the ranked lists with RRF (k = 60), and report per-engine failures
// without letting one broken engine sink the call.
//
// Behaviour mirrored from live Superbot web_search responses:
//   - engines fail independently and a note names the failures, e.g.
//     "web_search: brave-html (429), yahoo-html (307) failed; these results come from the other engines only."
//   - a slow engine is abandoned 4s after the first engine answers:
//     "ddg-html (no answer within 4s of the first engine — abandoned)"
//   - engines still stuck at the overall deadline are marked "(deadline)"

import { ENGINES } from './engines.mjs';
import { RRF_K, fuseResults } from './rrf.mjs';

export const WEB_ENGINE_IDS = ['bing-rss', 'ddg-html', 'ddg-lite', 'brave-html', 'yahoo-html'];
export const NEWS_ENGINE_IDS = ['gnews-rss', 'bing-news-rss'];

export const SEARCH_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept': '*/*',
};

function formatDuration(ms) {
  return ms % 1000 === 0 ? (ms / 1000) + 's' : ms + 'ms';
}

export async function webSearch(query, options = {}) {
  const {
    vertical = 'web',
    limit = 10,
    engines,
    fetchImpl = globalThis.fetch,
    firstAnswerDeadlineMs = 4000,
    overallTimeoutMs = 12000,
    k = RRF_K,
  } = options;

  const q = String(query ?? '').trim();
  if (!q) throw new Error('webSearch: query is required');

  const engineIds = engines ?? (vertical === 'news' ? NEWS_ENGINE_IDS : WEB_ENGINE_IDS);
  const started = Date.now();

  const state = engineIds.map((id) => ({
    id,
    controller: new AbortController(),
    settled: false,
    ok: false,
    aborted: false,
    status: null,
    kind: null,
    error: null,
    results: [],
    ms: null,
  }));

  let firstSettled = false;
  let finished = 0;
  let stragglerTimer = null;
  let overallTimer = null;
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });

  function settle(s, fields) {
    if (s.settled) return;
    s.settled = true;
    s.ms = Date.now() - started;
    Object.assign(s, fields);
    finished += 1;
    if (!firstSettled) {
      firstSettled = true;
      if (firstAnswerDeadlineMs > 0) {
        stragglerTimer = setTimeout(() => {
          abortRemaining('no answer within ' + formatDuration(firstAnswerDeadlineMs) + ' of the first engine — abandoned');
        }, firstAnswerDeadlineMs);
      }
    }
    if (finished === state.length) {
      clearTimeout(stragglerTimer);
      clearTimeout(overallTimer);
      resolveDone();
    }
  }

  function abortRemaining(reason) {
    for (const s of state) {
      if (s.settled) continue;
      try {
        s.controller.abort();
      } catch {
        // ignore
      }
      settle(s, { ok: false, aborted: true, kind: 'aborted', error: reason });
    }
  }

  overallTimer = setTimeout(() => abortRemaining('deadline'), overallTimeoutMs);

  for (const s of state) {
    const engine = ENGINES[s.id];
    if (!engine) {
      settle(s, { ok: false, kind: 'config', error: 'unknown engine' });
      continue;
    }
    (async () => {
      try {
        const response = await fetchImpl(engine.buildUrl(q), {
          headers: { ...SEARCH_HEADERS, ...(engine.headers || {}) },
          redirect: 'follow',
          signal: s.controller.signal,
        });
        s.status = response.status;
        // Only HTTP 200 counts as a real result page. Challenge pages such as
        // DuckDuckGo's HTTP 202 anomaly page are reported as engine failures.
        if (response.status !== 200) {
          try {
            await response.body?.cancel?.();
          } catch {
            // ignore
          }
          settle(s, { ok: false, kind: 'http', error: String(response.status) });
          return;
        }
        const text = await response.text();
        let results;
        try {
          results = engine.parse(text, { limit });
        } catch (parseError) {
          settle(s, { ok: false, kind: 'parse', error: 'parse error: ' + (parseError.message || String(parseError)) });
          return;
        }
        if (!Array.isArray(results)) results = [];
        settle(s, { ok: true, kind: 'ok', results });
      } catch (error) {
        if (s.settled) return; // Already counted as abandoned/deadline by a timer.
        const code = error?.cause?.code || error?.code || (error?.name === 'TimeoutError' ? 'timeout' : null) || error?.message || 'network error';
        settle(s, { ok: false, kind: 'network', error: String(code) });
      }
    })();
  }

  await done;

  const engineResults = [];
  const failureEntries = [];
  const timeoutEntries = [];
  for (const s of state) {
    if (s.ok) {
      engineResults.push({ engine: s.id, results: s.results });
      continue;
    }
    if (s.aborted) timeoutEntries.push(s.id + ' (' + s.error + ')');
    else failureEntries.push(s.id + ' (' + (s.error || 'failed') + ')');
  }

  const results = fuseResults(engineResults, { k, limit });
  const notes = [];
  const anySucceeded = state.some((s) => s.ok);
  if (failureEntries.length || timeoutEntries.length) {
    const parts = [];
    if (failureEntries.length) parts.push(failureEntries.join(', ') + ' failed');
    for (const entry of timeoutEntries) parts.push(entry);
    const suffix = anySucceeded
      ? '; these results come from the other engines only.'
      : '; no engine returned results.';
    notes.push('web_search: ' + parts.join(', ') + suffix);
  }

  return {
    query: q,
    vertical,
    results,
    notes,
    engines: state.map((s) => ({
      id: s.id,
      ok: s.ok,
      status: s.status,
      count: s.results.length,
      ms: s.ms,
      ...(s.settled && !s.ok ? { error: s.error } : {}),
    })),
    elapsedMs: Date.now() - started,
  };
}

export function searchNews(query, options = {}) {
  return webSearch(query, { ...options, vertical: 'news' });
}
