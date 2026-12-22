// Keyless brand profile from a site's own HTML head and markup.
import { fetchPage, decodeEntities } from './scrape/fetch.mjs';

function metaContent(html, key) {
  const re = new RegExp('<meta[^>]+(?:property|name|itemprop)=["\']' + key + '["\'][^>]*>', 'gi');
  for (const tag of html.match(re) || []) {
    const content = tag.match(/content=["']([^"']*)["']/i);
    if (content && content[1].trim()) return decodeEntities(content[1].trim());
  }
  return '';
}

function resolveUrl(href, base) {
  try {
    return new URL(href, base).toString();
  } catch {
    return null;
  }
}

export function extractBrand(html, url) {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '';
  const description = metaContent(html, 'description') || metaContent(html, 'og:description');
  const siteName = metaContent(html, 'og:site_name') || metaContent(html, 'application-name') || title;
  const logos = [];
  const add = (href) => {
    if (!href) return;
    const resolved = resolveUrl(decodeEntities(href), url);
    if (resolved && !logos.includes(resolved)) logos.push(resolved);
  };
  add(metaContent(html, 'og:image'));
  add(metaContent(html, 'twitter:image'));
  for (const tag of html.match(/<link[^>]+rel=["'][^"']*(?:icon|image_src)[^"']*["'][^>]*>/gi) || []) {
    const href = tag.match(/href=["']([^"']+)["']/i);
    if (href) add(href[1]);
  }
  const colors = [];
  const addColor = (value) => {
    const c = String(value || '').trim().toLowerCase();
    if (/^#[0-9a-f]{3}([0-9a-f]{3})?$/.test(c) && !colors.includes(c)) colors.push(c);
  };
  addColor(metaContent(html, 'theme-color'));
  addColor(metaContent(html, 'msapplication-TileColor'));
  const counts = new Map();
  for (const m of html.matchAll(/#[0-9a-fA-F]{6}\b/g)) {
    const c = m[0].toLowerCase();
    if (c === '#ffffff' || c === '#000000') continue;
    counts.set(c, (counts.get(c) || 0) + 1);
  }
  const frequent = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c);
  for (const c of frequent) {
    if (colors.length >= 6) break;
    addColor(c);
  }
  return { url, name: siteName, title, description, siteName, logos: logos.slice(0, 5), colors };
}

export async function brandProfile(url, { timeoutMs = 15000 } = {}) {
  const page = await fetchPage(url, { timeoutMs, identity: 'chrome-mac' });
  return { ...extractBrand(page.html, page.finalUrl || url), status: page.status };
}
