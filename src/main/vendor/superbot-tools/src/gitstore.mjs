// Local git repository cache: git_ingest, git_repos, git_read, git_search, git_forget.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, basename } from 'node:path';

export function cacheDir() {
  return process.env.SUPERBOT_TOOLS_CACHE || join(homedir(), '.superbot-tools', 'repos');
}

function repoNameFromUrl(repoUrl) {
  const cleaned = String(repoUrl).replace(/\/+$/, '').replace(/\.git$/, '');
  const last = cleaned.split(/[\/:]/).pop();
  if (!last) throw new Error('cannot derive repo name from ' + repoUrl);
  return last;
}

export function gitIngest(repoUrl, { name = null, depth = 1 } = {}) {
  const dir = cacheDir();
  mkdirSync(dir, { recursive: true });
  const repoName = name || repoNameFromUrl(repoUrl);
  const dest = join(dir, repoName);
  if (existsSync(dest)) {
    execFileSync('git', ['-C', dest, 'pull', '--ff-only'], { stdio: 'pipe' });
    return { name: repoName, path: dest, updated: true };
  }
  const cloneUrl = /^[\w.-]+\/[\w.-]+$/.test(repoUrl) ? 'https://github.com/' + repoUrl + '.git' : repoUrl;
  execFileSync('git', ['clone', '--depth', String(depth), cloneUrl, dest], { stdio: 'pipe' });
  return { name: repoName, path: dest, updated: false };
}

export function gitRepos() {
  const dir = cacheDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => existsSync(join(dir, name, '.git'))).map((name) => ({ name, path: join(dir, name) }));
}

function resolveRepo(repo) {
  const direct = join(cacheDir(), repo);
  if (existsSync(direct)) return direct;
  const match = gitRepos().find((r) => r.name.toLowerCase() === String(repo).toLowerCase());
  if (match) return match.path;
  throw new Error('repo not in cache: ' + repo + ' (run git-ingest first)');
}

export function gitRead(repo, filePath, { maxChars = 60000 } = {}) {
  const root = resolveRepo(repo);
  const target = join(root, filePath);
  if (!existsSync(target)) throw new Error('file not found in repo: ' + filePath);
  return readFileSync(target, 'utf8').slice(0, maxChars);
}

export function gitSearch(repo, query, { literal = false, maxResults = 50 } = {}) {
  const root = resolveRepo(repo);
  const args = literal ? ['grep', '-nF', '--', query] : ['grep', '-nE', '--', query];
  let output = '';
  try {
    output = execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  } catch (error) {
    if (error.status === 1) return [];
    throw error;
  }
  return output.split('\n').filter(Boolean).slice(0, maxResults).map((line) => {
    const first = line.indexOf(':');
    const second = line.indexOf(':', first + 1);
    return { file: line.slice(0, first), line: Number(line.slice(first + 1, second)), text: line.slice(second + 1) };
  });
}

export function gitForget(repo) {
  const root = resolveRepo(repo);
  rmSync(root, { recursive: true, force: true });
  return { removed: basename(root) };
}
