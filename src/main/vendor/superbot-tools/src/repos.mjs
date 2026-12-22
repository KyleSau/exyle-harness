// GitHub repository search (keyless, optional GITHUB_TOKEN).
const UA = 'superbot-tools/1.0';

export async function repoSearch(query, { limit = 8, sort = 'stars', timeoutMs = 15000 } = {}) {
  const api = new URL('https://api.github.com/search/repositories');
  api.searchParams.set('q', query);
  api.searchParams.set('per_page', String(limit));
  api.searchParams.set('sort', sort);
  const headers = { 'User-Agent': UA, Accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = 'Bearer ' + process.env.GITHUB_TOKEN;
  const response = await fetch(api, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error('GitHub search returned ' + response.status + (response.status === 403 ? ' (rate limited; set GITHUB_TOKEN)' : ''));
  const data = await response.json();
  return {
    query,
    total: data.total_count ?? 0,
    results: (data.items || []).map((repo) => ({
      fullName: repo.full_name,
      url: repo.html_url,
      description: repo.description || '',
      stars: repo.stargazers_count,
      forks: repo.forks_count,
      language: repo.language,
      updatedAt: repo.updated_at,
      topics: repo.topics || [],
    })),
  };
}
