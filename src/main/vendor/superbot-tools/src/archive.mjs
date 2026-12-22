// Wayback Machine and archive.today lookups.
import { fetchPage } from './scrape/fetch.mjs';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export async function archiveUrl(url, { timestamp = null, includeText = true, timeoutMs = 20000 } = {}) {
  const api = new URL('https://archive.org/wayback/available');
  api.searchParams.set('url', url);
  if (timestamp) api.searchParams.set('timestamp', timestamp);
  const response = await fetch(api, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error('archive.org availability API returned ' + response.status);
  const data = await response.json();
  const closest = data.archived_snapshots && data.archived_snapshots.closest;
  if (!closest || !closest.available) return { url, available: false };
  const snapshotUrl = String(closest.url).replace(/^http:/, 'https:');
  const out = { url, available: true, snapshotUrl, timestamp: closest.timestamp, status: closest.status };
  if (includeText) {
    try {
      const page = await fetchPage(snapshotUrl, { timeoutMs, identity: 'chrome-mac' });
      out.title = page.title;
      out.text = page.text.slice(0, 4000);
    } catch (error) {
      out.note = 'snapshot found but page read failed: ' + (error.message || error);
    }
  }
  return out;
}

export async function cdxIndex(urlPattern, { limit = 20, from = null, to = null, filter = null, collapse = null, timeoutMs = 25000 } = {}) {
  const api = new URL('https://web.archive.org/cdx/search/cdx');
  api.searchParams.set('url', urlPattern);
  api.searchParams.set('output', 'json');
  api.searchParams.set('limit', String(limit));
  if (from) api.searchParams.set('from', from);
  if (to) api.searchParams.set('to', to);
  if (filter) api.searchParams.set('filter', filter);
  if (collapse) api.searchParams.set('collapse', collapse);
  const response = await fetch(api, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error('CDX API returned ' + response.status);
  const body = await response.text();
  if (!body.trim()) return [];
  const rows = JSON.parse(body);
  if (!Array.isArray(rows) || rows.length < 2) return [];
  const headers = rows[0];
  return rows.slice(1).map((row) => Object.fromEntries(headers.map((h, i) => [h, row[i]])));
}

export async function archiveToday(url, { capture = false, timeoutMs = 25000 } = {}) {
  if (capture) {
    const form = new URLSearchParams({ url });
    const response = await fetch('https://archive.ph/submit/', {
      method: 'POST',
      headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error('archive.ph submit returned ' + response.status);
    const html = await response.text();
    const m = html.match(/https?:\/\/archive\.(?:ph|today|is|li|vn|fo)\/[A-Za-z0-9]{4,}\/?/);
    return { url, captured: !!m, snapshotUrl: m ? m[0] : response.url, httpStatus: response.status };
  }
  const target = 'https://archive.ph/newest/' + encodeURIComponent(url).replace(/%2F/gi, '/').replace(/%3A/gi, ':');
  const response = await fetch(target, { headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  const finalUrl = response.url;
  const html = await response.text();
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const found = response.ok && !/no results|not archived/i.test(html.slice(0, 4000));
  return {
    url,
    found,
    snapshotUrl: found && finalUrl !== target ? finalUrl : null,
    title: titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '',
    httpStatus: response.status,
  };
}
