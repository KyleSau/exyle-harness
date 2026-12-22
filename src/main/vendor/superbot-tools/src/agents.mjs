// Background workers (delegate_*), live agent registry, peers, x_build,
// adapter catalog, service_call and resume_when.
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, cpSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stateDir, readJson, writeJson } from './state.mjs';

const IS_WIN = process.platform === 'win32';
export const sbtBin = () => fileURLToPath(new URL('../bin/sbt.mjs', import.meta.url));

function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms)); } catch { /* fall back below */ }
}

function runShell(command, options = {}) {
  if (IS_WIN) {
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', command], { ...options, windowsVerbatimArguments: true });
  }
  return spawn(options.shell || process.env.SHELL || '/bin/sh', ['-lc', command], options);
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function delegatesFile() {
  return join(stateDir('delegates'), 'delegates.json');
}

function loadDelegates() {
  return readJson(delegatesFile(), {});
}

function saveDelegates(all) {
  writeJson(delegatesFile(), all);
}

export function delegate(prompt, options = {}) {
  const dir = stateDir('delegates');
  const id = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const promptFile = join(dir, id + '.prompt.txt');
  const resultFile = join(dir, id + '.result.txt');
  const logPath = join(dir, id + '.log');
  writeFileSync(promptFile, String(prompt || ''));
  const rq = '"' + resultFile.replace(/"/g, '\\"') + '"';
  const lq = '"' + logPath.replace(/"/g, '\\"') + '"';
  let command;
  if (options.command) {
    command = IS_WIN ? '(' + options.command + ') > ' + rq + ' 2> ' + lq : '{ ' + options.command + '; } > ' + rq + ' 2> ' + lq;
  } else {
    const msg = '[local delegate ' + id + '] no model backend configured; prompt saved to ' + promptFile;
    command = IS_WIN
      ? 'echo ' + msg.replace(/[&|<>^]/g, '^$&') + ' > ' + rq
      : 'echo "' + msg.replace(/"/g, '\\"') + '" > "' + resultFile.replace(/"/g, '\\"') + '"';
  }
  const child = runShell(command, { cwd: options.cwd || process.cwd(), detached: !IS_WIN, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'], env: { ...process.env, SBT_DELEGATE_ID: id, SBT_DELEGATE_PROMPT_FILE: promptFile, SBT_DELEGATE_RESULT_FILE: resultFile } });
  child.unref();
  const all = loadDelegates();
  const record = { id, prompt: String(prompt || '').slice(0, 4000), command: options.command || null, pid: child.pid, status: 'running', startedAt: new Date().toISOString(), promptFile, resultFile, logPath };
  all[id] = record;
  saveDelegates(all);
  return agentStatus(record);
}

function agentStatus(record) {
  const alive = pidAlive(record.pid);
  let status = record.status;
  if (existsSync(record.resultFile)) status = 'done';
  else if (!alive && record.status === 'running') status = 'exited';
  let result = null;
  if (existsSync(record.resultFile)) result = readFileSync(record.resultFile, 'utf8');
  let output = '';
  try { output = readFileSync(record.logPath, 'utf8').slice(-4000); } catch { /* none */ }
  return { id: record.id, status, pid: record.pid, prompt: record.prompt, startedAt: record.startedAt, result, output };
}

export function delegateCollect(id, options = {}) {
  const all = loadDelegates();
  const record = all[id];
  if (!record) throw new Error('no delegate "' + id + '"');
  const deadline = Date.now() + (options.waitMs ?? 0);
  while (true) {
    const s = agentStatus(record);
    if (s.status !== 'running' || Date.now() >= deadline) return s;
    sleepSync(Math.min(250, Math.max(50, deadline - Date.now())));
  }
}

export function delegateSend(id, message) {
  const all = loadDelegates();
  const record = all[id];
  if (!record) throw new Error('no delegate "' + id + '"');
  const inbox = join(stateDir('delegates'), id + '.inbox.txt');
  writeFileSync(inbox, (existsSync(inbox) ? readFileSync(inbox, 'utf8') : '') + message + '\n');
  return { id, sent: true, inbox };
}

export function delegateClose(id) {
  const all = loadDelegates();
  const record = all[id];
  if (!record) throw new Error('no delegate "' + id + '"');
  if (IS_WIN) { try { spawnSync('taskkill', ['/pid', String(record.pid), '/T', '/F'], { windowsHide: true }); } catch { /* gone */ } }
  else { try { process.kill(-record.pid, 'SIGTERM'); } catch { try { process.kill(record.pid, 'SIGTERM'); } catch { /* gone */ } } }
  record.status = 'cancelled';
  saveDelegates(all);
  return { id, cancelled: true };
}

// --- live agents (list/read/message/interrupt) ------------------------------
export function listAgents() {
  const all = loadDelegates();
  const agents = Object.values(all).map((r) => ({ id: r.id, kind: 'delegate', status: agentStatus(r).status, prompt: r.prompt, startedAt: r.startedAt }));
  const peers = listPeers();
  return { agents, peers };
}

export function readAgent(id) {
  const all = loadDelegates();
  if (all[id]) return agentStatus(all[id]);
  const peer = listPeers().find((p) => p.id === id);
  if (peer) return peer;
  throw new Error('no agent or peer "' + id + '"');
}

export function messageAgent(id, message) {
  const all = loadDelegates();
  if (all[id]) return delegateSend(id, message);
  return peerSend(id, message);
}

export function interruptAgent(id) {
  const all = loadDelegates();
  if (all[id]) return delegateClose(id);
  const peer = peerFind(id);
  return { id: peer.id, interrupted: false, note: 'Peer chats are stopped from their own window; note the id.' };
}

// --- peers -------------------------------------------------------------------
function peersFile() {
  return join(stateDir('peers'), 'peers.json');
}

export function registerPeer(meta) {
  const all = readJson(peersFile(), []);
  if (!all.find((p) => p.id === meta.id)) all.push(meta);
  writeJson(peersFile(), all);
  return meta;
}

export function listPeers() {
  const registered = readJson(peersFile(), []);
  const discovered = [];
  const spaces = join(homedir(), '.superbot', 'spaces');
  if (existsSync(spaces)) {
    try {
      for (const name of readdirSync(spaces)) {
        const metaFile = join(spaces, name, 'meta.json');
        const meta = readJson(metaFile, null);
        if (meta && meta.title) discovered.push({ id: name, kind: 'project', title: meta.title, path: join(spaces, name, 'work') });
        else discovered.push({ id: name, kind: 'workspace', path: join(spaces, name, 'work') });
      }
    } catch { /* ignore */ }
  }
  return [...registered, ...discovered.filter((d) => !registered.find((r) => r.id === d.id))];
}

export function peerFind(idOrName) {
  const peers = listPeers();
  const found = peers.find((p) => p.id === idOrName) || peers.find((p) => p.title && p.title.toLowerCase().includes(String(idOrName).toLowerCase()));
  if (!found) throw new Error('no peer "' + idOrName + '" (peer_list shows known peers)');
  return found;
}

export function peerList() {
  return { peers: listPeers() };
}

export function peerClaim(projectPath, files, options = {}) {
  const dir = stateDir('peers');
  const file = join(dir, 'claims.json');
  const claims = readJson(file, []);
  const now = new Date().toISOString();
  for (const f of files) claims.push({ projectPath: resolve(projectPath), file: f, claimedAt: now, session: options.session || 'local' });
  writeJson(file, claims);
  return { projectPath: resolve(projectPath), claimed: files, totalClaims: claims.length };
}

export function peerSend(peerId, message) {
  const peer = peerFind(peerId);
  const dir = stateDir('peers');
  const inbox = join(dir, peer.id + '.inbox.jsonl');
  writeFileSync(inbox, JSON.stringify({ at: new Date().toISOString(), from: 'local', message }) + '\n', { flag: 'a' });
  return { peer: peer.id, sent: true, inbox, note: 'Peers read this inbox with peer_read; live Superbot chats are not messaged from the CLI.' };
}

// --- resume_when -------------------------------------------------------------
export async function resumeWhen(condition, options = {}) {
  const { timeoutMs = 60000, pollMs = 1000 } = options;
  const deadline = Date.now() + timeoutMs;
  const started = Date.now();
  const test = () => {
    if (condition.type === 'file') return existsSync(resolve(condition.path));
    if (condition.type === 'url') {
      return fetch(condition.url).then(async (r) => (condition.contains ? (await r.text()).includes(condition.contains) : r.ok)).catch(() => false);
    }
    if (condition.type === 'command') {
      const r = IS_WIN
        ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', condition.command], { encoding: 'utf8', timeout: 15000, windowsHide: true, windowsVerbatimArguments: true })
        : spawnSync('/bin/sh', ['-lc', condition.command], { encoding: 'utf8', timeout: 15000 });
      return (r.status ?? 1) === (condition.expectExit ?? 0);
    }
    throw new Error('resume_when condition.type must be file, url or command');
  };
  while (Date.now() < deadline) {
    const ok = await test();
    if (ok) return { resumed: true, condition, waitedMs: Date.now() - started };
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return { resumed: false, condition, waitedMs: Date.now() - started, timedOut: true };
}

// --- x_build -----------------------------------------------------------------
export function xBuild(spec = {}, options = {}) {
  const outDir = resolve(options.out || spec.out || join(stateDir('x-build'), (spec.name || 'app').replace(/[^A-Za-z0-9_-]+/g, '-').toLowerCase()));
  mkdirSync(outDir, { recursive: true });
  const name = spec.name || 'app';
  const html = spec.html || '<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + name + '</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:720px;margin:48px auto;padding:0 20px;color:#1a1a1a}h1{font-size:28px}</style></head><body><h1>' + name + '</h1><p>' + (spec.description || 'Built locally with sbt x-build.') + '</p></body></html>\n';
  writeFileSync(join(outDir, 'index.html'), html);
  for (const [file, content] of Object.entries(spec.files || {})) {
    const target = join(outDir, file);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  let published = false;
  const publishDir = options.publishDir || spec.publishDir || process.env.SBT_PUBLISH_DIR;
  if (publishDir) {
    mkdirSync(publishDir, { recursive: true });
    try { cpSync(outDir, publishDir, { recursive: true }); published = true; } catch { published = false; }
  }
  return { name, dir: outDir, indexPath: join(outDir, 'index.html'), preview: 'file://' + join(outDir, 'index.html'), published, publishDir: publishDir || null };
}

// --- adapter catalog / service_call / mcp_sign_in ---------------------------
const ADAPTERS = [
  { slug: 'http-get', description: 'GET a JSON or text URL and return the body', args: { url: 'https://example.com' } },
  { slug: 'http-post', description: 'POST a JSON body to a URL', args: { url: 'https://example.com', body: {} } },
  { slug: 'schedule-ics', description: 'Write an .ics calendar event file', args: { title: 'Event', start: '2026-01-01T10:00:00Z', end: '2026-01-01T11:00:00Z' } },
  { slug: 'write-file', description: 'Write a text file', args: { path: '/tmp/out.txt', content: '...' } },
];

export function searchToolsCatalog(query = '') {
  const q = String(query || '').toLowerCase();
  return { adapters: ADAPTERS.filter((a) => !q || a.slug.includes(q) || a.description.toLowerCase().includes(q)), note: 'Local built-in adapters only; the live Superbot catalog has many more.' };
}

export async function adapterCall(slug, args = {}) {
  if (slug === 'http-get') {
    const response = await fetch(args.url);
    return { slug, status: response.status, body: (await response.text()).slice(0, 20000) };
  }
  if (slug === 'http-post') {
    const response = await fetch(args.url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(args.headers || {}) }, body: JSON.stringify(args.body ?? {}) });
    return { slug, status: response.status, body: (await response.text()).slice(0, 20000) };
  }
  if (slug === 'schedule-ics') {
    const dir = stateDir('adapters');
    const file = join(dir, (args.title || 'event').replace(/[^A-Za-z0-9]+/g, '-').toLowerCase() + '.ics');
    const fmt = (d) => new Date(d).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    const ics = 'BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//superbot-tools//EN\nBEGIN:VEVENT\nUID:' + Date.now() + '@superbot-tools\nDTSTAMP:' + fmt(Date.now()) + '\nDTSTART:' + fmt(args.start || Date.now()) + '\nDTEND:' + fmt(args.end || args.start || Date.now()) + '\nSUMMARY:' + (args.title || 'Event') + '\nEND:VEVENT\nEND:VCALENDAR\n';
    writeFileSync(file, ics);
    return { slug, path: file };
  }
  if (slug === 'write-file') {
    mkdirSync(resolve(args.path, '..'), { recursive: true });
    writeFileSync(args.path, args.content || '');
    return { slug, path: resolve(args.path) };
  }
  throw new Error('unknown adapter "' + slug + '" (sbt adapters lists the local built-ins)');
}

export async function serviceCall(host, options = {}) {
  const planPath = options.plan;
  if (!planPath) throw new Error('service_call needs --plan <plan.json> containing an array of {method, url, headers, body} requests');
  const plan = JSON.parse(readFileSync(resolve(planPath), 'utf8'));
  const steps = Array.isArray(plan) ? plan : (plan.steps || []);
  const results = [];
  for (const step of steps) {
    const url = new URL(step.url || step.path, host).toString();
    const response = await fetch(url, { method: step.method || 'GET', headers: { 'User-Agent': 'superbot-tools/1.0', ...(step.headers || {}) }, body: step.body != null ? (typeof step.body === 'string' ? step.body : JSON.stringify(step.body)) : undefined });
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text.slice(0, 5000); }
    results.push({ url, status: response.status, body });
  }
  return { host, steps: results.length, results };
}

export function mcpSignIn(server) {
  return { server, started: false, note: 'MCP sign-in requires the live Superbot desktop session; this CLI has no MCP bridge.' };
}

export function agentRun(prompt, options = {}) {
  return delegate(prompt, { ...options, command: options.command });
}
