'use strict';
/**
 * Swarm mode: one big task split across several agents that work at the same time (the app's take on Claude Code's
 * ultracode). The controller lives in the main process and drives the agent engine over its HTTP API:
 *
 *   1. The person's message goes into the task (the chat's own session) with noReply, so it shows as their message.
 *   2. Plan: a planner session (agent swarm-plan, reads only) answers with a JSON plan: parts, their files, their order.
 *      In "Ask first" the swarm waits in phase 'review' until the person approves the plan or cancels it.
 *   3. Agents: one child session per part (agent swarm-worker), at most `atOnce` at a time, in dependency order. Every
 *      edit a worker wants comes here first (its session rule makes edits ask): allowed once when the file is one of its
 *      files and no other running worker holds it, refused with a short note otherwise. Other requests (commands) follow
 *      the approval mode: "Ask first" shows them to the person (agent status 'waiting', answered through answer()).
 *      A part gets the browser, the apps or pictures when its plan names them (`uses`). There is one browser and one
 *      mouse, so one part at a time holds each: another that needs it starts when that part has ended (`waitsOn`), and
 *      the parts that do not need it go on meanwhile.
 *      A swarm started in a chat works the same way; its files go into a folder of its own (baseOf).
 *   3b. Follow-ups: when a part failed, or a report says something is left, the lead reads all the reports in its own
 *      session and may add up to FOLLOW_PARTS parts (phase 'replanning'), at most FOLLOW_ROUNDS times. In "Ask first"
 *      the person says yes to them too, or skips them. So the plan reacts to what the agents find.
 *   4. Check (when on and files changed): one checker session reads the combined work and fixes small seams.
 *   5. Summary: the task's own session is prompted with the reports as a synthetic (hidden) part, so the summary lands
 *      as a normal answer in the conversation and follow-ups have the context.
 *
 * Nothing here talks to the window: snapshots go out through the 'update' event (throttled), see swarm-ipc.js.
 * Everything outside is injected (engine client, event source, clock, checkpoint function, model-call gate), so the
 * whole flow runs against a fake engine in test/swarm.test.js.
 *
 * Snapshot (what the viewer draws; also written to <dataDir>/<id>.json):
 * {
 *   id, sessionId, where, dir, task, goal, model: { providerID, modelID }, chatAgent,
 *   resumes (times it was continued), resumable (it ended with work left and can go on: resume()),
 *   phase: 'planning'|'review'|'running'|'replanning'|'checking'|'summarizing'|'done'|'stopped'|'failed',
 *   round (how many times the lead added parts), notes: [what the person told the whole swarm],
 *   reason: null|'stopped'|'cancelled'|'token cap'|'app closed'|'engine restarted'|'engine stopped'|'signed out'|'task deleted',
 *   error, approval: 'ask'|'auto'|'read', allowCommands, startedAt, endedAt,
 *   limits: { maxAgents, atOnce, tokenCap, check }, atOnceNow,
 *   tokens: { input, output, reasoning, cacheWrite, total }, tokenWarn,
 *   counts: { queued, running, waiting, done, failed, stopped, skipped }, waiting, checkpoint, stuck: [sessionId],
 *   agents: [{ id, role: 'lead'|'worker'|'check'|'summary', title, brief, kind, uses: [], scope: [], deps: [], sessionId,
 *              waitsOn: '' | 'browser'|'apps' (a queued part that waits for the one that holds it),
 *              status: 'queued'|'running'|'waiting'|'done'|'failed'|'stopped'|'skipped', startedAt, endedAt, tokens,
 *              tool: { name, target } | null, steps, report, error, retries,
 *              files: [] (changed), outside: [] (files outside its part it tried to change: refused, or changed
 *              without a question after an earlier "Always allow"),
 *              permission: { id, permission, title, patterns, command, url } | null,
 *              activity: [{ at, text }],
 *              round (0: the plan's, else the follow-up round that added it), replaced (false, or the follow-up round that took it over),
 *              say: '' | the last words it is writing (while it runs), sayKind: 'text'|'reasoning',
 *              todo: [{ text, status: 'pending'|'in_progress'|'completed'|'cancelled' }] (its own to-do list),
 *              changes: [{ file, add, del }] (lines, from the engine's own diffs), context (tokens its last call read),
 *              calls: { read, edit, run, search, web, act, other, failed }, marks: [[at, kind]] (its steps, for the timeline),
 *              spans: [[start, end | 0]] (its turns: when it really worked; 0 = still at it),
 *              told: [{ at, text }] (what the person told it),
 *              live: null | { state: 'model'|'tool'|'retry'|'restart', since, text, tries, seen } (while its turn
 *              runs: what it is at and since when; `seen` is its last sign of life) }],
 *   stallMs (an agent with no sign of life this long is cut and started again),
 *   conflicts: [{ file, agents: [agentId] }]
 * }
 *
 * A swarm never waits forever on one agent: an agent with no sign of life for stallMs (15 minutes) has its turn cut and
 * goes on in the same session (checkStalls). A swarm that stopped with work left (Stop, the app closing, an engine
 * restart, a failure) can be continued where it was (resume): finished parts keep their reports, the others go on in
 * their own sessions.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { swarmGrants, SWARM_USES } = require('./engine-config');

/** The engine agents (engine-config.js swarmAgents). Hidden from the Mode menu. */
const AGENT = { plan: 'swarm-plan', worker: 'swarm-worker', check: 'swarm-check' };
const TOKEN_CAPS = [500000, 1000000, 2000000, 5000000, 10000000];
const DEFAULTS = { maxAgents: 8, atOnce: 4, tokenCap: 2000000, check: true, followUps: true };
const RANGE = { maxAgents: [1, 16], atOnce: [1, 5] };
const ACTIVE = new Set(['planning', 'review', 'running', 'replanning', 'checking', 'summarizing']);
const FINAL = new Set(['done', 'stopped', 'failed']);
const ENDED = new Set(['done', 'failed', 'stopped', 'skipped']);
const BUSY = new Set(['running', 'waiting']);
const RESERVED = new Set(['lead', 'check', 'summary']);
// There is one browser window and one mouse: a part holds each of these alone, from its start to its end.
const ALONE = new Set(['browser', 'apps']);
const USE_WORDS = {
  browser: 'browser', web_browser: 'browser', site: 'browser', website: 'browser', apps: 'apps', app: 'apps', computer: 'apps', desktop: 'apps', mouse: 'apps',
  pictures: 'pictures', picture: 'pictures', images: 'pictures', image: 'pictures', video: 'pictures', videos: 'pictures', media: 'pictures',
};
const KINDS = ['research', 'edit', 'test', 'act'];
const STOP_REASONS = { stop: 'stopped', cancel: 'cancelled', cap: 'token cap' };
const MAX_TASK = 20000;
const KEEP = 200; // saved swarms kept on disk
const MAX_REPORT = 6000;
const MAX_TOLD = 4000;
// Follow-ups: how many times the lead may add parts, how many each time, and the most parts a swarm ever has.
const FOLLOW_ROUNDS = 2;
const FOLLOW_PARTS = 4;
const MOST_PARTS = 24;
// Past this share of its token cap a swarm adds nothing more: what is left goes to the check and the summary.
const FOLLOW_CAP = 0.7;
// After a "too many calls" answer the swarm works with one agent fewer; after this long without another it adds one back.
const SPEED_UP_MS = 2 * 60000;
const SAY_MS = 400; // an agent's streaming words go to the viewer at most this often

const PERSON_SAID_NO = 'The person did not allow this. Do without it, or say in your report what you needed.';
const REPORT = 'Did (what now exists or has happened, with links and file names), Checked (how), Needs you (only what the person must do), Left (anything undone)';
const NUDGE = `End your part now with your report: ${REPORT}.`;
// An agent with no sign of life this long (no tool call, no text, no step that worked) is stalled: the engine waiting
// out an error forever, a hung call. Its turn is cut and tried again in the same session, at most MAX_STALLS times.
const STALL_MS = 15 * 60000;
const MAX_STALLS = 2;
// After a stalled turn is aborted: how long to wait for the engine to say it is idle before going on without it.
const STALL_GRACE_MS = 60000;
const stallMinutes = (ms) => Math.max(1, Math.round(ms / 60000));
const TOLD = `The person watching this swarm sent you the message above while you worked. Take it into account now, within your part, then end with your report: ${REPORT}.`;
const TOLD_AFTER = `The person watching this swarm sent this after you gave your report. Do it now, within your part, then give your whole report again: ${REPORT}.`;
const TOLD_LEAD = 'The person watching this swarm sent this while you worked. Take it into account, then answer with only the JSON, as asked.';
const GO_ON = 'Go on with your part from where you left off: look at what is already done (the files, your earlier steps) before you change anything, and do not start over.';

const sid = () => `swm_${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;
const clean = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
// The engine's ids of a message and of a step in it (msg_..., prt_...): they go into a request's path.
const STEP_ID = /^[A-Za-z0-9_-]{4,120}$/;
const block = (s, n) => String(s == null ? '' : s).replace(/\r\n/g, '\n').trim().slice(0, n);
const realClock = { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t) };

/**
 * Whether a swarm that ended can go on (Continue): its plan was made (not refused), and something in it is left to do:
 * a part that did not finish (also in a swarm that got to its end without it), or the summary.
 */
function resumableOf(snap) {
  if (!snap || !['stopped', 'failed', 'done'].includes(snap.phase) || snap.reason === 'cancelled') return false;
  const agents = Array.isArray(snap.agents) ? snap.agents : [];
  const lead = agents.find((a) => a.role === 'lead');
  const workers = agents.filter((a) => a.role === 'worker');
  // The lead is past its plan once there are parts: one cut short while it looked again does not hold them back.
  if (!lead || (lead.status !== 'done' && !(snap.round > 0 || lead.looking)) || !workers.length) return false;
  const summary = agents.find((a) => a.role === 'summary');
  return workers.some((a) => a.status !== 'done' && !a.replaced) || !summary || summary.status !== 'done';
}

// ---------- limits ----------

/** The person's limits, clamped to what the app allows (maxAgents 1-16, atOnce 1-5, a token cap from the list). */
function clampLimits(l = {}) {
  const int = (v, [lo, hi], def) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.min(hi, Math.max(lo, Math.round(Number(v)))) : def);
  const cap = Number(l.tokenCap);
  return {
    maxAgents: int(l.maxAgents, RANGE.maxAgents, DEFAULTS.maxAgents),
    atOnce: int(l.atOnce, RANGE.atOnce, DEFAULTS.atOnce),
    tokenCap: TOKEN_CAPS.includes(cap) ? cap : DEFAULTS.tokenCap,
    check: l.check === undefined ? DEFAULTS.check : l.check !== false,
    followUps: l.followUps === undefined ? DEFAULTS.followUps : l.followUps !== false,
  };
}

/** 'ask' (Ask first), 'auto' (Don't ask) or 'read' (Read only), from either the app's or the engine's words. */
function approvalOf(v) {
  const x = String(v || '');
  if (x === 'auto' || x === 'always') return 'auto';
  if (x === 'read' || x === 'off') return 'read';
  return 'ask';
}

// ---------- paths and scopes ----------

const pathsFor = (platform) => (platform === 'win32' ? path.win32 : path.posix);
const keyOf = (rel, platform) => (platform === 'win32' ? rel.toLowerCase() : rel);

/**
 * A file the engine named (absolute, or relative to the folder) as { rel, key } inside `dir`, or null when it is
 * outside it. rel uses forward slashes; key is rel in lower case on Windows, for comparing.
 */
function relIn(dir, file, platform = process.platform) {
  if (typeof file !== 'string' || !file.trim()) return null;
  const p = pathsFor(platform);
  const root = p.resolve(dir);
  const abs = p.isAbsolute(file) ? p.resolve(file) : p.resolve(root, file);
  const rel = p.relative(root, abs);
  if (!rel || rel === '..' || rel.startsWith(`..${p.sep}`) || p.isAbsolute(rel)) return null;
  const fwd = rel.split(p.sep).join('/');
  return { rel: fwd, key: keyOf(fwd, platform) };
}

/** A plan's scope list: relative paths only (forward slashes, no '..', no drive or root); '.' means the whole folder. */
function cleanScope(list, platform = process.platform) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    if (typeof raw !== 'string') continue;
    let s = raw.trim().replace(/\\/g, '/');
    if (!s || s.length > 300) continue;
    if (/^[a-z]:/i.test(s) || s.startsWith('/') || s.startsWith('~')) continue;
    s = path.posix.normalize(s).replace(/^(\.\/)+/, '');
    if (s === '..' || s.startsWith('../')) continue;
    if (s === '.' || s === './' || s === '' || s === '*' || s === '**' || s === '**/*') s = '**';
    s = s.replace(/\/+$/, '');
    if (!out.some((x) => keyOf(x, platform) === keyOf(s, platform))) out.push(s);
    if (out.length >= 50) break;
  }
  return out;
}

function globRe(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** Whether a file key is one of the scope's: the file itself, anything under a folder, or a glob match. */
function inScope(key, scopeKeys) {
  return scopeKeys.some((s) => s === '**' || key === s || key.startsWith(`${s}/`) || (/[*?]/.test(s) && globRe(s).test(key)));
}

/** The files an edit request is about: edit/write name one (metadata.filepath), apply_patch lists them (metadata.files). */
function editFiles(req, dir, platform = process.platform) {
  const md = (req && req.metadata) || {};
  const names = [];
  if (Array.isArray(md.files)) {
    for (const f of md.files) {
      if (f && typeof f.filePath === 'string') names.push(f.filePath);
      if (f && typeof f.movePath === 'string') names.push(f.movePath);
    }
  }
  if (!names.length && typeof md.filepath === 'string' && pathsFor(platform).isAbsolute(md.filepath)) names.push(md.filepath);
  if (!names.length) for (const p of Array.isArray(req && req.patterns) ? req.patterns : []) if (typeof p === 'string' && p && p !== '*') names.push(p);
  return names.map((f) => ({ name: f, at: relIn(dir, f, platform) }));
}

// ---------- the plan ----------

/** The JSON the planner wrote: the last ```json block, else any fenced block, else the outermost braces. */
function parsePlan(text) {
  const s = String(text || '');
  const tries = [];
  const fenced = [...s.matchAll(/```(?:json|JSON)?\s*\n?([\s\S]*?)```/g)].map((m) => m[1]);
  for (let i = fenced.length - 1; i >= 0; i--) tries.push(fenced[i]);
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) tries.push(s.slice(a, b + 1));
  for (const t of tries) {
    for (const body of [t, t.replace(/,\s*([}\]])/g, '$1')]) {
      try {
        const v = JSON.parse(body.trim());
        if (v && typeof v === 'object' && !Array.isArray(v) && Array.isArray(v.tasks)) return v;
        if (Array.isArray(v) && v.length && typeof v[0] === 'object') return { tasks: v };
      } catch {}
    }
  }
  return null;
}

/**
 * A plan the controller can run: 1..maxAgents parts, unique ids, dependencies only on known parts and never in a
 * cycle (the edge that would close one is dropped), relative scopes. Returns null when no part is left.
 */
/** What a plan's part may be given: the known names this computer has; an `act` that names nothing gets the browser. */
function usesOf(t, kind, scope, can) {
  const named = Array.isArray(t.uses) ? t.uses : typeof t.uses === 'string' ? t.uses.split(/[,\s]+/) : null;
  const uses = new Set((named || []).map((x) => USE_WORDS[String(x).trim().toLowerCase().replace(/[\s-]+/g, '_')]).filter(Boolean));
  if (!named && kind === 'act' && !scope.length) uses.add('browser');
  return SWARM_USES.filter((x) => uses.has(x) && can[x]);
}

/** The folder a chat's swarm keeps its files in (a chat has no folder of its own); '' in a project. */
const baseOf = (s) => (s.where === 'chat' ? `swarm-${s.id.replace(/^swm_/, '')}` : '');
const underBase = (scope, base) => (base ? [...new Set(scope.map((x) => (x === '**' || x === base ? base : x.startsWith(`${base}/`) ? x : `${base}/${x}`)))] : scope);

