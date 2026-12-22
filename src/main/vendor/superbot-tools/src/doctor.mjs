// Live checks of this package's capabilities.
import { execFileSync } from 'node:child_process';
import { findChrome } from './scrape/fetch.mjs';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function probe(url, timeoutMs = 8000) {
  const started = Date.now();
  try {
    const response = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(timeoutMs) });
    return { url, ok: response.ok, status: response.status, ms: Date.now() - started };
  } catch (error) {
    return { url, ok: false, status: null, ms: Date.now() - started, error: error.message || String(error) };
  }
}

export async function doctor({ live = true } = {}) {
  const chrome = findChrome();
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const report = {
    package: 'superbot-tools',
    node: process.versions.node,
    nodeOk: nodeMajor >= 20,
    platform: process.platform,
    headlessChrome: chrome || null,
    git: (() => { try { return execFileSync('git', ['--version'], { encoding: 'utf8' }).trim(); } catch { return null; } })(),
    network: [],
  };
  if (live) {
    const urls = [
      'https://www.bing.com/search?q=test&format=rss',
      'https://html.duckduckgo.com/html/?q=test',
      'https://api.openalex.org/works?search=test&per-page=1',
      'https://api.github.com/search/repositories?q=test&per_page=1',
      'https://archive.org/wayback/available?url=example.com',
    ];
    report.network = await Promise.all(urls.map((u) => probe(u)));
  }
  return report;
}
