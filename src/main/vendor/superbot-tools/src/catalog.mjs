// Local API catalog: call a JSON endpoint and remember it, then replay or probe.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

function catalogPath() {
  return join(process.env.SUPERBOT_TOOLS_STATE || join(homedir(), '.superbot-tools'), 'catalog.json');
}

export function loadCatalog() {
  const p = catalogPath();
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : [];
}

function saveCatalog(entries) {
  const p = catalogPath();
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(entries, null, 2));
}

export async function catalogCall(url, { method = 'GET', body = null, headers = {}, timeoutMs = 15000 } = {}) {
  const requestHeaders = { Accept: 'application/json, text/plain, */*', ...headers };
  if (body !== null && !requestHeaders['Content-Type']) requestHeaders['Content-Type'] = 'application/json';
  const response = await fetch(url, { method, headers: requestHeaders, body: body === null ? undefined : typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text.slice(0, 2000);
  }
  if (response.ok && (typeof data === 'object')) {
    const entries = loadCatalog().filter((e) => e.url !== url);
    entries.push({ url, method, status: response.status, calledAt: new Date().toISOString() });
    saveCatalog(entries);
  }
  return { url, method, status: response.status, ok: response.ok, data };
}

export async function catalogDiscover(baseUrl, { paths = ['/api', '/api/v1', '/api/v2', '/graphql'] , timeoutMs = 8000 } = {}) {
  const base = String(baseUrl).replace(/\/$/, '');
  const found = [];
  for (const p of paths) {
    try {
      const response = await fetch(base + p, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
      const type = response.headers.get('content-type') || '';
      if (response.ok && /json/i.test(type)) found.push({ url: base + p, status: response.status });
    } catch {
      // ignore probes that fail
    }
  }
  return { baseUrl: base, found };
}