function validatePlan(raw, { maxAgents = DEFAULTS.maxAgents, task = '', readOnly = false, platform = process.platform, taken = [], prefix = 't', can = {}, base = '' } = {}) {
  if (!raw || !Array.isArray(raw.tasks)) return null;
  const items = raw.tasks.filter((t) => t && typeof t === 'object').slice(0, maxAgents);
  if (!items.length) return null;
  const ids = new Map(); // the planner's id -> ours
  const used = new Set([...taken].map((x) => String(x).toLowerCase()));
  const tasks = items.map((t, i) => {
    let id = clean(t.id, 40).replace(/[^\w-]/g, '').slice(0, 24);
    if (!id || used.has(id.toLowerCase()) || RESERVED.has(id.toLowerCase())) {
      let n = i + 1;
      while (used.has(`${prefix}${n}`)) n++;
      id = `${prefix}${n}`;
    }
    used.add(id.toLowerCase());
    if (t.id != null && !ids.has(String(t.id))) ids.set(String(t.id), id);
    const title = clean(t.title || t.name, 60) || `Part ${i + 1}`;
    const scope = readOnly ? [] : underBase(cleanScope(t.scope || t.files, platform), base);
    const kind = readOnly ? 'research' : KINDS.includes(t.kind) ? t.kind : scope.length ? 'edit' : Array.isArray(t.uses) && t.uses.length ? 'act' : 'research';
    const uses = readOnly ? [] : usesOf(t, kind, scope, can);
    return { id, title, brief: block(t.brief || t.prompt || t.description || title, 4000), scope, kind, uses, rawDeps: Array.isArray(t.deps) ? t.deps : Array.isArray(t.depends_on) ? t.depends_on : [] };
  });
  // Dependencies: known ids only, no self, and no edge that closes a cycle (checked against the edges kept so far).
  const edges = new Map(tasks.map((t) => [t.id, []]));
  const reaches = (from, to, seen = new Set()) => {
    if (from === to) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return (edges.get(from) || []).some((n) => reaches(n, to, seen));
  };
  for (const t of tasks) {
    for (const d of t.rawDeps) {
      const dep = ids.get(String(d));
      if (!dep || dep === t.id || edges.get(t.id).includes(dep)) continue;
      if (reaches(dep, t.id)) continue; // dep already (indirectly) waits for t
      edges.get(t.id).push(dep);
    }
  }
  return {
    goal: clean(raw.goal, 300) || clean(task, 300),
    check: raw.check !== false,
    tasks: tasks.map(({ rawDeps, ...t }) => ({ ...t, deps: edges.get(t.id) })),
  };
}

/** One part with the whole task: what runs when the planner gives nothing usable. */
function fallbackPlan(task, readOnly, { can = {}, base = '' } = {}) {
  return { goal: clean(task, 300), check: true, fallback: true, tasks: [{ id: 't1', title: clean(task.split('\n')[0], 60) || 'The whole task', brief: block(task, 4000), scope: readOnly ? [] : underBase(['**'], base), kind: readOnly ? 'research' : 'edit', uses: readOnly ? [] : SWARM_USES.filter((x) => can[x]), deps: [] }] };
}

// ---------- prompts ----------

/** What a plan may give a part, for the lead: only what this computer has. */
function usesText(s) {
  const has = [
    s.can.browser && '"browser" (Exyle\'s own browser, with the sites the person signed in to there: open pages, click, type, fill in and send forms, upload)',
    s.can.apps && '"apps" (open and use the apps on this computer with the mouse and keyboard)',
    s.can.pictures && '"pictures" (make pictures and short videos)',
  ].filter(Boolean);
  return has.length ? `- "uses": what the part needs besides its files, commands, web search and reading web pages: ${has.join(', ')}. [] when it needs none of these.
${s.can.browser || s.can.apps ? '- One part at a time holds the browser, and one the apps. So give each site or errand that needs them to one part, and put what does not need them (texts, pictures, files, looking things up) in parts that run meanwhile.\n' : ''}` : '';
}

/** What makes a plan one that gets the task done, for a swarm that may act. */
const DO_IT = `- The person wants the task done, not described. When they ask for something to happen or exist (make, fix, set up, send, post, fill in, order, move, collect), plan parts that do it and leave the result in place. A part that only writes a plan, a strategy or advice is right only when that is what they asked for.
- When something must be found out first, let the part that does the work find it out, or make it one short part the others depend on.
- Signing in, making an account, solving a CAPTCHA, giving a code and paying are the person's to do: plan the work around them, never as a part.
`;

const placeText = (s) => (baseOf(s)
  ? `There is no project folder: the task was given in a chat. Files the parts make go under "${baseOf(s)}/" (start every scope with it).`
  : 'Look at the folder as much as you need (read, grep, glob, list). Change nothing.');

function planSystem(s) {
  const read = s.approval === 'read';
  return `You are the planner of a swarm: several agents that work on one task at the same time, in the same folder, each on its own part.
${placeText(s)}
Then split the task into parts that can run at the same time:
- 1 to ${s.limits.maxAgents} parts. Use fewer for a small task: one part is fine.
${read ? '' : DO_IT}- Each part has "id" (short, like "a1"), "title" (under 60 characters, what it does), "brief" (exactly what to do and what must be there at the end, specific enough for someone new to it), "scope" (the files or folders the part may change, relative to the folder; [] for a part that changes no files), "deps" (ids of the parts that must finish first) and "kind" ("act" for doing something on a website, in an app or with a command, "edit", "test", or "research" for finding something out).
${read ? '' : usesText(s)}- Parts that run at the same time must not share files. If two parts must change the same file, make one depend on the other.
- A new file belongs in the scope of the part that makes it (a folder in a scope covers the files in it).
- Leave tests and builds for the end: a last part that depends on the others, or the final check.
- "check": true when the parts change files that must work together.
${s.approval === 'read' ? '- This swarm only reads: every part has "scope": [] and "kind": "research".\n' : ''}Answer with only the JSON, in one \`\`\`json block, nothing else:
\`\`\`json
{"goal":"...","tasks":[{"id":"a1","title":"...","brief":"...","scope":["${baseOf(s) || 'src'}/a.ts"],"deps":[],"kind":"edit"${read ? '' : ',"uses":[]'}}],"check":true}
\`\`\``;
}

function scopeText(scope) {
  if (!scope.length) return 'none (this part changes no files)';
  return scope.map((x) => (x === '**' ? 'any file in the folder' : x)).join(', ');
}

