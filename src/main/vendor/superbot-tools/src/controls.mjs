// Memory, rules, skills, pinned context and chat controls as local files.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir, readJson, writeJson } from './state.mjs';

// --- standing rules (rule_edit) ---------------------------------------------
export function ruleEdit(action, text, options = {}) {
  const file = join(stateDir('rules'), 'rules.json');
  const rules = readJson(file, []);
  if (!action || action === 'list') return { rules };
  if (action === 'add' || action === 'set') {
    if (!text) throw new Error('usage: sbt rule add <text>');
    const existing = rules.find((r) => r.text === text);
    if (existing) return { rules, added: existing };
    const rule = { id: 'r' + (rules.length + 1), text, scope: options.scope || 'global', createdAt: new Date().toISOString() };
    rules.push(rule);
    writeJson(file, rules);
    return { rules, added: rule };
  }
  if (action === 'remove' || action === 'delete' || action === 'rm') {
    const next = rules.filter((r) => String(r.id) !== String(text) && r.text !== text);
    writeJson(file, next);
    return { rules: next, removed: rules.length - next.length };
  }
  throw new Error('unknown rule action: ' + action);
}

// --- skills (skill / skill_edit) --------------------------------------------
export function skillList() {
  const dir = stateDir('skills');
  return readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => ({ id: f.replace(/\.md$/, ''), path: join(dir, f) }));
}

export function skill(action, arg, options = {}) {
  const dir = stateDir('skills');
  if (!action || action === 'list') return { skills: skillList() };
  if (action === 'get' || action === 'load') {
    if (!arg) throw new Error('usage: sbt skill get <id>');
    const file = join(dir, arg.replace(/[^A-Za-z0-9_.-]+/g, '-') + '.md');
    if (!existsSync(file)) throw new Error('no saved skill "' + arg + '"');
    return { id: arg, path: file, instructions: readFileSync(file, 'utf8') };
  }
  if (action === 'save' || action === 'add') {
    if (!arg) throw new Error('usage: sbt skill save <id> <instructions>');
    const id = arg.replace(/[^A-Za-z0-9_.-]+/g, '-');
    const body = options.content || options.text || options.stdin;
    if (!body) throw new Error('skill save needs instructions in --content, third argument or stdin');
    const file = join(dir, id + '.md');
    writeFileSync(file, body.endsWith('\n') ? body : body + '\n');
    return { id, path: file, bytes: Buffer.byteLength(body) };
  }
  if (action === 'remove' || action === 'delete') {
    const file = join(dir, arg.replace(/[^A-Za-z0-9_.-]+/g, '-') + '.md');
    if (!existsSync(file)) return { removed: false };
    rmSync(file);
    return { removed: true, id: arg };
  }
  throw new Error('unknown skill action: ' + action);
}

// --- pinned context (pin_context) --------------------------------------------
export function pinContext(actionOrText, options = {}) {
  const file = join(stateDir('context'), 'pinned.json');
  const pinned = readJson(file, []);
  if (!actionOrText || actionOrText === 'list') return { pinned };
  if (actionOrText === 'clear') { writeJson(file, []); return { pinned: [] }; }
  let text = actionOrText;
  if (!text && options.file && existsSync(options.file)) text = readFileSync(options.file, 'utf8');
  if (!text) throw new Error('pass text or a file to pin');
  const entry = { text, pinnedAt: new Date().toISOString(), ...(options.label ? { label: options.label } : {}) };
  pinned.push(entry);
  writeJson(file, pinned);
  return { pinned };
}

// --- share_with_user / record_stop_order / ToolSearch -------------------------
export function shareWithUser(text) {
  if (!text) throw new Error('nothing to show');
  return { shared: true, text };
}

export function recordStopOrder(order) {
  const file = join(stateDir('stop-orders'), 'orders.json');
  const orders = readJson(file, []);
  const entry = { order: order || 'stop', recordedAt: new Date().toISOString() };
  orders.push(entry);
  writeJson(file, orders);
  return entry;
}

export function toolSearch(query, toolsList = []) {
  const q = String(query || '').toLowerCase().trim();
  if (!q) return { tools: toolsList.map((t) => t.name) };
  const scored = toolsList.map((t) => {
    const hay = (t.name + ' ' + t.description + ' ' + t.category).toLowerCase();
    const words = q.split(/\s+/).filter(Boolean);
    const score = words.reduce((n, w) => n + (hay.includes(w) ? 1 : 0), 0);
    return { name: t.name, about: t.description, score };
  }).filter((t) => t.score > 0).sort((a, b) => b.score - a.score);
  return { query: q, tools: scored.slice(0, 10).map((t) => t.name), matches: scored.slice(0, 10) };
}

export function memoryAddIfMissing(text) {
  const dir = stateDir();
  const file = join(dir, 'memory.json');
  const entries = readJson(file, []);
  if (entries.find((e) => e.text === text)) return entries;
  entries.push({ id: entries.length ? Math.max(...entries.map((e) => e.id)) + 1 : 1, text, addedAt: new Date().toISOString() });
  writeJson(file, entries);
  return entries;
}