/** What is left, from a report's "Left:" part, or '' when it says nothing is. */
function leftOf(report) {
  const m = /(?:^|\n|[.;]\s+)[\s#*_>-]*left(?: undone| to do| over)?[\s*_]*(?::|\n)[\s*_]*([\s\S]*?)(?=\n[\s#*_>-]*(?:changed|checked|fixed|did|needs you)[\s*_]*(?::|\n)|$)/i.exec(String(report || ''));
  if (!m) return '';
  const t = clean(m[1].replace(/^[\s*_>-]+/, ''), 600);
  return !t || /^(none|nothing|n\/a|not applicable|no (open|further|remaining|known|other|outstanding|more|issues?|work|items?))\b|^(no|-+)\W*$/i.test(t) ? '' : t;
}

/** Whether a swarm that may act was planned as nothing but looking things up, and that is all its parts did. */
function onlyTalked(s) {
  if (s.approval === 'read' || s.round) return false;
  return [...s.agents.values()].every((a) => a.role !== 'worker' || (a.kind === 'research' && a.status === 'done' && !a.files.size && !a.calls.edit && !a.calls.act));
}

/** The lead's second look: what the parts reported, and what may be added. */
function followSystem(s, room) {
  return `You planned a swarm: several agents that work on one task in the same folder, each on its own part. They have finished. Decide whether anything the task needs is still missing.
Add parts only for that: a part that failed or was skipped, something a report says is left and the task needs, something that was only planned or described though the person asked for it to be done, or something the person asked for since. Do not redo finished work, and add nothing that is only nice to have. Most swarms need nothing more.
- What a report lists under "Needs you" waits for the person: add no part for it.
- 0 to ${room} parts, in the same form as your plan: "id", "title", "brief" (say what went wrong before and how to avoid it), "scope", "deps" (only ids of the parts you add now), "kind"${s.approval === 'read' ? '' : ', "uses"'}.
${s.approval === 'read' ? '' : usesText(s)}- "replaces": the ids of failed or skipped parts these new parts take over.
- Look at the folder first if you need to. Change nothing.
${s.approval === 'read' ? '- This swarm only reads: every part has "scope": [] and "kind": "research".\n' : ''}Answer with only the JSON, in one \`\`\`json block. When nothing is missing: {"tasks":[]}
\`\`\`json
{"tasks":[{"id":"f1","title":"...","brief":"...","scope":["${baseOf(s) || 'src'}/a.ts"],"deps":[],"kind":"edit"${s.approval === 'read' ? '' : ',"uses":[]'}}],"replaces":["a2"]}
\`\`\``;
}

function followText(s) {
  const workers = [...s.agents.values()].filter((a) => a.role === 'worker');
  return `The task:\n${block(s.task, 4000)}\n\nWhat each part reported:\n${workers.map((a) => `[${a.id}] ${partLine(a)}`).join('\n\n')}${s.notes.length ? `\n\nWhat the person said meanwhile:\n${s.notes.map((n) => `- ${n.text}`).join('\n')}` : ''}\n\n${onlyTalked(s) ? 'So far no part changed, made or did anything: they only looked things up and wrote reports. If the person asked only to find something out or to get advice, nothing is missing. If they asked for something to be done, add the parts that do it now.' : 'What, if anything, is still missing?'}`;
}

/** What a part was given beyond files and commands, and how to use it. */
function givenText(a) {
  const out = [];
  if (a.uses.includes('browser')) out.push('- You have the browser (the web_browser_ tools), and no other agent uses it now. Start with a new tab (web_browser_tabs) and work there. Look at the page (web_browser_snapshot) before you act and again after, so you know each step worked. Leave a tab open only when it waits for the person.');
  if (a.uses.includes('apps')) out.push('- You have the apps on this computer (the computer_ tools), and no other agent uses them now. Look (computer_snapshot) before and after each step.');
  if (a.uses.includes('pictures')) out.push('- You can make pictures and short videos (media_create_image, media_make_video). They cost the person allowance: make the ones your part needs, not variants. Name them in your report.');
  return out.length ? `${out.join('\n')}\n` : '';
}

/** How a part acts for the person where others see it. */
const FOR_THE_PERSON = `- Where others see it (a website, a message, a form), you act for the person: use accounts they are signed in to, say only what is true, and send, post or submit only what the task asks for, once.
- Leave these to the person: signing in, making an account, a CAPTCHA, a code, paying, and anything a site does not allow an agent to do. Do not try to get around them. Get everything up to that step ready, put the step under "Needs you" with the address, and go on with the rest.
`;

function workerSystem(s, a) {
  const read = s.approval === 'read';
  const others = [...s.agents.values()].filter((o) => o.role === 'worker' && o.id !== a.id && !o.replaced);
  const before = a.deps.map((d) => s.agents.get(d)).filter((d) => d && d.report);
  // The rest of what is finished, in a line or two each: a later part knows what earlier ones found and changed.
  const finished = others.filter((o) => o.status === 'done' && o.report && !before.includes(o));
  return `You are one agent in a swarm: several agents work on one task at the same time, in the same folder.
The whole task: ${s.goal || clean(s.task, 300)}
Your part: ${a.title}
Files you may change: ${scopeText(a.scope)}
${others.length ? `The other parts (their files are not yours to change):\n${others.map((o) => `- ${o.title}: ${scopeText(o.scope)}`).join('\n')}\n` : ''}${before.length ? `What the parts before yours reported:\n${before.map((d) => `- ${d.title}: ${block(d.report, 1500)}`).join('\n')}\n` : ''}${finished.length ? `Also finished so far:\n${finished.map((d) => `- ${d.title}: ${clean(d.report, 400)}`).join('\n')}\n` : ''}${s.notes.length ? `What the person told the whole swarm:\n${s.notes.map((n) => `- ${n.text}`).join('\n')}\n` : ''}Rules:
- If your part takes three steps or more, write a short to-do list first and keep it current: the person follows your progress on it.
- Change only your files. Do not undo, redo or reformat another agent's work.
- If you need a change outside your files, do not make it: say so in your report.
- Do not ask the person questions; decide sensibly and say what you assumed.
${read ? '- This swarm only reads: find out what your part asks and report it. Change nothing.\n' : `- Do your part with your tools; do not write about how it could be done. It is finished when the result exists: the file is written, the page shows it, the command ran.
- Say something is done only when you did it and saw that it worked. Say plainly what did not work.
${givenText(a)}${FOR_THE_PERSON}`}- Stay on your part and finish it.
End with a short report in plain text:
${read ? 'Found: what you found, with sources.' : 'Did: what now exists or has happened, with links and file names (or "nothing").'}
Checked: what you checked and how.
${read ? '' : 'Needs you: only what the person must do themselves, with the address (leave this line out when there is nothing).\n'}Left: anything left undone or needed from another part.`;
}

const CHECK_SYSTEM = `You check the work of a swarm: several agents just changed this folder at the same time, each on its own part.
Read the changed files. Fix small problems where the parts meet (imports, names, shared formats). Run the project's tests or build if there is an obvious way to.
Do not redo or undo an agent's work, and do not start new work.
End with a short report: Checked: what you checked. Fixed: what you fixed. Left: what is still wrong.`;

const SUMMARY_SYSTEM = `A swarm of agents just worked on the person's last request in this conversation. Their reports are in the last message, which the person does not see.
Answer the person now. Start with what was really done, with its links and file names, then what was checked and what is left or failed. If a report has "Needs you" steps, end with them as a short list with the addresses. Never present a plan, a draft or advice as something done: when nothing was carried out, say so first and say why. Short and plain: a few lines or a short list. Do not call tools.`;

function partLine(a) {
  const st = a.replaced ? 'did not finish; a later part took it over' : { done: 'done', failed: 'failed', stopped: 'stopped', skipped: 'skipped', queued: 'not started', running: 'stopped', waiting: 'stopped' }[a.status] || a.status;
  const body = a.report ? block(a.report, 2500) : a.error ? `Error: ${clean(a.error, 400)}` : '(no report)';
  return `Part "${a.title}" (${st})${a.files.size ? `, changed ${[...a.files].join(', ')}` : ''}${a.outside.size ? `, tried files outside its part: ${[...a.outside].join(', ')}` : ''}:\n${body}`;
}

function checkText(s) {
  const workers = [...s.agents.values()].filter((a) => a.role === 'worker');
  const files = [...new Set(workers.flatMap((a) => [...a.files]))];
  const conflicts = [...s.conflicts.values()].map((c) => `${c.file}: ${[...c.agents].map((id) => (s.agents.get(id) || {}).title || id).join(', ')}`);
  return `The task: ${s.goal || clean(s.task, 300)}

What each part reported:
${workers.map(partLine).join('\n\n')}

Files changed: ${files.length ? files.join(', ') : 'none'}
${s.notes.length ? `What the person told the agents meanwhile: ${s.notes.map((n) => n.text).join(' / ')}\n` : ''}${conflicts.length ? `Files more than one part wanted: ${conflicts.join('; ')}\n` : ''}Check the combined work now.`;
}

function summaryText(s, note) {
  const nodes = [...s.agents.values()].filter((a) => a.role === 'worker' || (a.role === 'check' && a.status !== 'skipped' && a.status !== 'queued'));
  const done = nodes.filter((a) => a.role === 'worker' && a.status === 'done').length;
  const all = nodes.filter((a) => a.role === 'worker').length;
  return `<swarm-reports>
Task: ${block(s.task, 2000)}
Result: ${done} of ${all} parts done.${note ? ` ${note}` : ''}${baseOf(s) && nodes.some((a) => a.files.size) ? `
The files are in ${path.join(s.dir, baseOf(s))}` : ''}

${nodes.map(partLine).join('\n\n')}${s.notes.length ? `\n\nWhat the person told the agents meanwhile:\n${s.notes.map((n) => `- ${n.text}`).join('\n')}` : ''}
</swarm-reports>
Write the answer to the person now.`;
}

// ---------- engine shapes ----------

function msgTokens(info) {
  const t = (info && info.tokens) || {};
  const c = t.cache || {};
  const n = (x) => (Number.isFinite(x) && x > 0 ? x : 0);
  return { input: n(t.input), output: n(t.output), reasoning: n(t.reasoning), cacheWrite: n(c.write) };
}
const sumTokens = (t) => t.input + t.output + t.reasoning + t.cacheWrite;

/** An engine error worth one more try: 429, 5xx, a network failure. Stops and refusals are not. */
function transient(err) {
  if (!err) return false;
  const d = err.data || {};
  if (/abort/i.test(String(err.name || ''))) return false;
  const status = Number(d.statusCode || d.status || err.status) || 0;
  if (status === 403 || status === 401 || status === 402 || status === 400) return false;
  if (status === 429 || status >= 500 || d.isRetryable === true) return true;
  return /\b429\b|rate.?limit|too many|overloaded|capacity|timed? ?out|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|fetch failed|network/i.test(String(d.message || err.message || ''));
}
/** The account's limits (the gateway's 429s: too many at once, too many a minute). */
const is429 = (err) => Boolean(err) && (Number((err.data || {}).statusCode) === 429 || /\b429\b|too many|rate.?limit|at the same time/i.test(String((err.data || {}).message || err.message || '')));
const errText = (err) => clean((err && ((err.data && err.data.message) || err.message || err.name)) || 'The agent stopped on an error.', 400);

const TOOL_WORDS = { read: 'Read', edit: 'Edited', write: 'Wrote', apply_patch: 'Changed', patch: 'Changed', bash: 'Ran', grep: 'Searched for', glob: 'Looked for', list: 'Listed', webfetch: 'Fetched', search_web: 'Searched the web for', todowrite: 'Updated its plan', skill: 'Used a skill',
  web_browser_navigate: 'Opened', web_browser_click: 'Clicked', web_browser_type: 'Typed in', web_browser_fill_form: 'Filled in a form', web_browser_select_option: 'Picked in',
  web_browser_press_key: 'Pressed', web_browser_file_upload: 'Uploaded a file', web_browser_snapshot: 'Looked at the page', web_browser_find: 'Looked for something on the page',
  web_browser_take_screenshot: 'Took a picture of the page', web_browser_tabs: 'Changed tabs', web_browser_wait_for: 'Waited for the page', web_browser_navigate_back: 'Went back a page',
  computer_snapshot: 'Looked at an app', computer_list_windows: 'Looked at the open windows', computer_click: 'Clicked in an app', computer_type_text: 'Typed in an app',
  computer_press_key: 'Pressed', computer_scroll: 'Scrolled in an app', computer_launch: 'Opened', media_create_image: 'Made a picture:', media_make_video: 'Made a video:',
  sbt_fetch_url: 'Fetched', sbt_fetch_urls: 'Fetched several pages', sbt_fetch_or_scrape: 'Read', sbt_web_search: 'Searched the web for', sbt_deep_research: 'Researched' };
/** What a step that acts asks for in "Ask first", in words. */
const TOOL_ASKS = {
  web_browser_navigate: 'Open a page in the browser', web_browser_click: 'Click in the browser', web_browser_type: 'Type in the browser', web_browser_fill_form: 'Fill in a form in the browser',
  web_browser_select_option: 'Pick an option in the browser', web_browser_press_key: 'Press a key in the browser', web_browser_file_upload: 'Upload a file in the browser', web_browser_drag: 'Drag in the browser',
  web_browser_drop: 'Drop a file in the browser', web_browser_handle_dialog: 'Answer a message box in the browser', web_browser_evaluate: 'Run a script on the page in the browser',
  computer_click: 'Click in an app', computer_type_text: 'Type in an app', computer_press_key: 'Press a key in an app', computer_scroll: 'Scroll in an app', computer_launch: 'Open an app',
};

/** What a tool part is doing, in a few words: { name, target }. */
function toolView(part, dir, platform) {
  const input = (part.state && part.state.input) || {};
  // What was typed is left out (it can be private): the field's name says enough.
  let target = input.filePath || input.path || input.command || input.pattern || input.url || input.query || input.description || input.element || input.prompt || input.key || input.keys || '';
  if (typeof target !== 'string') target = '';
  const at = (input.filePath || input.path) && relIn(dir, String(input.filePath || input.path), platform);
  if (at) target = at.rel;
  return { name: String(part.tool || 'tool'), target: clean(target, 120) };
}

const CALL_KIND = { read: 'read', list: 'read', edit: 'edit', write: 'edit', apply_patch: 'edit', patch: 'edit', bash: 'run', grep: 'search', glob: 'search', webfetch: 'web', search_web: 'web' };
// The steps that do something outside the files: on a page, in an app, a picture or video made, a connector's call.
const ACTS = /^(web_browser_(navigate|click|type|fill_form|select_option|drag|drop|file_upload|press_key|handle_dialog|evaluate)|computer_(click|type_text|press_key|scroll|launch)|media_(create_image|make_video)|x_.+)$/;
const callKind = (name) => CALL_KIND[name] || (ACTS.test(name) ? 'act' : /^sbt_.*search/.test(name) ? 'search' : /^(web_browser_|sbt_)/.test(name) ? 'web' : 'other');
const noCalls = () => ({ read: 0, edit: 0, run: 0, search: 0, web: 0, act: 0, other: 0, failed: 0 });

/** The end of what an agent is writing, in one line that starts at a sentence or a word. '' for code and JSON. */
function lastWords(text, max = 180) {
  let s = String(text || '').slice(-4000);
  if ((s.match(/```/g) || []).length % 2) s = s.slice(0, s.lastIndexOf('```'));
  s = s.replace(/```[\s\S]*?```/g, ' ').replace(/[*_`#>|]+/g, '').replace(/\s+/g, ' ').trim();
  if (!s || /^[[{]/.test(s)) return '';
  if (s.length <= max) return s;
  const tail = s.slice(-max);
  const at = tail.search(/[.!?:]\s+\S/);
  if (at >= 0 && at < max * 0.6) return tail.slice(at + 1).trim();
  return `\u2026${tail.slice(tail.indexOf(' ') + 1)}`;
}

/** An agent's to-do list, as its todowrite tool keeps it. */
function todoList(list) {
  return (Array.isArray(list) ? list : []).slice(0, 30).map((t) => ({
    text: clean(t && (t.content || t.text), 160),
    status: ['pending', 'in_progress', 'completed', 'cancelled'].includes(t && t.status) ? t.status : 'pending',
  })).filter((t) => t.text);
}

/** Lines a finished edit added and took away, by file name: from the engine's own diff, or a new file's length. */
function linesOf(part) {
  const st = part.state || {};
  const md = st.metadata || {};
  const input = st.input || {};
  const n = (x) => (Number.isFinite(x) && x > 0 ? Math.floor(x) : 0);
  const out = [];
  if (md.filediff && typeof md.filediff === 'object') out.push({ name: md.filediff.file || input.filePath, add: n(md.filediff.additions), del: n(md.filediff.deletions) });
  else if (Array.isArray(md.files)) for (const f of md.files) out.push({ name: f && (f.movePath || f.filePath || f.file), add: n(f && f.additions), del: n(f && f.deletions) });
  else if (part.tool === 'write' && md.exists === false && typeof input.content === 'string') out.push({ name: input.filePath || md.filepath, add: input.content ? input.content.replace(/\n$/, '').split('\n').length : 0, del: 0 });
  return out.filter((x) => typeof x.name === 'string' && x.name && (x.add || x.del));
}

/** The activity line of a finished tool step ("Ran npm test", "Read src/a.ts (did not work)"). */
function toolLine(view, status) {
  const words = TOOL_WORDS[view.name] || `Used ${view.name}`;
  return clean(status === 'error' ? `${words} ${view.target} (did not work)` : `${words} ${view.target}`, 200);
}

// One step's output can be larger than everything else a swarm keeps: the viewer gets its start and its end.
const DETAIL_CHARS = 24000;
const FIELD_CHARS = 6000;
function clip(text, max) {
  const s = String(text == null ? '' : text);
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return `${s.slice(0, head)}\n\n[... ${(s.length - max).toLocaleString('en-US')} characters left out ...]\n\n${s.slice(-tail)}`;
}

/** What one tool step did, for a row the person opens: what it was given, what came back, how it ended. */
function partDetail(part) {
  const st = (part && part.state) || {};
  const input = st.input && typeof st.input === 'object' ? st.input : {};
  const md = st.metadata && typeof st.metadata === 'object' ? st.metadata : {};
  const fields = [];
  for (const [k, v] of Object.entries(input)) {
    if (v == null || v === '' || fields.length >= 12) continue;
    const text = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v, null, 1);
    fields.push({ name: clean(k, 40), text: clip(text, FIELD_CHARS) });
  }
  const out = typeof st.output === 'string' ? st.output : typeof md.output === 'string' ? md.output : '';
  const err = st.status === 'error' ? (typeof st.error === 'string' ? st.error : errText(st.error)) : '';
  return {
    tool: String(part.tool || 'tool'),
    status: st.status === 'error' ? 'error' : 'completed',
    title: clean(st.title, 200),
    input: fields,
    output: clip(out, DETAIL_CHARS),
    outputChars: out.length,
    error: clip(err, FIELD_CHARS),
    exit: Number.isFinite(md.exit) ? md.exit : null,
    start: Number(st.time && st.time.start) || 0,
    end: Number(st.time && st.time.end) || 0,
  };
}

/** Steps on a page or in an app: "Allow commands" does not cover them. */
const handsOn = (permission) => /^(web_|computer_)/.test(String(permission || ''));

function permView(req, tool = null) {
  const md = req.metadata || {};
  const patterns = (Array.isArray(req.patterns) ? req.patterns : []).map((p) => clean(p, 200)).slice(0, 10);
  const command = typeof md.command === 'string' ? clean(md.command, 400) : req.permission === 'bash' ? patterns.join(' ') : '';
  const url = typeof md.url === 'string' ? clean(md.url, 400) : req.permission === 'webfetch' ? patterns[0] || '' : '';
  const title = req.permission === 'bash' ? `Run: ${command}` : req.permission === 'webfetch' ? `Open a web page: ${url}` : req.permission === 'read' ? `Read ${patterns.join(', ')}`
    : req.permission === 'external_directory' ? `Work outside the folder: ${patterns.join(', ')}` : req.permission === 'doom_loop' ? 'Keep trying after the same step failed several times' : TOOL_ASKS[req.permission] ? `${TOOL_ASKS[req.permission]}${tool && tool.name === req.permission && tool.target ? `: ${tool.target}` : ''}` : `Use ${req.permission}`;
  return { id: req.id, permission: String(req.permission || ''), title: clean(title, 300), patterns, command, url };
}

// ---------- the controller ----------

class SwarmController extends EventEmitter {
  /**
   * @param {{
   *   engine: { request(method: string, path: string, body?: any, query?: object): Promise<any> },
   *   events?: { on(type: 'event', fn: (ev: any) => void): any },
   *   clock?: { now(): number, setTimeout(fn: Function, ms: number): any, clearTimeout(t: any): void },
   *   checkpoint?: (dir: string, sessionId: string) => Promise<boolean>,
   *   gate?: { markSwarm(sessionId: string): void, stop(sessionId: string): void },
   *   tier?: () => Promise<string> | string,
   *   dataDir?: string, platform?: string,
   *   retryMs?: number, reconcileMs?: number, reconcileRounds?: number, updateMs?: number, watchMs?: number, refuseHoldMs?: number,
   * }} o
   */
  constructor({ engine, events, clock = realClock, checkpoint = async () => false, gate = null, tier = () => 'unknown', can = () => ({}), dataDir = '', platform = process.platform, retryMs = 5000, reconcileMs = 500, reconcileRounds = 20, updateMs = 100, watchMs = 4000, refuseHoldMs = 200, stallMs = STALL_MS, stallGraceMs = STALL_GRACE_MS }) {
    super();
    this.refuseHoldMs = refuseHoldMs;
    this.stallMs = stallMs;
    this.stallGraceMs = stallGraceMs;
    this.resuming = new Set();
    this.engine = engine;
    this.clock = clock;
    this.checkpoint = checkpoint;
    this.gate = gate;
    this.tier = tier;
    this.can = can; // what this computer has for a part: { browser, apps, pictures }
    this.dataDir = dataDir;
    this.platform = platform;
    this.retryMs = retryMs;
    this.reconcileMs = reconcileMs;
    this.reconcileRounds = reconcileRounds;
    this.updateMs = updateMs;
    this.watchMs = watchMs;
    this.swarms = new Map(); // id -> swarm (this run of the app)
    this.history = new Map(); // id -> snapshot (earlier runs, from disk)
    this.bySession = new Map(); // engine session id -> { swarm, agent, role }
    this.chains = new Map(); // session id -> promise: permission replies go out in order
    if (dataDir) this.load();
    if (events && typeof events.on === 'function') events.on('event', (ev) => this.onEvent(ev));
  }

  // ---------- public calls ----------

  /**
   * Start a swarm in a task. o: { sessionId, text, dir, where: 'chat'|'project', agent, model, approval, limits }.
   * Returns the first snapshot; the work goes on in the background.
   */
  async start(o = {}) {
    const sessionId = String(o.sessionId || '');
    if (!/^ses_[\w-]+$/.test(sessionId) || /^ses_lk/.test(sessionId)) throw new Error('Open a task first. Swarm runs in an Exyle task.');
    const text = block(o.text, MAX_TASK);
    if (!text) throw new Error('Describe the task first.');
    const modelID = String((o.model && (o.model.modelID || o.model.id)) || o.model || 'exyle');
    if (/^linked:/.test(modelID) || !/^[\w.:\/@+-]{1,120}$/.test(modelID)) throw new Error('Swarm works with Exyle models only. Pick one in the Model menu.');
    if (!o.dir) throw new Error('Open a folder first.');
    const busyHere = () => {
      for (const s of this.swarms.values()) if (s.sessionId === sessionId && ACTIVE.has(s.phase)) throw new Error('A swarm is already working in this task. Stop it first.');
    };
    busyHere();
    const tier = String((await this.tier()) || 'unknown');
    if (tier === 'free') throw new Error('Swarm needs a paid plan.');
    // Again after the wait: two starts at the same moment (a double click) make one swarm, not two in one task.
    busyHere();
    // A swarm in a chat acts like one in a folder; Read only, Plan mode, and Chat mode picked in a folder only read.
    const readOnly = approvalOf(o.approval) === 'read' || o.agent === 'plan' || (o.agent === 'chat' && o.where !== 'chat');
    const limits = clampLimits(o.limits);
    const now = this.clock.now();
    const s = {
      id: sid(), sessionId, dir: String(o.dir), where: o.where === 'chat' ? 'chat' : 'project', task: text, goal: '',
      phase: 'planning', reason: null, error: '', approval: readOnly ? 'read' : approvalOf(o.approval), allowCommands: false,
      startedAt: now, endedAt: null, limits, atOnceNow: limits.atOnce, slowAt: 0, saySent: 0, sayTimer: null, round: 0, followDone: false, notes: [],
      can: { ...this.can() }, model: { providerID: 'exyle', modelID }, chatAgent: ['build', 'plan', 'chat'].includes(o.agent) ? o.agent : 'build',
      agents: new Map(), plan: null, planRetried: false, checkpoint: false, capStopped: false, stuck: [],
      locks: new Map(), editors: new Map(), conflicts: new Map(), pending: new Map(), timer: null, wake: null, watch: null, lastEmit: 0, tier,
      tokens: { input: 0, output: 0, reasoning: 0, cacheWrite: 0, total: 0 },
    };
    s.agents.set('lead', this.node({ id: 'lead', role: 'lead', title: 'Plan', brief: 'Splits the task into parts.' }));
    this.swarms.set(s.id, s);
    try {
      // One checkpoint for the whole swarm, just before the person's message: Undo on that message puts the folder
      // back as it was before the swarm.
      s.checkpoint = Boolean(await Promise.resolve(this.checkpoint(s.dir, sessionId)).catch(() => false));
      // Stopped meanwhile (quit, an engine restart, sign-out, Stop): nothing more is sent, and its reason stays.
      if (!ACTIVE.has(s.phase)) return this.snapshot(s);
      await this.req(s, 'POST', `/session/${sessionId}/prompt_async`, {
        noReply: true, agent: s.chatAgent, model: s.model, parts: [{ type: 'text', text, metadata: { swarm: s.id } }],
      });
    } catch (e) {
      if (!ACTIVE.has(s.phase)) return this.snapshot(s);
      this.finish(s, 'failed', null, `The task could not take the message: ${errText(e)}`);
      throw new Error(s.error);
    }
    if (!ACTIVE.has(s.phase)) return this.snapshot(s);
    this.save(s);
    this.emitSoon(s);
    this.runPlanner(s);
    this.watch(s);
    return this.snapshot(s);
  }

  /** "Ask first": the person said yes to the plan; the workers start. */
  approve(id) {
    const s = this.must(id);
    if (s.phase !== 'review') throw new Error('This swarm is not waiting for a yes.');
    s.prior = null;
    this.setPhase(s, 'running');
    this.pump(s);
    return this.snapshot(s);
  }

  /**
   * No to the plan (or stop while planning). No to parts the lead wants to add is not no to the swarm: they are left
   * out, and it goes on to the check and the summary with what is done.
   */
  async cancel(id) {
    const s = this.must(id);
    if (s.phase === 'review' && s.round > 0) {
      this.dropRound(s);
      s.followDone = true;
      this.activity(s.agents.get('lead'), 'The person left the extra parts out');
      this.setPhase(s, 'running');
      this.pump(s);
      return this.snapshot(s);
    }
    return this.stop(id, s.phase === 'review' || s.phase === 'planning' ? STOP_REASONS.cancel : STOP_REASONS.stop);
  }

  /**
   * Stop everything: no new agents, every running session aborted (planner, workers, checker, summary), their open
   * questions refused, their model calls refused by the gate, then GET /session/status until none of them is busy.
   */
  async stop(id, reason = STOP_REASONS.stop) {
    const s = this.must(id);
    if (!ACTIVE.has(s.phase)) return this.snapshot(s);
    const sessions = this.halt(s);
    this.finish(s, 'stopped', reason);
    await this.abortAll(s, sessions);
    await this.reconcile(s, sessions);
    this.save(s);
    this.emitSoon(s);
    return this.snapshot(s);
  }

  /** Stop one agent; the parts that need it are skipped, the rest go on. */
  async stopAgent(id, agentId) {
    const s = this.must(id);
    const a = s.agents.get(String(agentId));
    if (!a) throw new Error('No such agent in this swarm.');
    if (!ACTIVE.has(s.phase)) return this.snapshot(s);
    if (a.role === 'lead' && s.phase === 'replanning') {
      // Only its second look stops: the swarm goes on with what it has.
      const open = this.end(s, a, 'done');
      s.followDone = true;
      this.activity(a, 'Stopped looking for more to do');
      await this.abortAll(s, open);
      if (s.phase === 'replanning') {
        this.setPhase(s, 'running');
        this.pump(s);
      }
      return this.snapshot(s);
    }
    if (a.role === 'lead' || a.role === 'summary') return this.stop(id);
    if (ENDED.has(a.status)) return this.snapshot(s);
    const was = a.status;
    const sessions = this.end(s, a, 'stopped');
    if (was === 'queued') a.error = 'Stopped before it started.';
    await this.abortAll(s, sessions);
    if (a.role === 'worker') {
      this.skipDependents(s);
      this.pump(s);
    } else if (a.role === 'check' && s.phase === 'checking') this.startSummary(s);
    await this.reconcile(s, sessions);
    this.save(s);
    this.emitSoon(s);
    return this.snapshot(s);
  }

  /**
   * The person says something to one agent (agentId), or to the whole swarm ('').
   * An agent at work reads it before its next step: the message is stored in its session without starting a turn, and
   * the engine's loop picks it up. One not started yet gets it with its brief. A part that ended goes on with it.
   * For the whole swarm it goes to every agent at work and into the brief of every later one; while a plan waits for a
   * yes, it is a request to change that plan.
   */
  async tell(id, agentId, text) {
    const s = this.must(id);
    const words = block(text, MAX_TOLD);
    if (!words) throw new Error('Write a message first.');
    if (!ACTIVE.has(s.phase)) throw new Error('This swarm has ended.');
    if (s.phase === 'summarizing') throw new Error('The swarm is writing its answer. Send this in the task when it is done.');
    const which = String(agentId || '');
    if (!which) {
      if (s.phase === 'review') return this.changePlan(s, words);
      s.notes.push({ at: this.clock.now(), text: words });
      const busy = [...s.agents.values()].filter((a) => a.role !== 'summary' && BUSY.has(a.status) && a.sessionId);
      await Promise.all(busy.map((a) => this.tellBusy(s, a, words)));
      this.save(s);
      this.emitSoon(s);
      return this.snapshot(s);
    }
    const a = s.agents.get(which);
    if (!a) throw new Error('No such agent in this swarm.');
    if (a.role === 'summary') throw new Error('The summary takes no messages. Send this in the task when the swarm is done.');
    if (a.role === 'lead' && s.phase === 'review') return this.changePlan(s, words);
    if (BUSY.has(a.status)) {
      if (!a.sessionId) throw new Error('This agent is just starting. Try again in a moment.');
      await this.tellBusy(s, a, words);
    } else if (a.status === 'queued') {
      this.noteTold(a, words);
      a.untold.push(words);
    } else {
      if (a.role !== 'worker' || s.phase !== 'running') throw new Error('This agent has finished. Tell the whole swarm instead.');
      this.noteTold(a, words);
      this.reopen(s, a, `${words}\n\n(${TOLD_AFTER})`);
    }
    this.save(s);
    this.emitSoon(s);
    return this.snapshot(s);
  }

  noteTold(a, words) {
    a.told.push({ at: this.clock.now(), text: words });
    if (a.told.length > 20) a.told.splice(0, a.told.length - 20);
    this.activity(a, `You: ${words}`);
  }

  /** Into the session of an agent at work, with the prompt it works under (the engine reads both off its last message). */
  async tellBusy(s, a, words) {
    const { agent, system } = a.under || {};
    await this.req(s, 'POST', `/session/${a.sessionId}/prompt_async`, {
      noReply: true, ...(agent ? { agent } : {}), model: s.model, ...(system ? { system } : {}),
      parts: [{ type: 'text', text: `${words}\n\n(${a.role === 'lead' ? TOLD_LEAD : TOLD})`, metadata: { swarm: s.id, told: true } }],
    });
    this.noteTold(a, words);
    // It ended in the moment the message took to arrive: nobody would read it, so the part goes on with it.
    if (a.role === 'worker' && a.status === 'done' && s.phase === 'running') this.reopen(s, a, `${words}\n\n(${TOLD_AFTER})`);
  }

  /** Once more for a part that failed, was stopped or was skipped; the parts skipped because of it wait for it again. */
  async retry(id, agentId) {
    const s = this.must(id);
    const a = s.agents.get(String(agentId || ''));
    if (!a || a.role !== 'worker') throw new Error('No such part in this swarm.');
    if (!['running', 'replanning'].includes(s.phase)) throw new Error(ACTIVE.has(s.phase) ? 'The swarm is past this part. Continue it once it has ended.' : 'This swarm has ended. Continue it instead.');
    if (!['failed', 'stopped', 'skipped'].includes(a.status)) throw new Error('This part is not one to try again.');
    if (s.phase === 'replanning') {
      const lead = s.agents.get('lead');
      const open = this.end(s, lead, 'done');
      s.phase = 'running';
      await this.abortAll(s, open);
    }
    const why = a.error ? ` It ended on this: ${clean(a.error, 300)}` : '';
    this.activity(a, 'Trying again: you asked for it');
    this.reopen(s, a, `The person asked you to go on with your part.${why} ${GO_ON} End with your report: Changed (by file), Checked (how), Left.`);
    this.save(s);
    return this.snapshot(s);
  }

  /** An ended part goes back in the queue, in its own session when it has one, and so does what was skipped for it. */
  reopen(s, a, note) {
    const back = (x) => Object.assign(x, { status: 'queued', endedAt: null, error: '', retries: 0, stalls: 0, nudged: false, refused: false, notBefore: 0, replaced: 0, skippedFor: false, lastErrorSeen: null });
    back(a);
    if (a.sessionId) {
      this.letIn(a);
      a.resumeNote = note;
    }
    for (const x of s.agents.values()) if (x.role === 'worker' && x.status === 'skipped' && x.skippedFor && this.dependsOn(s, x.id, a.id)) back(x);
    s.followDone = false;
    this.pump(s);
  }

  /** The model-call gate lets an agent's calls through (again). */
  letIn(a) {
    if (!this.gate || !a.sessionId) return;
    if (typeof this.gate.resume === 'function') this.gate.resume(a.sessionId);
    this.gate.markSwarm(a.sessionId);
  }

  /** "Ask first", the plan (or what the lead wants to add) is shown and the person wants it different: the lead plans again. */
  async changePlan(s, words) {
    const lead = s.agents.get('lead');
    const again = s.round > 0;
    s.prior = { agents: new Map(s.agents), round: s.round, plan: s.plan, goal: s.goal, replaced: [...s.agents.values()].filter((a) => a.replaced).map((a) => [a.id, a.replaced]) };
    if (again) this.dropRound(s);
    else for (const id of [...s.agents.keys()]) if (id !== 'lead') s.agents.delete(id);
    this.noteTold(lead, words);
    lead.status = 'running';
    lead.endedAt = null;
    lead.retries = 0;
    s.planRetried = false;
    this.letIn(lead);
    this.setPhase(s, again ? 'replanning' : 'planning');
    const system = again ? followSystem(s, this.roomFor(s)) : planSystem(s);
    this.prompt(s, lead, { agent: AGENT.plan, system, text: `The person looked at your plan and wants it changed:\n${words}\n\nAnswer with only the whole new plan as JSON, in the same form.` })
      .catch((e) => this.keepPlan(s, errText(e)));
    return this.snapshot(s);
  }

  /** No usable new plan came back: the one before is shown again. */
  keepPlan(s, why) {
    if (!s.prior || !['planning', 'replanning'].includes(s.phase)) return;
    const lead = s.agents.get('lead');
    s.agents = s.prior.agents;
    s.round = s.prior.round;
    s.plan = s.prior.plan;
    s.goal = s.prior.goal;
    for (const [id, round] of s.prior.replaced) if (s.agents.has(id)) s.agents.get(id).replaced = round;
    s.prior = null;
    lead.status = 'done';
    lead.endedAt = this.clock.now();
    lead.tool = null;
    lead.awaiting = false;
    this.endSpan(lead);
    this.activity(lead, `Kept the plan as it was: ${why}`);
    this.setPhase(s, 'review');
  }

  /** The parts of the newest follow-up round go, and what they took over is as it was. */
  dropRound(s) {
    for (const a of [...s.agents.values()]) if (a.role === 'worker' && a.round === s.round) s.agents.delete(a.id);
    for (const a of s.agents.values()) if (a.replaced === s.round) a.replaced = 0;
    s.round -= 1;
    this.wireEnds(s);
  }

  /** The person's answer to a request an agent made ("Ask first"): 'once' or 'reject'. Never 'always'. */
  async answer(id, permissionId, reply) {
    const s = this.must(id);
    const p = s.pending.get(String(permissionId));
    if (!p) throw new Error('That question was already answered.');
    s.pending.delete(String(permissionId));
    const a = s.agents.get(p.agentId);
    const body = reply === 'once' ? { reply: 'once' } : { reply: 'reject', message: PERSON_SAID_NO };
    this.activity(a, reply === 'once' ? `Allowed: ${p.view.title}` : `Not allowed: ${p.view.title}`);
    await this.reply(p.sessionId, String(permissionId), body);
    this.settle(s, a);
    return this.snapshot(s);
  }

  /** "Allow commands for this swarm": its agents' commands run without asking; what waits now is allowed once. */
  async allowCommands(id, on) {
    const s = this.must(id);
    s.allowCommands = Boolean(on);
    if (s.allowCommands) {
      for (const [pid, p] of [...s.pending]) {
        if (handsOn(p.view.permission)) continue; // a yes to commands is no yes to clicks and typing
        s.pending.delete(pid);
        const a = s.agents.get(p.agentId);
        this.activity(a, `Allowed: ${p.view.title}`);
        await this.reply(p.sessionId, pid, { reply: 'once' });
        this.settle(s, a);
      }
    }
    this.emitSoon(s);
    return this.snapshot(s);
  }

  /**
   * Continue a swarm that stopped: Stop, the app closing, an engine restart, a failure. The parts that finished keep
   * their reports and do not run again; every other part starts again in its own session, so it goes on with all it
   * had done; then the check and the summary as usual. o.dir is the folder when the snapshot has none (swarms saved
   * before the folder was kept in it).
   */
  async resume(id, o = {}) {
    id = String(id || '');
    if (this.resuming.has(id)) throw new Error('This swarm is already starting again.');
    this.resuming.add(id);
    try {
      return await this.resumeNow(id, o);
    } finally {
      this.resuming.delete(id);
    }
  }

  async resumeNow(id, o) {
    const check = () => {
      const live = this.swarms.get(id);
      if (live && ACTIVE.has(live.phase)) throw new Error('This swarm is still working.');
      const snap = live ? this.snapshot(live) : this.history.get(id);
      if (!snap) throw new Error('No such swarm.');
      if (!resumableOf(snap)) throw new Error('This swarm has nothing left to continue.');
      for (const x of this.swarms.values()) {
        if (x.id !== id && x.sessionId === snap.sessionId && ACTIVE.has(x.phase)) throw new Error('A swarm is already working in this task. Stop it first.');
      }
      return snap;
    };
    let snap = check();
    const tier = String((await this.tier()) || 'unknown');
    if (tier === 'free') throw new Error('Swarm needs a paid plan.');
    const dir = String(snap.dir || o.dir || '');
    if (!dir) throw new Error('Open the folder this swarm worked in first.');
    const q = { directory: dir };
    const withSession = snap.agents.filter((a) => a.sessionId && a.role !== 'summary');
    // The agents go on in their own sessions: the engine must still have them, in this folder.
    let sessionInfo = null;
    if (withSession.length) {
      const info = await this.engine.request('GET', `/session/${withSession[0].sessionId}`, undefined, q).catch(() => null);
      if (!info || !info.id) throw new Error('The agent engine no longer has this swarm\'s agents. Start the swarm again.');
      sessionInfo = info;
      if (!snap.dir && info.directory && keyOf(path.resolve(String(info.directory)), this.platform) !== keyOf(path.resolve(dir), this.platform)) {
        throw new Error(`This swarm worked in ${info.directory}. Open that folder, then continue it.`);
      }
    }
    // Each agent's steps so far, for its tokens (and, for swarms saved before the model was kept, the model).
    const msgsOf = new Map();
    await Promise.all(withSession.map(async (a) => {
      const list = await this.engine.request('GET', `/session/${a.sessionId}/message`, undefined, q).catch(() => null);
      if (Array.isArray(list)) msgsOf.set(a.id, list);
    }));
    let modelID = (snap.model && snap.model.modelID) || (sessionInfo && sessionInfo.model && (sessionInfo.model.id || sessionInfo.model.modelID));
    for (const list of modelID ? [] : msgsOf.values()) {
      for (const m of list) if (m && m.info && m.info.role === 'assistant' && m.info.modelID) modelID = m.info.modelID;
    }
    snap = check(); // again after the waits: a double click, or a Stop meanwhile, makes no second run

    const why = {
      'app closed': 'the app closed', 'engine restarted': 'the agent engine restarted', 'engine stopped': 'the agent engine stopped',
      'signed out': 'you signed out', 'token cap': 'it reached its token cap', 'task deleted': 'its task was deleted',
    }[snap.reason] || (snap.phase === 'failed' ? 'an error' : 'it was stopped');
    const now = this.clock.now();
    const limits = clampLimits(snap.limits || {});
    const s = {
      id, sessionId: snap.sessionId, dir, where: snap.where === 'chat' ? 'chat' : 'project', task: snap.task || '', goal: snap.goal || '',
      phase: 'running', reason: null, error: '', approval: approvalOf(snap.approval), allowCommands: Boolean(snap.allowCommands),
      startedAt: snap.startedAt || now, endedAt: null, limits, atOnceNow: limits.atOnce, slowAt: 0, saySent: 0, sayTimer: null, round: Number(snap.round) || 0, followDone: false,
      notes: (Array.isArray(snap.notes) ? snap.notes : []).map((n) => ({ at: n.at, text: clean(n.text, MAX_TOLD) })),
      can: { ...this.can() }, model: { providerID: 'exyle', modelID: String(modelID || 'exyle') }, chatAgent: snap.chatAgent || 'build',
      agents: new Map(), plan: { resumed: true }, planRetried: true, checkpoint: Boolean(snap.checkpoint), capStopped: false, stuck: [],
      locks: new Map(), editors: new Map(), conflicts: new Map(), pending: new Map(), timer: null, wake: null, watch: null, lastEmit: 0, tier,
      tokens: { input: 0, output: 0, reasoning: 0, cacheWrite: 0, total: 0 }, resumes: (snap.resumes || 0) + 1,
    };
    const left = snap.agents.filter((x) => x.role === 'worker' && x.status !== 'done' && !x.replaced).length;
    for (const x of snap.agents) {
      const a = this.node({ id: x.id, role: x.role, title: x.title, brief: x.brief, kind: x.kind, uses: x.uses || [], scope: x.scope || [], deps: x.deps || [], sessionId: x.sessionId || null });
      a.startedAt = x.startedAt || null;
      a.round = Number(x.round) || 0;
      a.replaced = Number(x.replaced) || 0;
      a.todo = todoList(x.todo);
      a.context = Number(x.context) || 0;
      a.told = (x.told || []).map((t) => ({ at: t.at, text: clean(t.text, MAX_TOLD) }));
      a.calls = { ...noCalls(), ...(x.calls || {}) };
      a.marks = (x.marks || []).map((m) => [m[0], m[1]]);
      a.spans = (x.spans || []).map((m) => [m[0], m[1] || x.endedAt || snap.endedAt || now]);
      for (const c of x.changes || []) a.changes.set(c.file, { add: c.add || 0, del: c.del || 0 });
      a.report = x.report || '';
      a.files = new Set(x.files || []);
      a.outside = new Set(x.outside || []);
      a.activity = (x.activity || []).map((y) => ({ at: y.at, text: y.text, ...(y.msg && y.part ? { msg: y.msg, part: y.part } : {}) }));
      // The parts that finished stay finished. The summary is written again. The check runs again when parts are left
      // (their work is new to it); one that was never to run (off, a swarm that only reads) stays skipped.
      const keep = x.role === 'summary' ? false
        : x.role === 'check' ? (x.status === 'done' && !left) || (x.status === 'skipped' && Boolean(x.error) && x.error !== 'No files changed.')
          : x.role === 'lead' || x.status === 'done' || Boolean(x.replaced);
      if (keep) {
        a.status = x.role === 'lead' ? 'done' : x.status;
        a.endedAt = x.endedAt || null;
        a.error = x.error || '';
      } else {
        a.report = '';
        if (x.role === 'worker' && a.sessionId) {
          const err = x.status === 'failed' && x.error ? ` Your last try ended on an error: ${clean(x.error, 300)}.` : '';
          a.resumeNote = `The swarm stopped while you worked (${why}) and goes on now.${err} ${GO_ON} End with your report: ${REPORT}.`;
        }
      }
      const list = msgsOf.get(a.id);
      if (list) {
        for (const m of list) if (m && m.info && m.info.role === 'assistant') a.msgs.set(m.info.id, msgTokens(m.info));
      } else if (x.tokens) {
        a.msgs.set('earlier', { input: Number(x.tokens) || 0, output: 0, reasoning: 0, cacheWrite: 0 });
      }
      s.agents.set(a.id, a);
    }
    for (const a of s.agents.values()) {
      if (a.role !== 'worker') continue;
      for (const rel of a.files) {
        const k = keyOf(rel, this.platform);
        s.editors.set(k, (s.editors.get(k) || new Set()).add(a.id));
      }
    }
    for (const c of snap.conflicts || []) s.conflicts.set(keyOf(c.file, this.platform), { file: c.file, agents: new Set(c.agents || []) });
    this.recount(s);
    // A swarm stopped at (or close to) its token cap would stop again at once: the cap goes up a step or more.
    if (s.tokens.total >= s.limits.tokenCap * 0.9) {
      const next = TOKEN_CAPS.find((c) => c > s.tokens.total * 1.5);
      if (!next) throw new Error('This swarm already used nearly the largest token cap. Start a new swarm for what is left.');
      s.limits.tokenCap = next;
      this.activity(s.agents.get('lead'), `Continued: token cap raised to ${next.toLocaleString('en-US')}`);
    }
    this.activity(s.agents.get('lead'), `Continued: after ${why}, ${left} part${left === 1 ? '' : 's'} left`);

    this.swarms.set(id, s);
    this.history.delete(id);
    for (const a of s.agents.values()) {
      if (!a.sessionId || a.role === 'summary') continue;
      this.bySession.set(a.sessionId, { swarm: id, agent: a.id, role: a.role });
      if (this.gate) {
        if (typeof this.gate.resume === 'function') this.gate.resume(a.sessionId);
        this.gate.markSwarm(a.sessionId);
      }
    }
    this.save(s);
    this.emitSoon(s);
    this.watch(s);
    this.pump(s); // the parts that can start; with none left, the check or the summary
    return this.snapshot(s);
  }

  get(id) {
    const s = this.swarms.get(String(id));
    if (s) return this.snapshot(s);
    const h = this.history.get(String(id));
    return h ? { ...h, resumable: resumableOf(h) } : null;
  }

  /**
   * What one step of an agent did, for a row the person opens in the viewer: the whole command (or path, pattern,
   * address), what came back, and how it ended. Read from the engine when asked and never kept in a snapshot.
   * `item` is the row's line as the snapshot gave it ({ at, text, msg?, part? }). A line from before lines named
   * their step is found by its words: the step that reads the same, nearest in time. Null when the engine has no
   * such step (any more).
   */
  async detail(id, agentId, item, o = {}) {
    const snap = this.get(id);
    const a = snap && (snap.agents || []).find((x) => x.id === String(agentId));
    if (!a || !a.sessionId || a.role === 'summary') return null;
    const it = item && typeof item === 'object' ? item : {};
    const dir = String(snap.dir || o.dir || '');
    const q = dir ? { directory: dir } : {};
    let part = null;
    if (STEP_ID.test(it.msg || '') && STEP_ID.test(it.part || '')) {
      const m = await this.engine.request('GET', `/session/${a.sessionId}/message/${it.msg}`, undefined, q).catch(() => null);
      part = (m && Array.isArray(m.parts) && m.parts.find((p) => p && p.id === it.part && p.type === 'tool')) || null;
    }
    if (!part && typeof it.text === 'string' && it.text) {
      const list = await this.engine.request('GET', `/session/${a.sessionId}/message`, undefined, q).catch(() => null);
      const want = clean(it.text, 200);
      const at = Number(it.at) || 0;
      let best = Infinity;
      for (const m of Array.isArray(list) ? list : []) {
        for (const p of (m && Array.isArray(m.parts) && m.parts) || []) {
          const st = p && p.type === 'tool' && p.state ? p.state.status : '';
          if (st !== 'completed' && st !== 'error') continue;
          if (it.part ? p.id !== it.part : toolLine(toolView(p, dir, this.platform), st) !== want) continue;
          const gap = Math.abs((Number(p.state.time && (p.state.time.end || p.state.time.start)) || 0) - at);
          if (gap < best) {
            best = gap;
            part = p;
          }
        }
      }
    }
    return part ? partDetail(part) : null;
  }

  /** This run's swarms and earlier ones, newest first; only one task's when sessionId is given. */
  list(sessionId) {
    const all = [...[...this.swarms.values()].map((s) => this.snapshot(s)),
      ...[...this.history.values()].filter((h) => !this.swarms.has(h.id)).map((h) => ({ ...h, resumable: resumableOf(h) }))];
    return all.filter((x) => !sessionId || x.sessionId === sessionId).sort((a, b) => b.startedAt - a.startedAt).slice(0, 50);
  }

  /** Whether main should keep an engine event from the window and phones: approvals and live text of swarm agents. */
  hides(ev) {
    const t = ev && ev.type;
    if (t !== 'permission.asked' && t !== 'permission.replied' && t !== 'message.part.delta') return false;
    const ref = this.bySession.get(ev.properties && ev.properties.sessionID);
    return Boolean(ref && ref.role !== 'summary');
  }

  /**
   * Stop every swarm that is still working. engine: false when the engine is gone or going (app quit, restart,
   * sign-out): nothing is asked of it, the snapshots are just marked and saved.
   */
  async closeAll(reason, { engine = true } = {}) {
    const work = [];
    for (const s of this.swarms.values()) {
      if (!ACTIVE.has(s.phase)) continue;
      if (engine) work.push(this.stop(s.id, reason).catch(() => null));
      else {
        this.halt(s);
        this.finish(s, 'stopped', reason);
        this.save(s);
        this.emitSoon(s);
      }
    }
    await Promise.all(work);
  }

  // ---------- engine events ----------

  onEvent(ev) {
    if (!ev || typeof ev.type !== 'string') return;
    const p = ev.properties || {};
    try {
      this.route(ev.type, p);
    } catch (e) {
      this.emit('problem', e);
    }
  }

  route(type, p) {
    const safe = (x) => Promise.resolve(x).catch((e) => this.emit('problem', e));
    switch (type) {
      case 'session.status':
        if (p.status && p.status.type === 'idle') safe(this.idle(p.sessionID));
        else this.busy(p.sessionID, p.status || {});
        return;
      case 'session.idle':
        return safe(this.idle(p.sessionID));
      case 'session.error':
        return this.sessionError(p.sessionID, p.error);
      case 'session.deleted': {
        const gone = p.info && p.info.id;
        for (const s of this.swarms.values()) if (s.sessionId === gone && ACTIVE.has(s.phase)) this.stop(s.id, 'task deleted').catch(() => null);
        return;
      }
      case 'message.updated':
        return this.message(p.info);
      case 'message.part.updated':
        return this.part(p.part);
      case 'permission.asked':
        return this.asked(p);
      case 'permission.replied':
        return this.replied(p);
      case 'message.part.delta':
        // Text streaming in: the agent is alive, and its last words are shown.
        return this.words(p);
      case 'todo.updated': {
        const { s, a } = this.at(p.sessionID);
        if (!a || a.role === 'summary') return;
        a.todo = todoList(p.todos);
        return this.emitSoon(s);
      }
      default:
    }
  }

  /**
   * A sign of life from an agent's turn: a part, streaming text, a step that worked. The engine's 'busy' and 'retry'
   * statuses are not: an engine waiting out the same error forever says them too.
   */
  touch(a, s) {
    if (!a || !a.awaiting) return;
    const now = this.clock.now();
    a.lastSeen = now;
    if (a.tries || (a.live && a.live.state === 'retry')) {
      a.tries = 0;
      this.setLive(a, a.tool ? 'tool' : 'model');
    }
    // The viewer shows how long an agent has been quiet: it hears of life at least every few seconds.
    if (s && now - a.seenSent >= 5000) {
      a.seenSent = now;
      this.emitSoon(s);
    }
  }

  /** Text or reasoning an agent is writing: the end of it goes to the viewer, a few times a second at most. */
  words({ sessionID, partID, field, delta }) {
    const { s, a } = this.at(sessionID);
    if (!a) return;
    this.touch(a, s);
    if (field !== 'text' || typeof delta !== 'string' || !a.stream || a.stream.id !== partID) return;
    a.stream.text = (a.stream.text + delta).slice(-6000);
    this.saying(s, a);
  }

  /** New words go out now, or, when the last ones just did, together with those that follow within SAY_MS. */
  saying(s, a) {
    const now = this.clock.now();
    a.sayAt = now;
    if (s.sayTimer) return;
    const wait = s.saySent + SAY_MS - now;
    const send = () => {
      s.sayTimer = null;
      if (!ACTIVE.has(s.phase)) return;
      s.saySent = this.clock.now();
      this.emitSoon(s);
    };
    if (!(wait > 0)) return send();
    s.sayTimer = this.clock.setTimeout(send, wait);
  }

  /**
   * What an agent's turn is at right now, for the viewer: 'model' (waiting for the model's answer), 'tool' (a tool
   * runs: a.tool says which), 'retry' (the engine waits to try a failed call again: text says why), 'restart' (cut for
   * want of progress, starting again). `since` moves only when the state or its text changes.
   */
  setLive(a, state, text = '') {
    if (a.live && a.live.state === state && a.live.text === text) return;
    a.live = { state, text, since: this.clock.now() };
  }

  at(sessionId) {
    const ref = this.bySession.get(sessionId);
    if (!ref) return {};
    const s = this.swarms.get(ref.swarm);
    return { s, a: s && s.agents.get(ref.agent) };
  }

  busy(sessionId, status) {
    const { s, a } = this.at(sessionId);
    if (!a || !a.awaiting) return;
    a.busySeen = true;
    if (status.type !== 'retry' && a.live && a.live.state === 'retry') {
      // The wait is over: the call goes out again (still no sign of life until it answers).
      this.setLive(a, 'model');
    }
    if (status.type === 'retry') {
      a.tries = Math.max(a.tries + 1, Number(status.attempt) || 0);
      this.setLive(a, 'retry', clean(status.message, 160));
      this.activity(a, `Waiting to try again${status.message ? `: ${clean(status.message, 120)}` : ''}`);
      // The engine is waiting out the account's limits: one agent fewer at a time from now on (once per agent).
      if (a.role === 'worker' && !a.slowed && is429({ message: status.message })) {
        a.slowed = true;
        this.slower(s);
      }
    }
    this.emitSoon(s);
  }

  slower(s) {
    s.atOnceNow = Math.max(1, s.atOnceNow - 1);
    s.slowAt = this.clock.now();
  }

  /** A while without "too many calls": one agent more at a time again, up to the person's number. */
  faster(s) {
    if (!s.slowAt || s.atOnceNow >= s.limits.atOnce || this.clock.now() - s.slowAt < SPEED_UP_MS) return;
    if ([...s.agents.values()].some((a) => a.live && a.live.state === 'retry' && BUSY.has(a.status))) return;
    s.atOnceNow += 1;
    s.slowAt = this.clock.now();
    for (const a of s.agents.values()) a.slowed = false;
    this.pump(s);
  }

  sessionError(sessionId, error) {
    const { s, a } = this.at(sessionId);
    if (!a || !error) return;
    a.lastError = error;
    this.emitSoon(s);
  }

  message(info) {
    if (!info || info.role !== 'assistant') return;
    const { s, a } = this.at(info.sessionID);
    if (!a) return;
    // The summary runs in the person's own task: only the answer to the swarm's prompt counts.
    if (a.role === 'summary' && (!a.startedAt || (info.time && info.time.created < a.startedAt - 1000))) return;
    a.msgs.set(info.id, msgTokens(info));
    const c = (info.tokens && info.tokens.cache) || {};
    const read = ((info.tokens && info.tokens.input) || 0) + (c.read || 0) + (c.write || 0);
    if (read > 0) a.context = read;
    if (info.error) a.lastError = info.error;
    else this.touch(a, s);
    this.recount(s);
    this.emitSoon(s);
    this.capCheck(s);
  }

  part(part) {
    if (!part) return;
    const { s, a } = this.at(part.sessionID);
    if (!a) return;
    this.touch(a, s);
    // Its own words (never the prompt it was given, which arrives as a text part of the person's message).
    if ((part.type === 'text' || part.type === 'reasoning') && a.msgs.has(part.messageID)) {
      if (!a.stream || a.stream.id !== part.id) a.stream = { id: part.id, kind: part.type, text: '' };
      if (part.text) {
        a.stream.text = String(part.text).slice(-6000);
        this.saying(s, a);
      }
      return;
    }
    if (part.type !== 'tool' || a.role === 'summary') return;
    const st = (part.state && part.state.status) || '';
    const view = toolView(part, s.dir, this.platform);
    if (st === 'pending' || st === 'running') {
      a.tool = view;
      if (a.awaiting) this.setLive(a, 'tool', `${view.name} ${view.target}`);
    } else if (st === 'completed' || st === 'error') {
      if (a.tool && a.tool.name === view.name && a.tool.target === view.target) a.tool = null;
      // Its result goes back to the model: the next wait is for the model's answer.
      if (a.awaiting && !a.tool) this.setLive(a, 'model');
      const key = `${part.id}:${st}`;
      if (!a.seenParts.has(key)) {
        a.seenParts.add(key);
        // The line names its step, so the viewer can ask for the whole command and what came back (detail()).
        this.activity(a, toolLine(view, st), { msg: part.messageID, part: part.id });
        const kind = callKind(view.name);
        if (st === 'error') a.calls.failed += 1;
        else a.calls[kind] += 1;
        this.mark(a, st === 'error' ? 'failed' : kind);
        if (st === 'completed') for (const x of linesOf(part)) {
          const at = relIn(s.dir, String(x.name), this.platform);
          if (!at) continue;
          const sum = a.changes.get(at.rel) || { add: 0, del: 0 };
          a.changes.set(at.rel, { add: sum.add + x.add, del: sum.del + x.del });
        }
        // An edit that went through: its file is this agent's work. One outside its files can only have come without
        // a question (an earlier "Always allow" for edits in this folder lets the engine skip asking): noted as such.
        if (st === 'completed' && ['edit', 'write'].includes(view.name)) {
          const at = relIn(s.dir, String((part.state.input || {}).filePath || ''), this.platform);
          if (at && a.role === 'worker' && !inScope(at.key, a.scopeKeys) && !a.outside.has(at.rel)) {
            a.outside.add(at.rel);
            this.activity(a, `Changed ${at.rel}, which is not one of its files`);
          }
          if (at) this.noteFile(s, a, at);
        }
      }
    }
    this.emitSoon(s);
  }

  // ---------- approvals ----------

  asked(req) {
    if (!req || !req.id) return;
    const { s, a } = this.at(req.sessionID);
    if (!a || a.role === 'summary') return;
    if (!ACTIVE.has(s.phase) || ENDED.has(a.status)) return this.reply(req.sessionID, req.id, { reply: 'reject' });
    const perm = String(req.permission || '');
    if (perm === 'edit') return this.brokerEdit(s, a, req);
    if (perm === 'external_directory') return this.refuse(s, a, req, 'Work only inside the project folder.');
    // "Don't ask": commands follow the task's own rules, which allow them.
    if (s.approval === 'auto' || (s.allowCommands && !handsOn(perm))) {
      this.activity(a, `Allowed: ${permView(req).title}`);
      return this.reply(req.sessionID, req.id, { reply: 'once' });
    }
    // "Ask first" (and anything a read-only swarm still asks): the person answers, in the viewer.
    const view = permView(req, a.tool);
    s.pending.set(req.id, { agentId: a.id, sessionId: req.sessionID, view });
    a.status = 'waiting';
    a.permission = view;
    this.activity(a, `Asks: ${view.title}`);
    this.emitSoon(s);
  }

  /** An edit: allowed once inside the agent's files when no other running agent holds the file; refused otherwise. */
  brokerEdit(s, a, req) {
    if (s.approval === 'read' || a.role === 'lead') return this.refuse(s, a, req, 'This swarm only reads. Say in your report what you would change.');
    const files = editFiles(req, s.dir, this.platform);
    if (!files.length) return this.refuse(s, a, req, 'That change names no file. Name the file you change.');
    const outside = files.find((f) => !f.at);
    if (outside) return this.refuse(s, a, req, 'Work only inside the project folder.', [clean(outside.name, 200)]);
    if (a.role === 'worker') {
      for (const { at } of files) {
        const holder = s.locks.get(at.key);
        const owner = holder && holder !== a.id && BUSY.has((s.agents.get(holder) || {}).status) ? s.agents.get(holder) : null;
        if (owner || !inScope(at.key, a.scopeKeys)) {
          const other = owner || [...s.agents.values()].find((o) => o.role === 'worker' && o.id !== a.id && inScope(at.key, o.scopeKeys));
          if (owner) this.conflict(s, at, [owner.id, a.id]);
          const note = other ? `That file belongs to ${other.title}; note what you need in your report.` : `${at.rel} is not one of your files; note what you need in your report.`;
          return this.refuse(s, a, req, note, [at.rel]);
        }
      }
      for (const { at } of files) s.locks.set(at.key, a.id);
    }
    for (const { at } of files) this.noteFile(s, a, at);
    return this.reply(req.sessionID, req.id, { reply: 'once' });
  }

  /**
   * Refuse with a note, so the agent carries on. The engine also refuses (without a note) every other open request of
   * the same session, which ends the agent's turn. So a refusal waits: a moment (refuseHoldMs), for the yeses to the
   * other calls of the same model step (parallel tool calls ask together, in any order) to go out first; and, while
   * the person still has one of its requests open, for that answer (settle).
   */
  refuse(s, a, req, message, files = []) {
    for (const f of files) a.outside.add(f);
    this.activity(a, `Not allowed: ${files.length ? files.join(', ') : permView(req).title}`);
    a.refused = true;
    a.deferred.push(() => this.reply(req.sessionID, req.id, { reply: 'reject', message }));
    if (!a.holdTimer) {
      a.holdTimer = this.clock.setTimeout(() => {
        a.holdTimer = null;
        this.flushRefusals(s, a);
      }, this.refuseHoldMs);
    }
    this.emitSoon(s);
  }

  /** Held refusals go out, after the moment's wait and once the person has no request of this agent's open. */
  flushRefusals(s, a) {
    if (a.holdTimer || [...s.pending.values()].some((p) => p.sessionId === a.sessionId)) return;
    for (const send of a.deferred.splice(0)) send();
  }

  /** Permission replies to one session go out one after another, in the order they were decided. */
  reply(sessionId, permissionId, body) {
    const prev = this.chains.get(sessionId) || Promise.resolve();
    const next = prev.then(() => this.engine.request('POST', `/permission/${permissionId}/reply`, body, this.queryFor(sessionId))).catch(() => null);
    this.chains.set(sessionId, next);
    return next;
  }

  queryFor(sessionId) {
    const { s } = this.at(sessionId);
    return s ? { directory: s.dir } : {};
  }

  /** The engine says a request was answered (by us, by a refusal sweeping the session, or by the engine). */
  replied(p) {
    for (const s of this.swarms.values()) {
      const open = s.pending.get(p.requestID);
      if (!open) continue;
      s.pending.delete(p.requestID);
      this.settle(s, s.agents.get(open.agentId));
    }
  }

  /** After an answer: the agent's next open request (if any) is shown, else it is running again; held refusals go out. */
  settle(s, a) {
    if (!a) return;
    const next = [...s.pending.values()].find((p) => p.agentId === a.id);
    if (next) {
      a.permission = next.view;
      a.status = 'waiting';
    } else {
      a.permission = null;
      if (a.status === 'waiting') a.status = 'running';
      // The time the person took to answer is not the agent's: its stall clock starts again.
      this.touch(a, s);
      this.flushRefusals(s, a);
    }
    this.emitSoon(s);
  }

  /**
   * An agent's turn is over: a request of it still open here was dropped by the engine without a word (an abort from
   * elsewhere drops open requests without a permission.replied event). It can never be answered: it goes, and so do
   * refusals held for it.
   */
  dropOpen(s, a) {
    for (const [pid, p] of [...s.pending]) if (p.agentId === a.id) s.pending.delete(pid);
    a.permission = null;
    a.deferred = [];
    if (a.holdTimer) {
      this.clock.clearTimeout(a.holdTimer);
      a.holdTimer = null;
    }
    if (a.status === 'waiting') a.status = 'running';
  }

  /**
   * A file this agent changed. Two workers that changed the same file are a conflict for the checker, unless one
   * waited for the other (the planner chained them on purpose).
   */
  noteFile(s, a, at) {
    a.files.add(at.rel);
    if (a.role !== 'worker') return;
    const editors = s.editors.get(at.key) || new Set();
    for (const other of editors) {
      if (other !== a.id && !this.dependsOn(s, a.id, other) && !this.dependsOn(s, other, a.id)) this.conflict(s, at, [other, a.id]);
    }
    editors.add(a.id);
    s.editors.set(at.key, editors);
  }

  /** Whether part x waits (directly or not) for part y. */
  dependsOn(s, x, y, seen = new Set()) {
    if (seen.has(x)) return false;
    seen.add(x);
    const a = s.agents.get(x);
    return Boolean(a) && a.deps.some((d) => d === y || this.dependsOn(s, d, y, seen));
  }

  conflict(s, at, ids) {
    const c = s.conflicts.get(at.key) || { file: at.rel, agents: new Set() };
    for (const id of ids) c.agents.add(id);
    s.conflicts.set(at.key, c);
  }

  // ---------- the flow ----------

  node(o) {
    return {
      id: o.id, role: o.role, title: o.title, brief: o.brief || '', kind: o.kind || '', uses: SWARM_USES.filter((x) => (o.uses || []).includes(x)), waitsOn: '', scope: o.scope || [], scopeKeys: (o.scope || []).map((x) => keyOf(x, this.platform)),
      deps: o.deps || [], sessionId: o.sessionId || null, status: 'queued', startedAt: null, endedAt: null, tool: null,
      report: '', error: '', retries: 0, notBefore: 0, nudged: false, refused: false, awaiting: false, busySeen: false,
      turn: 0, lastError: null, files: new Set(), outside: new Set(), permission: null, activity: [], msgs: new Map(),
      seenParts: new Set(), deferred: [], holdTimer: null, slowed: false, idleSeen: 0,
      lastSeen: 0, stalls: 0, stalled: false, stalledAt: 0, resumeNote: '', live: null, tries: 0, seenSent: 0,
      round: o.round || 0, replaced: 0, skippedFor: false, looking: false, told: [], untold: [],
      stream: null, sayAt: 0, todo: [], changes: new Map(), context: 0, calls: noCalls(), marks: [], spans: [],
    };
  }

  async runPlanner(s) {
    const a = s.agents.get('lead');
    try {
      await this.launch(s, a, { agent: AGENT.plan, title: 'Swarm: plan', system: planSystem(s), text: `The task:\n${s.task}` });
    } catch (e) {
      if (ACTIVE.has(s.phase)) this.fail(s, `The planner could not start: ${errText(e)}`);
    }
  }

  /** Creates the agent's session when it has none, then prompts it. */
  async launch(s, a, { agent, title, system, text, synthetic = false }) {
    if (!ACTIVE.has(s.phase) || ENDED.has(a.status)) return; // stopped before it could start
    a.status = 'running';
    a.startedAt = a.startedAt || this.clock.now();
    if (!a.sessionId) {
      const info = await this.req(s, 'POST', '/session', {
        parentID: s.sessionId, title: clean(title, 100), agent,
        model: { id: s.model.modelID, providerID: s.model.providerID },
        metadata: { swarm: s.id, node: a.id, role: a.role },
        permission: this.rulesFor(s, a),
      });
      if (!info || !info.id) throw new Error('The engine did not make a session.');
      a.sessionId = info.id;
      this.bySession.set(info.id, { swarm: s.id, agent: a.id, role: a.role });
      if (this.gate) this.gate.markSwarm(info.id);
      this.save(s);
    }
    if (!ACTIVE.has(s.phase) || ENDED.has(a.status)) return; // stopped while the session was being made
    await this.prompt(s, a, { agent, system, text, synthetic });
  }

  /**
   * Session rules: every edit asks (so it reaches the broker). The planner and a swarm that only reads can neither
   * edit nor run commands (a command can change files too): session rules beat the app's mode, so this holds in
   * "Don't ask" as well. A part also gets here what its plan names: the browser, the apps, pictures (swarmGrants).
   */
  rulesFor(s, a) {
    if (a.role === 'lead' || s.approval === 'read') return [{ permission: 'edit', pattern: '*', action: 'deny' }, { permission: 'bash', pattern: '*', action: 'deny' }];
    return [{ permission: 'edit', pattern: '*', action: 'ask' }, ...swarmGrants(a.role === 'worker' ? a.uses : [], s.approval === 'auto' ? 'allow' : 'ask')];
  }

  async prompt(s, a, { agent, system, text, synthetic = false }) {
    a.turn += 1;
    a.awaiting = true;
    a.busySeen = false;
    a.lastError = null;
    a.turnStart = this.clock.now();
    a.lastSeen = a.turnStart;
    a.stalled = false;
    a.idleSeen = 0;
    a.tries = 0;
    a.live = null;
    a.under = { agent, system };
    this.endSpan(a);
    a.spans.push([a.turnStart, 0]);
    a.stream = null;
    this.setLive(a, 'model');
    this.emitSoon(s);
    const part = { type: 'text', text, ...(synthetic ? { synthetic: true, metadata: { swarm: s.id } } : {}) };
    try {
      await this.req(s, 'POST', `/session/${a.sessionId}/prompt_async`, { agent, model: s.model, ...(system ? { system } : {}), parts: [part] });
    } catch (e) {
      a.awaiting = false;
      throw e;
    }
  }

  /** A session went idle: the end of an agent's turn. */
  async idle(sessionId) {
    const { s, a } = this.at(sessionId);
    if (!a || !a.awaiting) return;
    a.awaiting = false;
    const turn = a.turn;
    if (!ACTIVE.has(s.phase) || ENDED.has(a.status)) return;
    let msgs = null;
    try {
      msgs = await this.req(s, 'GET', `/session/${sessionId}/message`);
    } catch (e) {
      a.lastError = a.lastError || { name: 'NetworkError', data: { message: errText(e) } };
    }
    if (a.turn !== turn || a.awaiting || ENDED.has(a.status) || !ACTIVE.has(s.phase)) return;
    let r = this.turnResult(s, a, msgs);
    // A turn the watch cut for want of progress: not the agent's own stop, and its half answer is no report.
    if (a.stalled) {
      a.stalled = false;
      r = { answered: r.answered, text: '', aborted: false, stalled: true, error: { name: 'StalledError', data: { isRetryable: true, message: `No progress for ${stallMinutes(this.stallMs)} minutes.` } } };
    }
    // Nothing answered and the engine still calls it busy: not the end of this turn after all.
    if (!r.answered && !r.error && msgs) {
      const st = await this.req(s, 'GET', '/session/status').catch(() => ({}));
      if (st && st[sessionId] && st[sessionId].type !== 'idle') {
        a.awaiting = true;
        return;
      }
      if (a.turn !== turn || a.awaiting || ENDED.has(a.status) || !ACTIVE.has(s.phase)) return;
    }
    this.endSpan(a);
    this.dropOpen(s, a);
    this.recount(s);
    // What the person said came in as this turn ended, so no answer took it in: one more turn, for it.
    if (r.unheard && !r.error && !r.aborted && a.role !== 'summary') {
      return this.prompt(s, a, { ...a.under, text: a.role === 'lead' ? 'Take the message above into account, then answer with only the JSON.' : 'Take the message above into account, then end with your report: Changed (by file), Checked (how), Left.' })
        .catch((e) => this.sessionEnd(s, a, { answered: false, text: '', aborted: false, error: { name: 'NetworkError', data: { message: errText(e) } } }));
    }
    return this.sessionEnd(s, a, r);
  }

  sessionEnd(s, a, r) {
    if (a.role === 'lead' && s.phase === 'replanning') return this.afterFollow(s, a, r);
    if (a.role === 'lead') return this.afterPlan(s, a, r);
    if (a.role === 'worker') return this.afterWorker(s, a, r);
    if (a.role === 'check') return this.afterCheck(s, a, r);
    if (a.role === 'summary') return this.afterSummary(s, a, r);
  }

  /** The last turn's answer: its text, its error, and the tokens of the steps it took. */
  turnResult(s, a, msgs) {
    const list = Array.isArray(msgs) ? [...msgs].sort((x, y) => ((x.info.time || {}).created || 0) - ((y.info.time || {}).created || 0)) : [];
    let from = -1;
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m.info.role !== 'user') continue;
      if (a.role === 'summary' && !(m.parts || []).some((p) => p.synthetic && p.metadata && p.metadata.swarm === s.id)) continue;
      from = i;
      break;
    }
    const answers = list.slice(from + 1).filter((m) => m.info.role === 'assistant');
    // A continued swarm's tokens from before, held until the session's own messages are here to count.
    if (a.role !== 'summary' && list.length) a.msgs.delete('earlier');
    for (const m of a.role === 'summary' ? answers : list.filter((x) => x.info.role === 'assistant')) a.msgs.set(m.info.id, msgTokens(m.info));
    let text = '';
    for (let i = answers.length - 1; i >= 0 && !text; i--) text = (answers[i].parts || []).filter((p) => p.type === 'text' && !p.synthetic).map((p) => p.text || '').join('\n').trim();
    const last = answers[answers.length - 1];
    const error = (last && last.info.error) || (!answers.length && a.lastError) || null;
    const asked = from >= 0 ? list[from] : null;
    const unheard = Boolean(asked && !answers.length && (asked.parts || []).some((p) => p && p.metadata && p.metadata.told));
    return { answered: answers.length > 0, unheard, text, error: error && !/abort/i.test(String(error.name || '')) ? error : null, aborted: Boolean(error && /abort/i.test(String(error.name || ''))) };
  }

  async afterPlan(s, a, r) {
    if (s.phase !== 'planning' || ENDED.has(a.status)) return; // stopped meanwhile: never back to life
    if (r.aborted && !r.text) return this.stop(s.id, STOP_REASONS.stop);
    if (s.prior && r.error && !r.text) return this.keepPlan(s, errText(r.error));
    if (r.error && !r.text) {
      if (transient(r.error) && a.retries < 1) {
        a.retries += 1;
        this.activity(a, `Trying again: ${errText(r.error)}`);
        await this.sleep(this.retryMs);
        if (!ACTIVE.has(s.phase) || ENDED.has(a.status)) return;
        return this.prompt(s, a, { agent: AGENT.plan, system: planSystem(s), text: 'Go on: plan the task. Answer with only the JSON plan.' }).catch((e) => this.fail(s, `The planner stopped: ${errText(e)}`));
      }
      // An error a second try would not fix (no allowance left, a refused key, the same outage again).
      a.status = 'failed';
      a.error = errText(r.error);
      a.endedAt = this.clock.now();
      return this.fail(s, `The planner stopped: ${a.error}`);
    }
    let plan = validatePlan(parsePlan(r.text), { maxAgents: s.limits.maxAgents, task: s.task, readOnly: s.approval === 'read', platform: this.platform, can: s.can, base: baseOf(s) });
    if (!plan && !s.planRetried && !r.error) {
      s.planRetried = true;
      this.activity(a, 'Asked again for the plan as JSON');
      return this.prompt(s, a, { agent: AGENT.plan, system: planSystem(s), text: 'Reply with only the JSON plan in one ```json block, nothing else.' }).catch((e) => this.fail(s, `The planner stopped: ${errText(e)}`));
    }
    if (!plan && s.prior) return this.keepPlan(s, 'no usable plan came back');
    s.prior = null;
    if (!plan) {
      plan = fallbackPlan(s.task, s.approval === 'read', { can: s.can, base: baseOf(s) });
      this.activity(a, 'No usable plan: one agent takes the whole task');
    }
    a.status = 'done';
    a.endedAt = this.clock.now();
    a.tool = null;
    a.report = plan.fallback ? 'No usable plan came back: one agent takes the whole task.' : `${plan.tasks.length} part${plan.tasks.length === 1 ? '' : 's'}: ${plan.tasks.map((t) => t.title).join('; ')}`;
    s.plan = plan;
    s.goal = plan.goal;
    const ids = [];
    for (const t of plan.tasks) {
      s.agents.set(t.id, this.node({ ...t, role: 'worker', deps: t.deps.length ? t.deps : ['lead'] }));
      ids.push(t.id);
    }
    const check = s.limits.check && plan.check && s.approval !== 'read';
    s.agents.set('check', this.node({ id: 'check', role: 'check', title: 'Check the work', brief: 'Reads the combined work, fixes small seams, runs the tests.', deps: ids }));
    if (!check) {
      const c = s.agents.get('check');
      c.status = 'skipped';
      c.error = s.approval === 'read' ? 'A swarm that only reads has nothing to check.' : 'Check is off.';
    }
    s.agents.set('summary', this.node({ id: 'summary', role: 'summary', title: 'Summary', brief: 'Writes the answer in the task.', deps: check ? ['check'] : ids, sessionId: s.sessionId }));
    this.dueNotes(s);
    // The workers' deps on 'lead' are for the graph only; the plan's own deps decide the order.
    this.setPhase(s, s.approval === 'ask' ? 'review' : 'running');
    if (s.phase === 'running') this.pump(s);
  }

  /** Where the graph ends: the check waits for every part, the summary for the check (or the parts, without one). */
  wireEnds(s) {
    const ids = [...s.agents.values()].filter((a) => a.role === 'worker').map((a) => a.id);
    const check = s.agents.get('check');
    const summary = s.agents.get('summary');
    if (check) check.deps = ids;
    if (summary) summary.deps = check && check.status !== 'skipped' ? ['check'] : ids;
    // The last two stay last.
    for (const x of [check, summary]) if (x) {
      s.agents.delete(x.id);
      s.agents.set(x.id, x);
    }
  }

  /** What the person said while the plan was made is part of it: only what comes later counts as news for the lead. */
  dueNotes(s) {
    s.lookedAt = this.clock.now();
  }

  // ---------- follow-ups: the lead looks at the reports and may add parts ----------

  roomFor(s) {
    const n = [...s.agents.values()].filter((a) => a.role === 'worker').length;
    return Math.max(0, Math.min(FOLLOW_PARTS, MOST_PARTS - n));
  }

  /** Whether the reports call for a second look: something failed, is left, or was said after a part had finished. */
  wantsFollow(s) {
    if (!s.limits.followUps || s.followDone || s.capStopped || s.round >= FOLLOW_ROUNDS || !this.roomFor(s)) return false;
    if (s.tokens.total >= s.limits.tokenCap * FOLLOW_CAP) return false;
    const workers = [...s.agents.values()].filter((a) => a.role === 'worker');
    if (!workers.some((a) => a.status === 'done')) return false; // nothing worked: more parts would not either
    // A swarm that may act and only looked things up: the lead checks whether the person asked for more than that.
    if (onlyTalked(s)) return true;
    const news = workers.filter((a) => a.round === s.round && !a.replaced);
    const stopped = (a) => a.status === 'stopped' || a.deps.some((d) => s.agents.has(d) && s.agents.get(d).role === 'worker' && stopped(s.agents.get(d)));
    return news.some((a) => a.status === 'failed' || (a.status === 'skipped' && !stopped(a)) || (a.status === 'done' && leftOf(a.report)))
      || s.notes.some((n) => n.at > (s.lookedAt || 0) && workers.some((a) => a.status === 'done' && a.endedAt && a.endedAt <= n.at));
  }

  startFollow(s) {
    const lead = s.agents.get('lead');
    s.lookedAt = this.clock.now();
    lead.status = 'running';
    lead.endedAt = null;
    lead.looking = true;
    this.activity(lead, 'Reading the reports: is anything missing?');
    this.setPhase(s, 'replanning');
    this.letIn(lead);
    this.launch(s, lead, { agent: AGENT.plan, title: 'Swarm: plan', system: followSystem(s, this.roomFor(s)), text: followText(s) })
      .catch((e) => this.afterFollow(s, lead, { answered: false, text: '', error: { name: 'NetworkError', data: { message: errText(e) } } }));
  }

  afterFollow(s, a, r) {
    if (s.phase !== 'replanning' || ENDED.has(a.status)) return;
    const raw = r.error || r.aborted ? null : parsePlan(r.text);
    if (raw && Array.isArray(raw.tasks)) {
      // A lead that says its first plan again does not run finished parts twice; one that names a part that did not
      // finish again takes it over, whether or not it says so.
      const same = (t) => [...s.agents.values()].find((x) => x.role === 'worker' && t && clean(t.title, 60).toLowerCase() === x.title.toLowerCase());
      raw.tasks = raw.tasks.filter((t) => { const x = same(t); return !x || x.status !== 'done'; });
      raw.replaces = [...(Array.isArray(raw.replaces) ? raw.replaces : []), ...raw.tasks.map(same).filter(Boolean).map((x) => x.id)];
    }
    const plan = raw && validatePlan(raw, { maxAgents: this.roomFor(s), task: s.task, readOnly: s.approval === 'read', platform: this.platform, taken: [...s.agents.keys()], prefix: 'f', can: s.can, base: baseOf(s) });
    if (!plan && s.prior) return this.keepPlan(s, r.error ? errText(r.error) : 'no usable plan came back');
    s.prior = null;
    a.status = 'done';
    a.endedAt = this.clock.now();
    a.tool = null;
    if (!plan) {
      // Nothing is missing, or no answer came: the swarm goes on to the check with what it has.
      s.followDone = true;
      this.activity(a, r.error ? `Could not look again: ${errText(r.error)}` : 'Nothing is missing');
      this.setPhase(s, 'running');
      return this.afterWorkers(s);
    }
    s.round += 1;
    for (const t of plan.tasks) s.agents.set(t.id, this.node({ ...t, role: 'worker', round: s.round, deps: t.deps.length ? t.deps : ['lead'] }));
    for (const id of Array.isArray(raw.replaces) ? raw.replaces : []) {
      const old = s.agents.get(String(id));
      if (old && old.role === 'worker' && old.round < s.round && ['failed', 'skipped', 'stopped'].includes(old.status)) old.replaced = s.round;
    }
    this.wireEnds(s);
    this.activity(a, `Added ${plan.tasks.length} part${plan.tasks.length === 1 ? '' : 's'}: ${plan.tasks.map((t) => t.title).join('; ')}`);
    this.setPhase(s, s.approval === 'ask' ? 'review' : 'running');
    if (s.phase === 'running') this.pump(s);
  }

  /** How many parts wait for this one, directly or not: those that hold up the most go first. */
  weight(s, a) {
    return [...s.agents.values()].filter((x) => x.role === 'worker' && x.status === 'queued' && x !== a && this.dependsOn(s, x.id, a.id)).length;
  }

  /** Start the parts that can start: their dependencies done, fewer than atOnce running, not waiting out a backoff. */
  pump(s) {
    if (s.phase !== 'running') return;
    this.skipDependents(s);
    const workers = [...s.agents.values()].filter((a) => a.role === 'worker');
    let running = workers.filter((a) => BUSY.has(a.status)).length;
    // Who holds the browser and the apps now. A part waits for its turn; the ones behind it that need neither go first.
    const held = new Set(workers.filter((a) => BUSY.has(a.status)).flatMap((a) => a.uses.filter((x) => ALONE.has(x))));
    for (const a of workers) a.waitsOn = '';
    const now = this.clock.now();
    let wake = 0;
    const order = workers.filter((a) => a.status === 'queued').map((a, i) => ({ a, i, w: this.weight(s, a) })).sort((x, y) => y.w - x.w || x.i - y.i);
    for (const { a } of order) {
      if (running >= s.atOnceNow) break;
      if (a.status !== 'queued') continue;
      if (!this.depsDone(s, a)) continue;
      if (a.notBefore > now) {
        wake = wake ? Math.min(wake, a.notBefore) : a.notBefore;
        continue;
      }
      if (a.uses.some((x) => held.has(x))) continue;
      for (const x of a.uses) if (ALONE.has(x)) held.add(x);
      running += 1;
      this.startWorker(s, a);
    }
    for (const a of workers) if (a.status === 'queued' && this.depsDone(s, a)) a.waitsOn = a.uses.find((x) => held.has(x)) || '';
    if (wake && !s.wake) {
      s.wake = this.clock.setTimeout(() => {
        s.wake = null;
        this.pump(s);
      }, Math.max(0, wake - now));
    }
    if (workers.every((a) => ENDED.has(a.status))) this.afterWorkers(s);
    this.emitSoon(s);
  }

  depsDone(s, a) {
    return a.deps.every((d) => d === 'lead' || (s.agents.get(d) || {}).status === 'done');
  }

  /** A part whose dependency failed, stopped or was skipped cannot run: skipped, and so on down the chain. */
  skipDependents(s) {
    for (let changed = true; changed;) {
      changed = false;
      for (const a of s.agents.values()) {
        if (a.role !== 'worker' || a.status !== 'queued') continue;
        const bad = a.deps.map((d) => s.agents.get(d)).find((d) => d && d.role === 'worker' && ['failed', 'stopped', 'skipped'].includes(d.status));
        if (!bad) continue;
        a.status = 'skipped';
        a.skippedFor = true;
        a.endedAt = this.clock.now();
        a.error = `${bad.title} did not finish.`;
        changed = true;
      }
    }
  }

  startWorker(s, a) {
    const first = !a.sessionId;
    let text = first ? a.brief
      : a.resumeNote ? a.resumeNote
        : a.retries ? `Go on with your part. The last try stopped on an error: ${errText(a.lastErrorSeen)}` : a.brief;
    if (a.untold.length) text += `\n\nThe person added:\n${a.untold.splice(0).map((x) => `- ${x}`).join('\n')}`;
    a.resumeNote = '';
    a.status = 'running';
    this.launch(s, a, { agent: AGENT.worker, title: `Swarm: ${a.title}`, system: workerSystem(s, a), text }).catch((e) => {
      this.afterWorker(s, a, { answered: false, text: '', error: { name: 'NetworkError', data: { message: errText(e) } } });
    });
  }

  afterWorker(s, a, r) {
    if (!ACTIVE.has(s.phase) || ENDED.has(a.status)) return;
    // Cut for want of progress: again in the same session, so it keeps what it did (not counted as an error's retry).
    if (r.stalled && a.stalls < MAX_STALLS) {
      a.stalls += 1;
      a.lastErrorSeen = r.error;
      a.status = 'queued';
      a.tool = null;
      a.notBefore = 0;
      a.resumeNote = `Your last turn made no progress for ${stallMinutes(this.stallMs)} minutes and was cut short. ${GO_ON} If something keeps hanging (a command, a download, a tool), do without it and say so in your report.`;
      this.activity(a, `Restarted: after ${stallMinutes(this.stallMs)} minutes with no progress`);
      return this.pump(s);
    }
    if (r.aborted && !r.text) {
      // Stopped from somewhere else (the engine, another window): the same as Stop on this agent.
      a.status = 'stopped';
      a.error = 'Stopped.';
      a.endedAt = this.clock.now();
      a.tool = null;
      this.releaseLocks(s, a);
      this.save(s);
      return this.pump(s);
    }
    if (r.error) {
      a.lastErrorSeen = r.error;
      if (transient(r.error) && a.retries < 1) {
        a.retries += 1;
        a.status = 'queued';
        a.tool = null;
        a.notBefore = this.clock.now() + this.retryMs;
        if (is429(r.error) && !a.slowed) {
          a.slowed = true;
          this.slower(s);
        }
        this.activity(a, `Will try again: ${errText(r.error)}`);
        return this.pump(s);
      }
      a.status = 'failed';
      a.error = errText(r.error);
      a.endedAt = this.clock.now();
      a.tool = null;
      this.releaseLocks(s, a);
      this.save(s);
      return this.pump(s);
    }
    // A turn that ended without a report (cut short by a refused edit, or only tool calls): once more, for the report.
    if (!r.text && !a.nudged) {
      a.nudged = true;
      return this.prompt(s, a, { agent: AGENT.worker, system: workerSystem(s, a), text: a.refused ? `Some of your changes were refused because those files are not yours. ${NUDGE}` : NUDGE }).catch((e) => this.afterWorker(s, a, { error: { name: 'NetworkError', data: { message: errText(e) } } }));
    }
    a.status = 'done';
    a.report = block(r.text, MAX_REPORT) || 'Finished without a report.';
    a.endedAt = this.clock.now();
    a.tool = null;
    this.releaseLocks(s, a);
    this.save(s);
    this.pump(s);
  }

  releaseLocks(s, a) {
    for (const [k, holder] of s.locks) if (holder === a.id) s.locks.delete(k);
  }

  afterWorkers(s) {
    if (s.phase !== 'running') return;
    if (this.wantsFollow(s)) return this.startFollow(s);
    const workers = [...s.agents.values()].filter((a) => a.role === 'worker');
    const changed = workers.some((a) => a.files.size);
    const c = s.agents.get('check');
    if (c && c.status === 'queued' && changed) return this.startCheck(s);
    if (c && c.status === 'queued') {
      c.status = 'skipped';
      c.error = 'No files changed.';
    }
    this.startSummary(s);
  }

  startCheck(s) {
    const c = s.agents.get('check');
    this.setPhase(s, 'checking');
    this.launch(s, c, { agent: AGENT.check, title: 'Swarm: check the work', system: CHECK_SYSTEM, text: checkText(s) }).catch((e) => {
      c.status = 'failed';
      c.error = errText(e);
      c.endedAt = this.clock.now();
      this.startSummary(s);
    });
  }

  afterCheck(s, c, r) {
    if (s.phase !== 'checking' || ENDED.has(c.status)) return;
    c.status = r.aborted && !r.text ? 'stopped' : r.error && !r.text ? 'failed' : 'done';
    c.report = block(r.text, MAX_REPORT);
    c.error = r.error ? errText(r.error) : '';
    c.endedAt = this.clock.now();
    c.tool = null;
    this.startSummary(s);
  }

  /** The answer in the person's task: the reports go in as a synthetic part, the summary comes back as a normal answer. */
  async startSummary(s, note = '') {
    if (s.phase === 'summarizing' || !ACTIVE.has(s.phase)) return;
    this.setPhase(s, 'summarizing');
    const a = s.agents.get('summary');
    const capNote = s.capStopped ? `The swarm stopped at its token cap (${s.limits.tokenCap.toLocaleString('en-US')} tokens).` : '';
    try {
      // A checkpoint before this hidden message too: the files of the swarm's turn are then the swarm's changes alone.
      await Promise.resolve(this.checkpoint(s.dir, s.sessionId)).catch(() => false);
      if (!ACTIVE.has(s.phase)) return;
      a.status = 'running';
      a.startedAt = this.clock.now();
      this.bySession.set(s.sessionId, { swarm: s.id, agent: a.id, role: 'summary' });
      await this.prompt(s, a, { agent: AGENT.plan, system: SUMMARY_SYSTEM, text: summaryText(s, [capNote, note].filter(Boolean).join(' ')), synthetic: true });
    } catch (e) {
      a.status = 'failed';
      a.error = errText(e);
      this.unmapSummary(s);
      this.finish(s, this.outcome(s), s.capStopped ? STOP_REASONS.cap : null, `The summary could not be written: ${errText(e)}`);
    }
  }

  afterSummary(s, a, r) {
    if (s.phase !== 'summarizing') return;
    a.status = r.aborted && !r.text ? 'stopped' : r.error && !r.text ? 'failed' : 'done';
    a.report = block(r.text, MAX_REPORT);
    a.error = r.error ? errText(r.error) : '';
    a.endedAt = this.clock.now();
    this.unmapSummary(s);
    this.finish(s, this.outcome(s), s.capStopped ? STOP_REASONS.cap : null, a.error ? `The summary could not be written: ${a.error}` : '');
  }

  unmapSummary(s) {
    const ref = this.bySession.get(s.sessionId);
    if (ref && ref.swarm === s.id) this.bySession.delete(s.sessionId);
  }

  /** How a swarm that got to its end came out: stopped at the cap, failed when no part finished, else done. */
  outcome(s) {
    if (s.capStopped) return 'stopped';
    const workers = [...s.agents.values()].filter((a) => a.role === 'worker');
    return workers.length && !workers.some((a) => a.status === 'done') ? 'failed' : 'done';
  }

  /** The token cap: past it, running agents stop, queued ones are skipped, and the summary says what got done. */
  capCheck(s) {
    if (s.capStopped || s.tokens.total < s.limits.tokenCap) return;
    if (!['planning', 'review', 'running', 'replanning', 'checking'].includes(s.phase)) return;
    s.capStopped = true;
    const early = s.phase === 'planning' || (s.phase === 'review' && !s.round);
    const sessions = this.halt(s, { keepSummary: true });
    this.abortAll(s, sessions).then(() => this.reconcile(s, sessions)).catch(() => null);
    if (early) this.finish(s, 'stopped', STOP_REASONS.cap);
    else this.startSummary(s);
  }

  /**
   * Everything that runs stops: queued parts are skipped, running and waiting ones stopped. Returns the sessions to
   * abort (the person's own task only when the summary was running in it).
   */
  halt(s, { keepSummary = false } = {}) {
    const sessions = [];
    for (const a of s.agents.values()) {
      if (a.role === 'summary' && keepSummary) continue;
      if (a.status === 'queued') {
        a.status = 'skipped';
        a.endedAt = this.clock.now();
        continue;
      }
      if (BUSY.has(a.status)) sessions.push(...this.end(s, a, 'stopped'));
    }
    if (s.wake) {
      this.clock.clearTimeout(s.wake);
      s.wake = null;
    }
    return sessions;
  }

  /** One agent ends now (stopped): its open questions are refused, its model calls refused by the gate. */
  end(s, a, status) {
    const busy = BUSY.has(a.status);
    this.endSpan(a);
    a.status = status;
    a.endedAt = this.clock.now();
    a.tool = null;
    a.permission = null;
    a.awaiting = false;
    a.deferred = [];
    if (a.holdTimer) {
      this.clock.clearTimeout(a.holdTimer);
      a.holdTimer = null;
    }
    this.releaseLocks(s, a);
    for (const [pid, p] of [...s.pending]) {
      if (p.agentId !== a.id) continue;
      s.pending.delete(pid);
      this.reply(p.sessionId, pid, { reply: 'reject' });
    }
    if (!busy || !a.sessionId) return [];
    if (a.role === 'summary') {
      this.unmapSummary(s);
      return [a.sessionId];
    }
    if (this.gate) this.gate.stop(a.sessionId);
    return [a.sessionId];
  }

  async abortAll(s, sessions) {
    await Promise.all(sessions.map((x) => this.req(s, 'POST', `/session/${x}/abort`, {}).catch(() => null)));
  }

  /** After a stop: ask the engine until none of these sessions is busy (aborting again those that still are). */
  async reconcile(s, sessions) {
    const left = new Set(sessions);
    for (let round = 0; round < this.reconcileRounds && left.size; round++) {
      let st;
      try {
        st = (await this.req(s, 'GET', '/session/status')) || {};
      } catch {
        break;
      }
      for (const x of [...left]) {
        const t = st[x] && st[x].type;
        if (!t || t === 'idle') left.delete(x);
        else if (round > 0) this.req(s, 'POST', `/session/${x}/abort`, {}).catch(() => null);
      }
      if (left.size) await this.sleep(this.reconcileMs);
    }
    s.stuck = [...left];
  }

  fail(s, message) {
    const sessions = this.halt(s);
    this.finish(s, 'failed', null, message);
    this.abortAll(s, sessions).catch(() => null);
  }

  setPhase(s, phase) {
    s.phase = phase;
    this.save(s);
    this.emitSoon(s);
  }

  /**
   * The engine's events are the clock of a swarm; when its event stream drops for a moment (it reconnects), an agent's
   * end of turn can be missed. So while a swarm works, agents that have been at it a while are checked against
   * GET /session/status: one the engine shows idle twice in a row is taken as at the end of its turn.
   */
  watch(s) {
    if (s.watch || !ACTIVE.has(s.phase)) return;
    const tick = async () => {
      s.watch = null;
      if (!ACTIVE.has(s.phase)) return;
      const now = this.clock.now();
      const due = [...s.agents.values()].filter((a) => a.awaiting && a.sessionId && now - (a.turnStart || now) > this.watchMs * 2);
      if (due.length) {
        const st = await this.req(s, 'GET', '/session/status').catch(() => null);
        for (const a of st ? due : []) {
          if (!a.awaiting) continue;
          if (st[a.sessionId] && st[a.sessionId].type !== 'idle') a.idleSeen = 0;
          else if (++a.idleSeen >= 2) {
            a.idleSeen = 0;
            await this.idle(a.sessionId).catch((e) => this.emit('problem', e));
          }
        }
      }
      this.checkStalls(s);
      this.faster(s);
      // Nothing in motion (no part at work, none waiting out a retry): start what can start, or go on to the check.
      if (s.phase === 'running' && !s.wake && ![...s.agents.values()].some((a) => a.role === 'worker' && BUSY.has(a.status))) this.pump(s);
      if (ACTIVE.has(s.phase) && !s.watch) s.watch = this.clock.setTimeout(tick, this.watchMs);
    };
    s.watch = this.clock.setTimeout(tick, this.watchMs);
  }

  /**
   * A swarm must never sit forever on one agent. An agent at work (not waiting for the person) with no sign of life for
   * stallMs has its turn aborted; the end of that turn (idle) then starts it again in the same session. When the engine
   * does not say the turn ended within stallGraceMs of the abort, the turn is ended here.
   */
  checkStalls(s) {
    if (!ACTIVE.has(s.phase)) return;
    const now = this.clock.now();
    for (const a of s.agents.values()) {
      if (!a.awaiting || !a.sessionId || a.status === 'waiting' || ENDED.has(a.status)) continue;
      if (a.stalled) {
        if (now - a.stalledAt >= this.stallGraceMs) {
          a.stalledAt = now; // once per grace period, should the engine still not answer
          this.idle(a.sessionId).catch((e) => this.emit('problem', e));
        }
        continue;
      }
      if (now - (a.lastSeen || a.turnStart || now) < this.stallMs) continue;
      a.stalled = true;
      a.stalledAt = now;
      a.tool = null;
      this.setLive(a, 'restart');
      this.activity(a, `Stalled: no progress for ${stallMinutes(this.stallMs)} minutes, cutting this turn short`);
      this.req(s, 'POST', `/session/${a.sessionId}/abort`, {}).catch(() => null);
      this.emitSoon(s);
    }
  }

  finish(s, phase, reason = null, error = '') {
    s.phase = phase;
    s.reason = reason;
    if (error) s.error = error;
    s.endedAt = this.clock.now();
    if (s.wake) {
      this.clock.clearTimeout(s.wake);
      s.wake = null;
    }
    if (s.watch) {
      this.clock.clearTimeout(s.watch);
      s.watch = null;
    }
    if (s.sayTimer) {
      this.clock.clearTimeout(s.sayTimer);
      s.sayTimer = null;
    }
    for (const a of s.agents.values()) if (a.status === 'queued') {
      a.status = 'skipped';
      a.endedAt = a.endedAt || s.endedAt;
    }
    this.unmapSummary(s);
    this.save(s);
    this.emitSoon(s);
  }

  recount(s) {
    const t = { input: 0, output: 0, reasoning: 0, cacheWrite: 0 };
    for (const a of s.agents.values()) {
      const mine = { input: 0, output: 0, reasoning: 0, cacheWrite: 0 };
      for (const m of a.msgs.values()) for (const k of Object.keys(mine)) mine[k] += m[k];
      a.tokens = sumTokens(mine);
      a.steps = a.msgs.size;
      for (const k of Object.keys(t)) t[k] += mine[k];
    }
    s.tokens = { ...t, total: sumTokens(t) };
  }

  /** The turn is over: its stretch on the line of time ends. One that follows at once is the same stretch. */
  endSpan(a) {
    const last = a.spans[a.spans.length - 1];
    if (last && !last[1]) last[1] = this.clock.now();
    const before = a.spans[a.spans.length - 2];
    if (last && before && last[0] - before[1] < 1500) a.spans.splice(-2, 2, [before[0], last[1]]);
    if (a.spans.length > 40) a.spans.splice(1, a.spans.length - 40);
  }

  /** A step on the agent's line of time. A long one is thinned out, so the whole of it still fits. */
  mark(a, kind) {
    a.marks.push([this.clock.now(), kind]);
    if (a.marks.length > 90) a.marks = a.marks.filter((_, i) => i % 2 === 0);
  }

  activity(a, text, step) {
    if (!a) return;
    const line = { at: this.clock.now(), text: clean(text, 200) };
    if (step && STEP_ID.test(step.msg || '') && STEP_ID.test(step.part || '')) Object.assign(line, { msg: step.msg, part: step.part });
    a.activity.push(line);
    if (a.activity.length > 30) a.activity.splice(0, a.activity.length - 30);
  }

  // ---------- snapshots ----------

  snapshot(s) {
    if (!s.tokens) this.recount(s);
    const agents = [...s.agents.values()].map((a) => ({
      id: a.id, role: a.role, title: a.title, brief: a.brief, kind: a.kind, uses: [...a.uses], waitsOn: a.status === 'queued' && ACTIVE.has(s.phase) ? a.waitsOn : '', scope: [...a.scope], deps: [...a.deps],
      sessionId: a.sessionId, status: a.status, startedAt: a.startedAt, endedAt: a.endedAt, tokens: a.tokens || 0,
      tool: a.tool ? { ...a.tool } : null, steps: a.steps || 0, report: a.report, error: a.error, retries: a.retries,
      files: [...a.files], outside: [...a.outside], permission: a.permission ? { ...a.permission } : null,
      activity: a.activity.slice(-20).map((x) => ({ ...x })),
      round: a.round, replaced: a.replaced, looking: a.looking, todo: a.todo.map((t) => ({ ...t })), context: a.context, calls: { ...a.calls },
      changes: [...a.changes].map(([file, c]) => ({ file, ...c })), marks: a.marks.map((m) => [...m]), spans: a.spans.map((m) => [...m]), told: a.told.map((t) => ({ ...t })),
      say: a.stream && BUSY.has(a.status) && ACTIVE.has(s.phase) ? lastWords(a.stream.text) : '', sayKind: a.stream ? a.stream.kind : '', sayAt: a.sayAt,
      live: a.awaiting && a.live && BUSY.has(a.status) && ACTIVE.has(s.phase)
        ? { state: a.live.state, since: a.live.since, text: a.live.text, tries: a.tries, seen: a.lastSeen || a.turnStart || 0 } : null,
    }));
    const counts = { queued: 0, running: 0, waiting: 0, done: 0, failed: 0, stopped: 0, skipped: 0 };
    for (const a of agents) if (a.role === 'worker' && a.status in counts) counts[a.status] += 1;
    const snap = {
      id: s.id, sessionId: s.sessionId, where: s.where, dir: s.dir, task: s.task, goal: s.goal,
      model: { ...s.model }, chatAgent: s.chatAgent, resumes: s.resumes || 0, stallMs: this.stallMs,
      phase: s.phase, reason: s.reason, error: s.error, approval: s.approval, allowCommands: s.allowCommands,
      startedAt: s.startedAt, endedAt: s.endedAt, limits: { ...s.limits }, atOnceNow: s.atOnceNow,
      round: s.round, notes: s.notes.map((n) => ({ ...n })),
      tokens: { ...s.tokens }, tokenWarn: s.tokens.total >= s.limits.tokenCap * 0.8,
      counts, waiting: s.pending.size, checkpoint: s.checkpoint, stuck: [...s.stuck],
      agents, conflicts: [...s.conflicts.values()].map((c) => ({ file: c.file, agents: [...c.agents] })),
    };
    snap.resumable = resumableOf(snap);
    return snap;
  }

  /**
   * At most one update per updateMs (100 ms) per swarm, phase changes included: a change goes out at once when the
   * last update is old enough, else with the next one. Each update is the whole snapshot as it is when it goes out.
   */
  emitSoon(s) {
    if (!s || s.timer) return;
    const wait = Math.max(0, s.lastEmit + this.updateMs - this.clock.now());
    if (!wait) return this.emitNow(s);
    s.timer = this.clock.setTimeout(() => {
      s.timer = null;
      this.emitNow(s);
    }, wait);
  }

  emitNow(s) {
    if (s.timer) {
      this.clock.clearTimeout(s.timer);
      s.timer = null;
    }
    s.lastEmit = this.clock.now();
    this.emit('update', this.snapshot(s));
  }

  save(s) {
    if (!this.dataDir) return;
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const file = path.join(this.dataDir, `${s.id}.json`);
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ version: 1, snapshot: this.snapshot(s) }));
      fs.renameSync(`${file}.tmp`, file);
    } catch {}
  }

  /**
   * Earlier runs' swarms; one that was still working when the app closed is marked stopped ('app closed'). The newest
   * KEEP are kept; older files, and half-written ones, are removed.
   */
  load() {
    let names = [];
    try {
      names = fs.readdirSync(this.dataDir);
    } catch {
      return;
    }
    const remove = (file) => {
      try {
        fs.rmSync(file, { force: true });
      } catch {}
    };
    for (const n of names.filter((x) => /^swm_\w+\.json\.tmp$/.test(x))) remove(path.join(this.dataDir, n));
    const all = names.filter((n) => /^swm_\w+\.json$/.test(n)).map((n) => {
      const file = path.join(this.dataDir, n);
      let mtime = 0;
      try {
        mtime = fs.statSync(file).mtimeMs;
      } catch {}
      return { file, mtime };
    }).sort((a, b) => b.mtime - a.mtime);
    for (const { file } of all.slice(KEEP)) remove(file);
    const files = all.slice(0, KEEP);
    for (const { file, mtime } of files) {
      try {
        const snap = JSON.parse(fs.readFileSync(file, 'utf8')).snapshot;
        if (!snap || typeof snap.id !== 'string') continue;
        if (ACTIVE.has(snap.phase)) {
          snap.phase = 'stopped';
          snap.reason = 'app closed';
          snap.endedAt = snap.endedAt || Math.round(mtime) || Date.now();
          for (const a of snap.agents || []) {
            if (BUSY.has(a.status)) a.status = 'stopped';
            else if (a.status === 'queued') a.status = 'skipped';
            a.permission = null;
            a.tool = null;
          }
          snap.waiting = 0;
          snap.counts = { queued: 0, running: 0, waiting: 0, done: 0, failed: 0, stopped: 0, skipped: 0 };
          for (const a of snap.agents || []) if (a.role === 'worker' && a.status in snap.counts) snap.counts[a.status] += 1;
          fs.writeFileSync(file, JSON.stringify({ version: 1, snapshot: snap }));
        }
        this.history.set(snap.id, snap);
      } catch {}
    }
  }

  // ---------- helpers ----------

  must(id) {
    const s = this.swarms.get(String(id));
    if (!s) throw new Error(this.history.has(String(id)) ? 'That swarm has ended.' : 'No such swarm.');
    return s;
  }

  req(s, method, p, body) {
    return this.engine.request(method, p, body, { directory: s.dir });
  }

  sleep(ms) {
    return new Promise((r) => this.clock.setTimeout(r, ms));
  }
}

module.exports = {
  SwarmController, clampLimits, approvalOf, parsePlan, validatePlan, fallbackPlan, cleanScope, inScope, relIn, editFiles,
  transient, globRe, leftOf, lastWords, linesOf, todoList, AGENT, DEFAULTS, TOKEN_CAPS, RANGE,
};
