'use strict';
/*
 * The Swarm viewer: one swarm's agents, live, over the main column, as a board of cards, a timeline (both
 * swarm-board.js) or a graph; the swarm's card in the chat and its button in the title bar. Exposed as
 * window.exyleSwarmView:
 *
 *   mount(rootEl, handlers)    once. rootEl is the main column (#main): the viewer is an overlay inside it.
 *                              handlers: onApprove(swarmId), onCancel(swarmId), onStop(swarmId), onResume(swarmId),
 *                              onDetail(swarmId, agentId, line) -> what that step did (a row opened in an agent's list),
 *                              onStopAgent(swarmId, agentId), onAnswer(swarmId, agentId, permissionId, 'once'|'reject'),
 *                              onAllowCommands(swarmId), onClose(), and optional onOpen(swarmId),
 *                              onTell(swarmId, agentId | '', text) and onRetry(swarmId, agentId)
 *   setView('board' | 'time' | 'graph')   remembered in this window's storage
 *   update(snapshot)           any number of times, for any swarm. Missing or unknown fields are tolerated.
 *   activity(swarmId, agentId, item)   optional: a structured tool row for an agent. The engine's own lines come in
 *                              the snapshot (agents[].activity [{at, text}]) and need no call.
 *   open(swarmId, agentId?)  close()  isOpen()
 *   card(snapshot) -> element, updateCard(el, snapshot)                 the swarm's card in the chat
 *   titleButton(snapshot) -> element, updateTitleButton(el, snapshot)   "Swarm 3/8" for the title bar
 *   layout(snapshot, width, height) -> { nodes: [{id, x, y, r, ...}], edges: [{from, to, kind}], ... }
 *
 * layout() is pure and deterministic; this file also loads in node for it (module.exports), with no DOM.
 * The page has a strict CSP: nothing here writes a style attribute or inline markup. Dynamic values go through
 * el.style or SVG geometry attributes, and every string a model wrote reaches the page as text (a report goes
 * through the app's own escaping Markdown renderer when the page has one).
 */
(function () {
  // ================================================================== data

  const PHASES = ['planning', 'review', 'running', 'replanning', 'checking', 'summarizing', 'done', 'stopped', 'failed'];
  const PHASE_ALIAS = {
    plan: 'planning', planned: 'review', approval: 'review', approve: 'review', ready: 'review', agents: 'running',
    working: 'running', check: 'checking', verify: 'checking', verifying: 'checking', summary: 'summarizing',
    summarising: 'summarizing', finished: 'done', complete: 'done', completed: 'done', cancelled: 'stopped',
    canceled: 'stopped', aborted: 'stopped', error: 'failed',
  };
  const STATUSES = ['queued', 'running', 'waiting', 'done', 'failed', 'stopped', 'skipped'];
  const STATUS_ALIAS = {
    pending: 'queued', ready: 'queued', idle: 'queued', planned: 'queued', busy: 'running', working: 'running',
    active: 'running', asking: 'waiting', blocked: 'waiting', permission: 'waiting', completed: 'done',
    complete: 'done', finished: 'done', success: 'done', error: 'failed', errored: 'failed', cancelled: 'stopped',
    canceled: 'stopped', aborted: 'stopped',
  };
  const ROLES = ['lead', 'worker', 'check', 'summary'];
  const LIVE = new Set(['planning', 'review', 'running', 'replanning', 'checking', 'summarizing']);
  const ENDED = new Set(['done', 'stopped', 'failed']);
  const ENDED_AGENT = new Set(['done', 'stopped', 'failed', 'skipped']);
  const TODO = ['pending', 'in_progress', 'completed', 'cancelled'];
  // What a part was given beyond files, commands and the web (engine-config.js swarmGrants).
  const USES = { browser: 'Browser', apps: 'Apps on this computer', pictures: 'Pictures and video' };
  const TURN = { browser: 'Waits for the browser', apps: 'Waits for the mouse and keyboard' };
  const CALLS = ['read', 'edit', 'run', 'search', 'web', 'act', 'other', 'failed'];
  const pairs = (v) => (Array.isArray(v) ? v : []).filter((x) => Array.isArray(x) && x.length > 1).slice(-200);
  const LIVE_STATES = ['model', 'tool', 'retry', 'restart'];
  // A working agent with no sign of life this long is said to be quiet (amber), well before the engine restarts it.
  const QUIET_MS = 3 * 60000;

  const str = (v, max = 4000) => {
    const t = typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '';
    return t.length > max ? t.slice(0, max) : t;
  };
  const strs = (v, max = 200) => (Array.isArray(v) ? v : typeof v === 'string' && v ? [v] : [])
    .map((x) => str(x, 500).trim()).filter(Boolean).slice(0, max);
  const num = (v) => {
    const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
    return typeof n === 'number' && Number.isFinite(n) ? n : 0;
  };
  const when = (v) => {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
    if (typeof v === 'string' && v) {
      const t = Number.isFinite(Number(v)) ? Number(v) : Date.parse(v);
      return Number.isFinite(t) && t > 0 ? t : 0;
    }
    return 0;
  };
  const tokenCount = (t) => {
    if (typeof t === 'number' || typeof t === 'string') return Math.max(0, num(t));
    if (t && typeof t === 'object') return Math.max(0, num(t.total) || num(t.input) + num(t.output) + num(t.reasoning));
    return 0;
  };
  const errText = (e) => {
    if (!e) return '';
    if (typeof e === 'string') return str(e, 2000);
    if (typeof e === 'object') return str(e.message || (e.data && e.data.message) || e.name || '', 2000);
    return '';
  };
  const phaseOf = (v) => (PHASES.includes(v) ? v : PHASE_ALIAS[v] || 'planning');
  const statusOf = (v) => (STATUSES.includes(v) ? v : STATUS_ALIAS[v] || 'queued');

  function permOf(p) {
    if (!p || typeof p !== 'object') return null;
    const meta = p.metadata && typeof p.metadata === 'object' ? p.metadata : {};
    return {
      id: str(p.id || p.permissionId || p.permissionID || p.requestID, 300),
      kind: str(p.permission || p.kind || p.type || p.tool, 80),
      patterns: strs(p.patterns, 20),
      title: str(p.title, 300),
      command: str(meta.command || p.command, 4000),
      url: str(meta.url || p.url, 2000),
      file: str(meta.filepath || meta.filePath || p.file || p.path, 1000),
      diff: str(meta.diff || p.diff, 30000),
      detail: str(p.detail || p.description, 4000),
    };
  }

  function agentOf(a, id) {
    const perms = [];
    for (const raw of [a.permission].concat(Array.isArray(a.permissions) ? a.permissions : [])) {
      const p = permOf(raw);
      if (p && !perms.some((q) => q.id && q.id === p.id)) perms.push(p);
    }
    let status = statusOf(a.status);
    if (perms.length && (status === 'running' || status === 'queued')) status = 'waiting';
    const t = a.tool && typeof a.tool === 'object' ? a.tool : null;
    const lv = a.live && typeof a.live === 'object' ? a.live : null;
    const tool = t ? {
      name: str(t.name || t.tool, 80),
      target: str(t.target || t.what || t.path || t.command || t.title, 600),
      status: str(t.status, 20),
    } : null;
    return {
      id,
      role: ROLES.includes(a.role) ? a.role : 'worker',
      title: str(a.title, 300).trim(),
      brief: str(a.brief || a.prompt, 8000).trim(),
      kind: str(a.kind, 40),
      uses: strs(a.uses).filter((x) => USES[x]),
      waitsOn: TURN[a.waitsOn] ? a.waitsOn : '',
      scope: strs(a.scope),
      deps: strs(a.deps, 64),
      sessionId: str(a.sessionId || a.sessionID, 300),
      status,
      startedAt: when(a.startedAt),
      endedAt: when(a.endedAt),
      tokens: tokenCount(a.tokens),
      tool: tool && (tool.name || tool.target) ? tool : null,
      steps: Math.max(0, Math.floor(num(a.steps))),
      report: str(a.report, 60000),
      error: errText(a.error),
      files: strs(a.files),
      outside: strs(a.outside),
      perms,
      activity: Array.isArray(a.activity) ? a.activity : null,
      // What its turn is at right now (the engine's words): state, since when, and its last sign of life.
      live: lv && LIVE_STATES.includes(lv.state) ? {
        state: lv.state, since: when(lv.since), text: str(lv.text, 300).trim(), tries: Math.max(0, Math.floor(num(lv.tries))), seen: when(lv.seen),
      } : null,
      // The follow-up round that added it (0: the plan) or took it over; its last words, to-do list, lines, steps.
      round: Math.max(0, Math.floor(num(a.round))),
      replaced: Math.max(0, Math.floor(num(a.replaced))),
      say: str(a.say, 600).trim(),
      sayKind: a.sayKind === 'reasoning' ? 'reasoning' : 'text',
      sayAt: when(a.sayAt),
      todo: (Array.isArray(a.todo) ? a.todo : []).slice(0, 40)
        .map((t) => ({ text: str(t && t.text, 300).trim(), status: TODO.includes(t && t.status) ? t.status : 'pending' })).filter((t) => t.text),
      changes: (Array.isArray(a.changes) ? a.changes : []).slice(0, 200)
        .map((c) => ({ file: str(c && c.file, 1000), add: Math.max(0, Math.floor(num(c && c.add))), del: Math.max(0, Math.floor(num(c && c.del))) })).filter((c) => c.file),
      context: Math.max(0, num(a.context)),
      calls: Object.fromEntries(CALLS.map((x) => [x, Math.max(0, Math.floor(num(a.calls && a.calls[x])))])),
      marks: pairs(a.marks).map(([t, kind]) => [when(t), str(kind, 20)]).filter((m) => m[0]),
      spans: pairs(a.spans).map(([t, e]) => [when(t), when(e)]).filter((m) => m[0]),
      told: (Array.isArray(a.told) ? a.told : []).slice(-20).map((t) => ({ at: when(t && t.at), text: str(t && t.text, 4000).trim() })).filter((t) => t.text),
      synthetic: false,
    };
  }

  function synth(role, id, title) {
    const a = agentOf({ role, title }, id);
    a.synthetic = true;
    return a;
  }

  /** The snapshot, made safe to read: every field present, known values only, lead/check/summary filled in. */
  function swarmOf(raw) {
    const o = raw && typeof raw === 'object' ? raw : {};
    const phase = phaseOf(o.phase);
    const seen = new Set();
    const list = [];
    (Array.isArray(o.agents) ? o.agents : []).forEach((a, i) => {
      if (!a || typeof a !== 'object') return;
      const id = str(a.id, 300) || `agent-${i + 1}`;
      if (seen.has(id)) return;
      seen.add(id);
      list.push(agentOf(a, id));
    });
    const workers = list.filter((a) => a.role === 'worker');
    const workerIds = new Set(workers.map((w) => w.id));
    workers.forEach((w, i) => {
      w.index = i + 1;
      if (!w.title) w.title = `Agent ${i + 1}`;
      // Only other workers count as dependencies (the engine also lists 'lead' for parts that start first).
      w.deps = w.deps.filter((d, j, all) => d !== w.id && workerIds.has(d) && all.indexOf(d) === j);
    });
    const given = (role) => list.find((a) => a.role === role) || null;
    const lim = o.limits && typeof o.limits === 'object' ? o.limits : {};
    const plan = o.plan && typeof o.plan === 'object' ? o.plan : {};
    const lead = given('lead') || synth('lead', '__lead', 'Lead');
    if (!lead.title) lead.title = 'Lead';
    let check = given('check');
    if (!check && workers.length && (o.check === true || plan.check === true || lim.check === true)) {
      check = synth('check', '__check', 'Check');
    }
    let summary = given('summary');
    if (!summary && workers.length) summary = synth('summary', '__summary', 'Summary');
    if (check && !check.title) check.title = 'Check';
    if (summary && !summary.title) summary.title = 'Summary';
    const stopped = phase === 'stopped' || phase === 'failed';
    if (check && check.synthetic) {
      check.status = phase === 'checking' ? 'running' : phase === 'summarizing' || phase === 'done' ? 'done'
        : stopped ? 'skipped' : 'queued';
    }
    if (summary && summary.synthetic) {
      summary.status = phase === 'summarizing' ? 'running' : phase === 'done' ? 'done' : stopped ? 'skipped' : 'queued';
    }
    // The lead's look follows the swarm's phase; its own status only adds approvals or a failure.
    lead.visual = lead.perms.length ? 'waiting' : !lead.synthetic && lead.status === 'failed' ? 'failed' : {
      planning: 'running', review: 'waiting', running: 'active', replanning: 'running', checking: 'active', summarizing: 'active',
      done: 'done', stopped: 'stopped', failed: 'failed',
    }[phase];
    const all = [lead].concat(workers, check ? [check] : [], summary ? [summary] : []);
    const byId = new Map(all.map((a) => [a.id, a]));
    const spent = all.reduce((sum, a) => sum + a.tokens, 0);
    const conflicts = (Array.isArray(o.conflicts) ? o.conflicts : [])
      .filter((c) => c && typeof c === 'object' && str(c.file))
      .map((c) => ({ file: str(c.file, 1000), agents: strs(c.agents, 20) })).slice(0, 50);
    return {
      id: str(o.id, 300),
      sessionId: str(o.sessionId || o.sessionID, 300),
      task: str(o.task || o.goal || plan.goal, 6000).trim(),
      goal: str(o.goal || plan.goal, 6000).trim(),
      phase,
      startedAt: when(o.startedAt),
      endedAt: when(o.endedAt),
      limits: { maxAgents: num(lim.maxAgents), atOnce: num(lim.atOnce), tokenCap: num(lim.tokenCap) },
      atOnceNow: num(o.atOnceNow),
      tokens: tokenCount(o.tokens) || spent,
      error: errText(o.error),
      reason: str(o.reason, 40),
      note: str(o.note, 400) || REASON_WORD[str(o.reason, 40)] || '',
      approval: ['ask', 'auto', 'read'].includes(o.approval) ? o.approval : '',
      allowCommands: o.allowCommands === true,
      // A swarm that stopped with work left that can go on where it was (Continue).
      resumable: o.resumable === true,
      // An agent with no sign of life this long is cut and started again by the engine (0: not known).
      stallMs: Math.max(0, num(o.stallMs)),
      // Sessions that were still busy after a stop (the engine asked them to stop and they did not answer).
      stuck: strs(o.stuck, 50),
      conflicts,
      round: Math.max(0, Math.floor(num(o.round))),
      notes: (Array.isArray(o.notes) ? o.notes : []).slice(-20).map((t) => ({ at: when(t && t.at), text: str(t && t.text, 4000).trim() })).filter((t) => t.text),
      // The parts that count: one a later part took over does not.
      parts: workers.filter((w) => !w.replaced),
      lead, workers, check, summary, all, byId,
    };
  }

  /** Whether an agent is still a proposal: the whole plan is, or only the parts the lead wants to add. */
  const plannedOf = (n, a) => n.phase === 'review' && a.role !== 'lead' && (!n.round || (a.role === 'worker' && a.round === n.round));
  /** Whether a part can be tried again now: it did not finish, and the agents are still at it. */
  const canRetry = (n, a) => a.role === 'worker' && !a.replaced && ['failed', 'stopped', 'skipped'].includes(a.status)
    && ['running', 'replanning'].includes(n.phase) && typeof S.handlers.onRetry === 'function';
  /** Whether a message to this agent would be read: at work or still to start, or a part that can take it up again. */
  const canTell = (n, a) => !a.synthetic && typeof S.handlers.onTell === 'function' && LIVE.has(n.phase) && n.phase !== 'summarizing' && n.phase !== 'review'
    && a.role !== 'summary' && (['running', 'waiting'].includes(a.status) || (a.role !== 'lead' && a.status === 'queued') || (a.role === 'worker' && !a.replaced && n.phase === 'running'));

  /** Why a swarm ended early, in words (the engine's snapshot.reason). */
  const REASON_WORD = {
    stopped: 'You stopped it', cancelled: 'You cancelled the plan', 'token cap': 'It reached the token cap',
    'app closed': 'The app closed while it ran', 'engine restarted': 'The agent engine restarted',
    'engine stopped': 'The agent engine stopped', 'signed out': 'You signed out', 'task deleted': 'The task was deleted',
  };

  function countsOf(n) {
    const c = { queued: 0, running: 0, waiting: 0, done: 0, failed: 0, stopped: 0, skipped: 0 };
    for (const w of n.parts) c[w.status]++;
    return c;
  }

  const approvalsOf = (n) => n.all.reduce((sum, a) => sum + a.perms.length, 0);

  // ================================================================== words and numbers

  const trim1 = (x) => {
    const v = Math.floor(x * 10) / 10;
    return Number.isInteger(v) ? String(v) : v.toFixed(1);
  };
  /** 950, 4.2k, 412k, 1.2M, 12M. Never rounded up. */
  function fmtTokens(v) {
    const n = Math.max(0, Math.floor(num(v)));
    if (n < 1000) return String(n);
    if (n < 1e4) return `${trim1(n / 1e3)}k`;
    if (n < 1e6) return `${Math.floor(n / 1e3)}k`;
    if (n < 1e7) return `${trim1(n / 1e6)}M`;
    return `${Math.floor(n / 1e6)}M`;
  }
  const fmtFull = (v) => Math.max(0, Math.floor(num(v))).toLocaleString('en-US');
  function fmtDur(ms) {
    const s = Math.max(0, Math.floor(num(ms) / 1000));
    const pad = (x) => String(x).padStart(2, '0');
    if (s >= 3600) return `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
    return `${Math.floor(s / 60)}:${pad(s % 60)}`;
  }
  /** The time of day, to the second, without AM or PM (a row's stamp); the whole date and time for its tooltip. */
  function fmtClock(ms) {
    const d = new Date(num(ms));
    const pad = (x) => String(x).padStart(2, '0');
    return `${((d.getHours() + 11) % 12) + 1}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  const fmtWhen = (ms) => new Date(num(ms)).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });
  const PHASE_WORD = {
    planning: 'Planning', review: 'Plan ready', running: 'Running', replanning: 'Reading the reports', checking: 'Checking', summarizing: 'Summarizing',
    done: 'Done', stopped: 'Stopped', failed: 'Failed',
  };
  const LEAD_WORD = {
    planning: 'Planning', review: 'Needs your OK', running: 'Coordinating', replanning: 'Reading the reports', checking: 'Checking',
    summarizing: 'Summarizing', done: 'Done', stopped: 'Stopped', failed: 'Failed',
  };
  const STATUS_WORD = {
    queued: 'Queued', running: 'Running', waiting: 'Needs approval', done: 'Done', failed: 'Failed',
    stopped: 'Stopped', skipped: 'Skipped',
  };
  const ROLE_WORD = { lead: 'Lead', check: 'Check', summary: 'Summary' };
  const STEP_WORD = { todo: 'not started', now: 'now', wait: 'waiting for you', done: 'done', skip: 'skipped', stopped: 'stopped', failed: 'failed' };

  /** "C:\\work\\app\\src\\auth\\login.ts" -> "auth/login.ts". Commands and other text are left alone. */
  function shortPath(t) {
    const s = str(t, 600).trim();
    if (!/[\\/]/.test(s) || /\s/.test(s) || /^https?:/i.test(s)) return s;
    const parts = s.split(/[\\/]+/).filter(Boolean);
    return parts.length <= 2 ? parts.join('/') : parts.slice(-2).join('/');
  }
  const firstLine = (t, max = 140) => {
    const s = str(t, 4000).trim().split(/\r?\n/).find((l) => l.trim()) || '';
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  };

  // Tool names as the engine sends them (swarm.js toolView: part.tool), and the older names some events still use.
  const VERB_NOW = {
    write: 'Writing', edit: 'Editing', multiedit: 'Editing', apply_patch: 'Editing', patch: 'Editing',
    read: 'Reading', bash: 'Running', glob: 'Finding', grep: 'Searching', list: 'Listing', webfetch: 'Fetching',
    websearch: 'Searching', search_web: 'Searching', todowrite: 'Planning', task: 'Helper', reasoning: 'Thinking',
    skill: 'Using a skill', web_browser_navigate: 'Opening', web_browser_click: 'Clicking', web_browser_type: 'Typing in', web_browser_fill_form: 'Filling in a form',
    web_browser_snapshot: 'Looking at the page', computer_click: 'Clicking in an app', computer_type_text: 'Typing in an app', computer_snapshot: 'Looking at an app', computer_launch: 'Opening',
    media_create_image: 'Making a picture:', media_make_video: 'Making a video:', sbt_fetch_or_scrape: 'Reading', sbt_fetch_url: 'Fetching', sbt_deep_research: 'Researching',
  };
  const VERB_DONE = {
    write: 'Wrote', edit: 'Edited', multiedit: 'Edited', apply_patch: 'Edited', patch: 'Edited', read: 'Read',
    bash: 'Ran', glob: 'Found', grep: 'Searched', list: 'Listed', webfetch: 'Fetched', websearch: 'Searched',
    search_web: 'Searched', todowrite: 'Planned', task: 'Helper', reasoning: 'Thought', skill: 'Used a skill',
  };
  const ROW_DONE = {
    write: 'Wrote file', edit: 'Edited file', multiedit: 'Edited file', apply_patch: 'Edited files',
    patch: 'Edited files', read: 'Read', bash: 'Ran command', glob: 'Looked for files', grep: 'Searched',
    list: 'Listed folder', webfetch: 'Fetched page', websearch: 'Searched the web', search_web: 'Searched the web',
    todowrite: 'Updated plan', todoread: 'Read plan', task: 'Helper agent', reasoning: 'Thinking', question: 'Asked you',
    skill: 'Used a skill',
  };
  const ROW_NOW = {
    write: 'Write file', edit: 'Edit file', multiedit: 'Edit file', apply_patch: 'Edit files', patch: 'Edit files',
    read: 'Read file', bash: 'Run command', glob: 'Find files', grep: 'Search', list: 'List folder',
    webfetch: 'Fetch page', websearch: 'Search the web', search_web: 'Search the web', todowrite: 'Update plan',
    todoread: 'Read plan', task: 'Helper agent', reasoning: 'Thinking', question: 'Question', skill: 'Use a skill',
  };
  // Tools whose target is one file or folder: a node's label shows just its name.
  const FILE_TOOLS = new Set(['read', 'edit', 'write', 'multiedit', 'apply_patch', 'patch', 'list']);
  /** "src/renderer/settings/appearance.ts" -> "appearance.ts". */
  const baseName = (t) => {
    const s = shortPath(t);
    return /\s/.test(s) || /^https?:/i.test(s) ? s : s.split('/').pop();
  };
  function toolWords(name, done) {
    const t = str(name, 80);
    const b = /^web_browser_(.+)$/.exec(t);
    const c = /^computer_(.+)$/.exec(t);
    if (b) return `Browser: ${b[1].replace(/_/g, ' ')}`;
    if (c) return `Computer: ${c[1].replace(/_/g, ' ')}`;
    return (done ? ROW_DONE : ROW_NOW)[t] || t.replace(/_/g, ' ') || 'Step';
  }
  // The engine's activity is a short line per step ("Edited src/a.ts", "Asks: Run: npm test"): verb, icon, look.
  const LINE_VERBS = [
    ['Searched the web for', 'globe', 'done'], ['Searched for', 'search', 'done'], ['Looked for', 'search', 'done'],
    ['Listed', 'search', 'done'], ['Edited', 'edit', 'done'], ['Wrote', 'edit', 'done'], ['Changed', 'edit', 'done'],
    ['Read', 'file', 'done'], ['Ran', 'terminal', 'done'], ['Fetched', 'globe', 'done'], ['Updated its plan', 'list', 'done'],
    ['Used a skill', 'stack', 'done'], ['Asks:', 'shield', 'note'], ['Allowed:', 'shield', 'done'],
    ['Not allowed:', 'alert', 'declined'], ['Trying again:', 'clock', 'note'], ['Will try again:', 'clock', 'note'],
    ['Waiting to try again', 'clock', 'note'], ['Stalled:', 'alert', 'declined'], ['Restarted:', 'clock', 'note'],
    ['Continued:', 'play', 'note'],
  ];

  // Lines that are a step the agent took with a tool: opened, such a row shows the whole command and what came back.
  const STEP_VERBS = new Set(['Searched the web for', 'Searched for', 'Looked for', 'Listed', 'Edited', 'Wrote', 'Changed', 'Read', 'Ran',
    'Fetched', 'Updated its plan', 'Used a skill']);

  function lineOf(item, fallbackKey) {
    let text = str(item.text, 400).trim();
    let status = 'done';
    if (/\(did not work\)$/.test(text)) {
      text = text.replace(/\s*\(did not work\)$/, '');
      status = 'failed';
    }
    const v = LINE_VERBS.find(([w]) => text.startsWith(w) && (text.length === w.length || w.endsWith(':') || /[\s:]/.test(text[w.length])));
    const at = when(item.at || item.time);
    const msg = str(item.msg, 120);
    const part = str(item.part, 120);
    return {
      key: str(item.id, 300) || `${at}|${fallbackKey}`,
      tool: '',
      icon: v ? v[1] : 'doc',
      label: v ? v[0].replace(/:$/, '') : text,
      target: v ? text.slice(v[0].length).replace(/^:?\s*/, '') : '',
      status: status === 'failed' ? 'failed' : v ? v[2] : 'note',
      t0: at,
      t1: at,
      line: true,
      full: text,
      // A line that names its step, or (from an older swarm) one that reads like a step: the app can look it up.
      step: !!(msg && part) || (v ? STEP_VERBS.has(v[0]) && !/, which is not one of its files$/.test(text) : /^Used \S/.test(text)),
      src: { at: item.at || item.time || 0, text: str(item.text, 400), msg, part },
    };
  }

  const INPUT_WORD = {
    command: 'Command', description: 'Why', filePath: 'File', path: 'Path', pattern: 'Pattern', url: 'Address', query: 'Search',
    content: 'Content', oldString: 'Replaced', newString: 'With', include: 'In files', timeout: 'Time limit (ms)', workdir: 'Folder',
  };
  const DENIED = /^The user has specified a rule which prevents you from using this specific tool call/;
  const big = (v, max) => {
    const t = typeof v === 'string' ? v : '';
    return t.length > max ? t.slice(0, max) : t;
  };
  /** What a step did, as the app gave it (swarm:detail), with nothing taken on trust. */
  function detailOf(x) {
    if (!x || typeof x !== 'object') return null;
    return {
      tool: str(x.tool, 80),
      status: x.status === 'error' ? 'error' : 'completed',
      title: str(x.title, 200),
      input: (Array.isArray(x.input) ? x.input : []).slice(0, 12)
        .map((f) => ({ name: str(f && f.name, 40), text: big(f && f.text, 8000) })).filter((f) => f.name && f.text),
      output: big(x.output, 30000),
      outputChars: Math.max(0, Math.floor(num(x.outputChars))),
      error: big(x.error, 8000),
      exit: typeof x.exit === 'number' && Number.isFinite(x.exit) ? x.exit : null,
      start: when(x.start),
      end: when(x.end),
    };
  }

  /**
   * What a working agent is at right now, for the live row of its list, the line at the top of its drawer and (when it
   * needs a look) the line under its node. tone: 'run' (fine), 'warn' (calls failing, or quiet too long), 'wait' (it
   * waits for the person). quiet: how long since its last sign of life.
   */
  function liveOf(n, a, now) {
    if (!LIVE.has(n.phase) || n.phase === 'review' || a.synthetic) return null;
    if (a.status === 'waiting') {
      const p = a.perms[0];
      return { state: 'wait', label: 'Waiting for you', what: p && p.title ? firstLine(p.title, 200) : 'needs your approval', tone: 'wait', since: 0, quiet: 0, spin: false };
    }
    if (a.status !== 'running') return null;
    const lv = a.live;
    if (!lv) return { state: 'start', label: 'Starting', what: '', tone: 'run', since: 0, quiet: 0, spin: true };
    const quiet = lv.seen ? Math.max(0, now - lv.seen) : 0;
    const stale = quiet >= QUIET_MS;
    if (lv.state === 'restart') return { state: 'restart', label: 'Restarting', what: 'no progress, its turn was cut short', tone: 'warn', since: lv.since, quiet, spin: true };
    if (lv.state === 'retry') {
      return { state: 'retry', label: 'Waiting to try again', what: lv.text || 'the last call failed', tone: 'warn', since: lv.since, quiet, spin: true, tries: lv.tries };
    }
    if (lv.state === 'tool' && a.tool) {
      return { state: 'tool', label: VERB_NOW[a.tool.name] || toolWords(a.tool.name, false), what: a.tool.target, tool: a.tool.name, tone: stale ? 'warn' : 'run', since: lv.since, quiet, spin: true };
    }
    if (lv.tries) return { state: 'model', label: 'Trying again', what: `try ${lv.tries + 1}, waiting for the model`, tone: 'warn', since: lv.since, quiet, spin: true, tries: lv.tries };
    return { state: 'model', label: 'Thinking', what: 'waiting for the model', tone: stale ? 'warn' : 'run', since: lv.since, quiet, spin: true };
  }

  /** When a working agent needs a look: how long it has made no progress, why, and when the engine restarts it. */
  function healthOf(n, a, L) {
    if (!L || !a.live || a.status !== 'running') return '';
    if (L.state === 'restart') return `No progress for ${fmtDur(n.stallMs || L.quiet)}: its turn was cut short and it is starting again where it was.`;
    if (L.quiet < QUIET_MS) return '';
    const why = L.state === 'retry' || L.tries ? 'its calls to the model keep failing' : L.state === 'tool' ? 'a tool has not come back' : 'the model has not answered';
    const left = n.stallMs ? n.stallMs - L.quiet : 0;
    const next = !n.stallMs ? '' : left > 0 ? ` If that goes on, it is restarted in ${fmtDur(left)}.` : ' It is being restarted.';
    return `No progress for ${fmtDur(L.quiet)}: ${why}.${next}`;
  }

  /** For the line under a node: only what needs a look (else the node says what it does, as before). */
  function liveWarn(n, a, now) {
    if (a.status !== 'running' || !a.live) return '';
    const L = liveOf(n, a, now);
    if (!L || L.tone !== 'warn') return '';
    if (L.state === 'restart') return 'Restarting';
    if (L.quiet >= QUIET_MS) return `No progress ${fmtDur(L.quiet)}`;
    return L.state === 'retry' ? 'Waiting to try again' : L.label;
  }

  /**
   * A failure in a few words, for a node's label: the cause without the engine's lead-in
   * ("The agent stopped on an error: 429 Too many requests." -> "429 Too many requests"). The drawer shows it whole.
   */
  function shortErr(t) {
    let s = firstLine(t, 400).replace(/\.$/, '');
    const m = /^([^:]{3,60}):\s+(\S.*)$/.exec(s);
    if (m && /error|could not|couldn't|failed|did not|stopped/i.test(m[1])) s = m[2];
    return s ? s[0].toUpperCase() + s.slice(1) : '';
  }

  /**
   * The one-line "what it is doing" under a node: "Editing appearance.ts". `short`: a node's label, which names only
   * the file; elsewhere the last two parts of its path ("settings/appearance.ts").
   */
  function actionOf(a, short) {
    if (a.status === 'waiting') return 'Needs approval';
    if (a.status === 'failed') return (short ? shortErr(a.error) : firstLine(a.error, 80)) || 'Failed';
    if (a.status === 'stopped') return 'Stopped';
    if (a.status === 'skipped') return 'Skipped';
    if (a.status === 'done') return a.files.length ? `Changed ${a.files.length} file${a.files.length === 1 ? '' : 's'}` : 'Done';
    if (a.status === 'queued' && a.waitsOn) return TURN[a.waitsOn];
    if (a.status === 'queued') return a.deps.length ? `Waits for ${a.deps.length === 1 ? '1 agent' : `${a.deps.length} agents`}` : 'Queued';
    if (a.tool) {
      // The engine sends the tool only while it runs (no status); a status, when given, says if it still runs.
      const live = !a.tool.status || a.tool.status === 'running' || a.tool.status === 'pending';
      const verb = (live ? VERB_NOW : VERB_DONE)[a.tool.name] || toolWords(a.tool.name, !live);
      const what = a.tool.name === 'bash' ? firstLine(a.tool.target, 60) : short && FILE_TOOLS.has(a.tool.name) ? baseName(a.tool.target) : shortPath(a.tool.target);
      return a.tool.target ? `${verb} ${what}` : verb;
    }
    // Between tools: its last step ("Edited src/a.ts"), else it is thinking.
    const last = a.activity && a.activity.length ? a.activity[a.activity.length - 1] : null;
    if (last && typeof last.text === 'string' && last.text.trim()) {
      const r = lineOf(last, '');
      const file = ['file', 'edit'].includes(r.icon);
      if (r.status === 'done' && r.icon !== 'shield') return r.target ? `${r.label} ${file ? (short ? baseName(r.target) : shortPath(r.target)) : firstLine(r.target, 60)}` : r.label;
    }
    return 'Thinking';
  }
  function scopeLine(a) {
    if (!a.scope.length && a.uses.length) return `Uses ${a.uses.map((x) => ({ browser: 'the browser', apps: 'your apps', pictures: 'pictures' })[x]).join(' and ')}`;
    if (!a.scope.length) return a.kind === 'research' ? 'Reads only' : a.kind === 'act' ? 'Uses commands' : 'No files named';
    const first = shortPath(a.scope[0]);
    return a.scope.length > 1 ? `${first} +${a.scope.length - 1}` : first;
  }
  /** In a plan: when a part starts ("After 1, 3"). What it touches is the line above. */
  function depsLine(a, n) {
    const idx = a.deps.map((d) => (n.byId.get(d) || {}).index).filter(Boolean);
    return idx.length ? `After ${idx.join(', ')}` : 'Starts first';
  }

  // ================================================================== layout (pure)

  const HALO = 5; // room for the running arc and the focus ring around a node
  const MARGIN = 18; // from the edge of the graph area
  // comfort: the gap kept between nodes while placing them (tighter when labels shrink).
  const GAP_ANGLE = (64 * Math.PI) / 180; // the opening on the right where Check and Summary sit
  // Label sizes (swarm.css sets the type to match): full = title on two lines, what it does, tokens;
  // compact = two-line title and what it does; mini = two-line title; tiny = one-line title.
  const LEAD_ALONE_W = 260;
  const MODES = {
    full: { comfort: 10, r: 21, lw: 144, lh: 60, gap: 7, leadR: 34, leadLW: 156, leadLH: 26, endR: 23, endLW: 108, endLH: 31 },
    compact: { comfort: 8, r: 19, lw: 128, lh: 45, gap: 6, leadR: 30, leadLW: 156, leadLH: 26, endR: 21, endLW: 104, endLH: 31 },
    mini: { comfort: 7, r: 17, lw: 108, lh: 30, gap: 5, leadR: 28, leadLW: 150, leadLH: 24, endR: 19, endLW: 96, endLH: 30 },
    tiny: { comfort: 6, r: 16, lw: 100, lh: 16, gap: 5, leadR: 27, leadLW: 148, leadLH: 24, endR: 18, endLW: 88, endLH: 16 },
  };
  // Fuller labels first, then fewer rings, then a rounder ring, then a fuller inner ring: the first that fits wins.
  const ATTEMPTS = [];
  for (const key of ['full', 'compact', 'mini', 'tiny']) {
    for (const R of key === 'tiny' ? [1, 2, 3, 4] : [1, 2, 3]) {
      for (const fuller of R > 1 ? [0, 1] : [0]) {
        for (const stretch of [1, 1.22, 1.45]) ATTEMPTS.push({ R, key, stretch, fuller });
      }
    }
  }

  const clampNum = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const sideFor = (th) => {
    const c = Math.cos(th);
    return c <= -0.6 ? 'left' : c >= 0.6 ? 'right' : Math.sin(th) < 0 ? 'above' : 'below';
  };
  function labelRect(r, side, lw, lh, gap) {
    if (side === 'above') return { x: -lw / 2, y: -r - gap - lh, w: lw, h: lh };
    if (side === 'left') return { x: -r - gap - lw, y: -lh / 2, w: lw, h: lh };
    if (side === 'right') return { x: r + gap, y: -lh / 2, w: lw, h: lh };
    return { x: -lw / 2, y: r + gap, w: lw, h: lh };
  }
  function boxAt(x, y, r, l) {
    const R = r + HALO;
    return {
      x0: Math.min(x - R, x + l.x), y0: Math.min(y - R, y + l.y),
      x1: Math.max(x + R, x + l.x + l.w), y1: Math.max(y + R, y + l.y + l.h),
    };
  }
  function mk(id, role, x, y, r, side, lw, lh, gap, extra) {
    const label = labelRect(r, side, lw, lh, gap);
    return Object.assign({ id, role, x, y, r, side, label, box: boxAt(x, y, r, label), ring: -1, angle: 0 }, extra);
  }
  const hit = (a, b, g) => a.x0 < b.x1 + g && b.x0 < a.x1 + g && a.y0 < b.y1 + g && b.y0 < a.y1 + g;
  function clash(list, others, g) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) if (hit(list[i].box, list[j].box, g)) return true;
      for (const o of others) if (hit(list[i].box, o.box, g)) return true;
    }
    return false;
  }
  function extent(list) {
    let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
    for (const n of list) {
      x0 = Math.min(x0, n.box.x0); y0 = Math.min(y0, n.box.y0);
      x1 = Math.max(x1, n.box.x1); y1 = Math.max(y1, n.box.y1);
    }
    return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
  }

  /** How many steps of dependencies come before each worker (cycles cannot loop). */
  function depthsOf(workers) {
    const ids = new Set(workers.map((w) => w.id));
    const d = new Map(workers.map((w) => [w.id, 0]));
    for (let pass = 0; pass < workers.length; pass++) {
      let changed = false;
      for (const w of workers) {
        for (const dep of w.deps) {
          if (!ids.has(dep) || dep === w.id) continue;
          const v = d.get(dep) + 1;
          if (v > d.get(w.id) && v < workers.length) {
            d.set(w.id, v);
            changed = true;
          }
        }
      }
      if (!changed) break;
    }
    return d;
  }

  /**
   * The order around a ring: depth first from the parts that start first, so an agent sits next to the ones it
   * waits for and dependency edges stay short. Plan order breaks ties; a cycle (the engine drops them) falls back to it.
   */
  function dagOrder(workers) {
    const ids = new Set(workers.map((w) => w.id));
    const parents = new Map(workers.map((w) => [w.id, w.deps.filter((d) => ids.has(d) && d !== w.id)]));
    const kids = new Map(workers.map((w) => [w.id, []]));
    for (const w of workers) for (const d of parents.get(w.id)) kids.get(d).push(w.id);
    const done = new Set();
    const out = [];
    const visit = (id) => {
      if (done.has(id)) return;
      done.add(id);
      out.push(id);
      for (const k of kids.get(id)) if (parents.get(k).every((p) => done.has(p))) visit(k);
    };
    for (const w of workers) if (!parents.get(w.id).length) visit(w.id);
    for (const w of workers) visit(w.id);
    return out;
  }

  /**
   * One ring's order, starting from dagOrder: a part moves to another place on the ring whenever that makes the
   * dependency edges shorter in total, until no move does. Deterministic; at most 16 parts, so it is quick.
   */
  function arrange(ids, workers) {
    const on = new Set(ids);
    const pairs = [];
    for (const w of workers) if (on.has(w.id)) for (const d of w.deps) if (on.has(d) && d !== w.id) pairs.push([d, w.id]);
    if (!pairs.length || ids.length < 3) return ids;
    const cost = (list) => {
      const at = new Map(list.map((id, i) => [id, i]));
      let c = 0;
      for (const [a, b] of pairs) c += Math.abs(at.get(a) - at.get(b));
      return c;
    };
    let best = ids.slice();
    let low = cost(best);
    for (let pass = 0; pass < 12; pass++) {
      let moved = false;
      for (let i = 0; i < best.length; i++) {
        for (let j = 0; j < best.length; j++) {
          if (i === j) continue;
          const next = best.slice();
          const [id] = next.splice(i, 1);
          next.splice(j, 0, id);
          const c = cost(next);
          if (c < low) {
            best = next;
            low = c;
            moved = true;
          }
        }
      }
      if (!moved) break;
    }
    return best;
  }

  /** Splits the workers into rings, inner first. Agents that wait on others go further out. */
  function ringsFor(workers, R, fuller) {
    const n = workers.length;
    const rank = new Map(dagOrder(workers).map((id, i) => [id, i]));
    if (R <= 1 || n < 2) return [arrange(workers.map((w) => w.id).sort((a, b) => rank.get(a) - rank.get(b)), workers)];
    const d = depthsOf(workers);
    const order = workers.map((w) => ({ id: w.id, i: rank.get(w.id), d: d.get(w.id) })).sort((a, b) => a.d - b.d || a.i - b.i);
    const shares = R === 2 ? [fuller ? 0.44 : 0.38] : R === 3 ? (fuller ? [0.25, 0.35] : [0.21, 0.33])
      : fuller ? [0.17, 0.24, 0.29] : [0.14, 0.22, 0.29];
    const sizes = [];
    let left = n;
    for (const share of shares) {
      const k = Math.max(2, Math.min(left - 2, Math.round(n * share)));
      sizes.push(k);
      left -= k;
    }
    sizes.push(left);
    const rings = [];
    const place = new Map(); // id -> 0..1 along its ring
    const byId = new Map(workers.map((w) => [w.id, w]));
    let at = 0;
    for (const k of sizes) {
      let part = order.slice(at, at + k).sort((a, b) => a.i - b.i).map((o) => o.id);
      at += k;
      if (!part.length) continue;
      if (!rings.length) part = arrange(part, workers);
      else {
        const want = new Map(part.map((id) => {
          const ps = byId.get(id).deps.filter((p) => place.has(p)).map((p) => place.get(p));
          return [id, ps.length ? ps.reduce((x, y) => x + y, 0) / ps.length : rank.get(id) / Math.max(1, n - 1)];
        }));
        part.sort((a, b) => want.get(a) - want.get(b) || rank.get(a) - rank.get(b));
      }
      part.forEach((id, i) => place.set(id, part.length > 1 ? i / (part.length - 1) : 0.5));
      rings.push(part);
    }
    return rings;
  }

  /**
   * One ring's nodes. Labels point outward; only the outermost ring puts them beside a node, since a label
   * beside a node on an inner ring would reach into the ring outside it.
   */
  function ringNodes(ids, j, rho, a, off, M, outermost) {
    const step = (2 * Math.PI - GAP_ANGLE) / ids.length;
    return ids.map((id, i) => {
      // Counter-clockwise from just above the opening, like the letter C.
      const th = -(GAP_ANGLE / 2 + (i + 0.5 + off) * step);
      const side = outermost ? sideFor(th) : Math.sin(th) < 0 ? 'above' : 'below';
      return mk(id, 'worker', a * rho * Math.cos(th), rho * Math.sin(th), M.r, side, M.lw, M.lh, M.gap,
        { ring: j, angle: th });
    });
  }

  /** The smallest radius at which a ring clears itself and everything placed so far, or null. */
  function scanRing(ids, j, start, a, off, M, placed, aw, ah, force, outermost) {
    const ok = (p) => {
      const nodes = ringNodes(ids, j, p, a, off, M, outermost);
      if (!force) {
        const e = extent(placed.concat(nodes));
        if (e.h > ah || e.w > aw) return { stop: true };
      }
      return clash(nodes, placed, M.comfort) ? null : { nodes };
    };
    let p = start;
    for (let guard = 0; guard < 400; guard++, p += 8) {
      const r = ok(p);
      if (r && r.stop) return null;
      if (r) {
        // Coarse steps found a fit: walk back in single pixels to the smallest one.
        let best = { p, nodes: r.nodes };
        for (let q = p - 1; q > p - 8 && q >= start; q--) {
          const s = ok(q);
          if (!s || s.stop) break;
          best = { p: q, nodes: s.nodes };
        }
        return best;
      }
    }
    return null;
  }

  function placeEnds(g, M, placed, ringRX, aw, force) {
    const out = [];
    const scan = (id, role, x0) => {
      for (let x = x0, guard = 0; guard < 600; x += 2, guard++) {
        const nd = mk(id, role, x, 0, M.endR, 'below', M.endLW, M.endLH, M.gap);
        if (!clash([nd], placed.concat(out), M.comfort)) return nd;
        if (!force && extent(placed.concat(out, [nd])).w > aw) return null;
      }
      return null;
    };
    let x = Math.max(M.leadR + M.endR + 2 * HALO + 34, 0.55 * ringRX);
    if (g.check) {
      const nd = scan(g.check.id, 'check', x);
      if (!nd) return null;
      out.push(nd);
      x = nd.x + 2 * (M.endR + HALO) + 40;
    }
    if (g.summary) {
      const nd = scan(g.summary.id, 'summary', Math.max(x, 0.95 * ringRX));
      if (!nd) return null;
      out.push(nd);
    }
    return out;
  }

  function tryLayout(g, W, H, R, key, force, stretch = 1, fuller = 0) {
    const M = MODES[key];
    const aw = W - 2 * MARGIN;
    const ah = H - 2 * MARGIN;
    const n = g.workers.length;
    // Alone (still planning), the lead's label also holds what it is doing.
    const lead = mk(g.lead.id, 'lead', 0, 0, M.leadR, 'below', n ? M.leadLW : LEAD_ALONE_W, n ? M.leadLH : M.leadLH + 20, 10);
    let a = 1;
    let groups = [];
    let radii = [];
    let offs = [];
    if (n) {
      // The ring is an ellipse as wide as the area allows (labels on its left, Check and Summary on its right).
      const base = (aw - (M.r + M.gap + M.lw) - M.endLW) / Math.max(1, ah - 2 * (M.r + M.gap + M.lh + HALO));
      a = clampNum(base * stretch, 0.95, 2.2);
      groups = ringsFor(g.workers, R, fuller);
      const placed = [lead];
      let start = M.leadR + M.r + 2 * HALO + 26;
      for (let j = 0; j < groups.length; j++) {
        let best = null;
        const outermost = j === groups.length - 1;
        // Outer rings may turn a little, so their nodes sit between the ones inside them.
        for (const off of j === 0 ? [0] : [0, 0.25, -0.25, 0.5, -0.5]) {
          const r = scanRing(groups[j], j, start, a, off, M, placed, aw, ah, force, outermost);
          if (r && (!best || r.p < best.p)) best = { p: r.p, nodes: r.nodes, off };
        }
        if (!best) return null;
        placed.push(...best.nodes);
        radii.push(best.p);
        offs.push(best.off);
        start = best.p + M.r + 14;
      }
    }
    // Let the rings breathe toward a comfortable size, then put Check and Summary in the opening.
    const outer = radii.length ? radii[radii.length - 1] : 0;
    let grow = [1];
    if (outer) {
      const capV = ah / 2 - (M.r + M.gap + M.lh + HALO);
      const capH = (aw / 2 - (M.r + M.gap + M.lw + HALO)) / a;
      const cap = Math.min(capV, capH);
      const want = Math.min(outer + 0.6 * Math.max(0, cap - outer), outer * (n <= 3 ? 2.1 : 1.6));
      const fmax = Math.max(1, want / outer);
      grow = [];
      for (let i = 0; i <= 6; i++) grow.push(fmax - ((fmax - 1) * i) / 6);
    }
    for (const f of grow) {
      const all = [lead];
      groups.forEach((ids, j) => all.push(...ringNodes(ids, j, radii[j] * f, a, offs[j], M, j === groups.length - 1)));
      if (f !== 1 && clash(all.slice(1), [lead], M.comfort)) continue;
      const ends = placeEnds(g, M, all, outer * f * a, aw, force);
      if (!ends) continue;
      all.push(...ends);
      const e = extent(all);
      if (!force && (e.w > aw || e.h > ah)) continue;
      // Centre the whole picture in the area.
      const dx = MARGIN + (aw - e.w) / 2 - e.x0;
      const dy = MARGIN + (ah - e.h) / 2 - e.y0;
      for (const nd of all) {
        nd.x += dx; nd.y += dy;
        nd.box = { x0: nd.box.x0 + dx, y0: nd.box.y0 + dy, x1: nd.box.x1 + dx, y1: nd.box.y1 + dy };
      }
      const orbits = radii.map((p, j) => ({ cx: lead.x, cy: lead.y, rx: a * p * f, ry: p * f, ring: j, gap: GAP_ANGLE }));
      if (!n) {
        const p = Math.min(ah * 0.3, 150);
        orbits.push({ cx: lead.x, cy: lead.y, rx: p * clampNum(aw / ah, 1, 1.5), ry: p, ring: 0, gap: 0, ghost: true });
      }
      return { nodes: all, orbits, mode: key, rings: groups.length, fits: e.w <= aw && e.h <= ah };
    }
    return null;
  }

  /** The structure the layout needs: ids, roles and dependencies only (status never moves a node). */
  function graphOf(snapshot) {
    const n = snapshot && snapshot.all && snapshot.byId ? snapshot : swarmOf(snapshot);
    return { lead: n.lead, workers: n.workers, check: n.check, summary: n.summary };
  }

  /**
   * Where every node goes in a width x height area: the lead in the middle, workers on one or more C-shaped rings
   * around it, Check and Summary further out in the ring's opening on the right. Each node carries its label box
   * (`label`, relative to the node) and the box it occupies with its label (`box`); no two boxes overlap and all stay
   * inside the area whenever `fits` is true. Pure and deterministic.
   */
  function layout(snapshot, width, height) {
    const g = graphOf(snapshot);
    const W = Number.isFinite(width) && width > 40 ? width : 960;
    const H = Number.isFinite(height) && height > 40 ? height : 640;
    let res = null;
    for (const { R, key, stretch, fuller } of ATTEMPTS) {
      if (R > 1 && g.workers.length < 3 * R) continue;
      if (!g.workers.length && (R > 1 || stretch !== 1)) continue;
      res = tryLayout(g, W, H, R, key, false, stretch, fuller);
      if (res) break;
    }
    // Nothing fits (a tiny area or a very large swarm): the most compact one, and the view zooms out to show it.
    if (!res) res = tryLayout(g, W, H, Math.min(4, Math.max(1, Math.ceil(g.workers.length / 8))), 'tiny', true);
    const edges = planEdges(g, new Set(res.nodes.map((nd) => nd.id)));
    const round = (v) => Math.round(v * 100) / 100;
    return {
      width: W,
      height: H,
      mode: res.mode,
      rings: res.rings,
      fits: res.fits,
      nodes: res.nodes.map((nd) => ({
        id: nd.id, role: nd.role, x: round(nd.x), y: round(nd.y), r: nd.r, side: nd.side, ring: nd.ring,
        angle: round(nd.angle), label: { x: round(nd.label.x), y: round(nd.label.y), w: nd.label.w, h: nd.label.h },
        box: { x0: round(nd.box.x0), y0: round(nd.box.y0), x1: round(nd.box.x1), y1: round(nd.box.y1) },
      })),
      edges,
      orbits: res.orbits.map((o) => Object.assign({}, o, { cx: round(o.cx), cy: round(o.cy), rx: round(o.rx), ry: round(o.ry) })),
    };
  }

  /**
   * The plan as edges: the lead feeds the parts that start first, each part feeds the ones waiting for it, the last
   * parts feed Check, Check feeds Summary. A part no edge reaches (only in a cycle) gets its own spoke from the lead.
   * Kinds: spoke, dep, flow. Only between ids in `ids`.
   */
  function planEdges(g, ids) {
    const edges = [];
    const seen = new Set();
    const add = (from, to, kind) => {
      const k = `${from}>${to}`;
      if (from === to || seen.has(k) || !ids.has(from) || !ids.has(to)) return;
      seen.add(k);
      edges.push({ from, to, kind });
    };
    const workerIds = new Set(g.workers.map((w) => w.id));
    const parents = new Map(g.workers.map((w) => [w.id, w.deps.filter((d) => workerIds.has(d) && d !== w.id)]));
    const kids = new Map(g.workers.map((w) => [w.id, []]));
    for (const w of g.workers) for (const d of parents.get(w.id)) kids.get(d).push(w.id);
    const reached = new Set();
    const reach = (id) => {
      const todo = [id];
      while (todo.length) {
        const x = todo.pop();
        if (reached.has(x)) continue;
        reached.add(x);
        todo.push(...kids.get(x));
      }
    };
    for (const w of g.workers) {
      if (parents.get(w.id).length) continue;
      add(g.lead.id, w.id, 'spoke');
      reach(w.id);
    }
    for (const w of g.workers) {
      if (reached.has(w.id)) continue;
      add(g.lead.id, w.id, 'spoke');
      reach(w.id);
    }
    for (const w of g.workers) for (const d of parents.get(w.id)) add(d, w.id, 'dep');
    const into = g.check || g.summary;
    const last = g.workers.filter((w) => !kids.get(w.id).length);
    if (into) {
      if (last.length) for (const w of last) add(w.id, into.id, 'flow');
      else add(g.lead.id, into.id, 'flow');
    }
    if (g.check && g.summary) add(g.check.id, g.summary.id, 'flow');
    return edges;
  }

  /**
   * The plan's layers: parts that wait for nothing first, then the parts that wait only for those, and so on
   * (a part in a cycle counts as waiting for nothing). Pure.
   */
  function planLayers(workers) {
    const byId = new Map(workers.map((w) => [w.id, w]));
    const depth = new Map();
    const deep = (w, path) => {
      if (depth.has(w.id)) return depth.get(w.id);
      if (path.has(w.id)) return 0;
      path.add(w.id);
      let d = 0;
      for (const x of w.deps) {
        const p = byId.get(x);
        if (p && p !== w) d = Math.max(d, deep(p, path) + 1);
      }
      path.delete(w.id);
      depth.set(w.id, d);
      return d;
    };
    const layers = [];
    for (const w of workers) {
      const d = deep(w, new Set());
      while (layers.length <= d) layers.push([]);
      layers[d].push(w);
    }
    return layers.filter((l) => l.length);
  }

  const pure = { layout, normalize: swarmOf, fmtTokens, fmtDur };

  if (typeof window === 'undefined' || typeof document === 'undefined' || !document.createElement) {
    if (typeof module === 'object' && module && module.exports) module.exports = pure;
    return;
  }

  // ================================================================== DOM helpers

  const SVG = 'http://www.w3.org/2000/svg';
  function h(tag, cls, attrs, kids) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (attrs) for (const k of Object.keys(attrs)) if (attrs[k] != null) el.setAttribute(k, String(attrs[k]));
    if (kids) for (const k of [].concat(kids)) if (k != null) el.append(k);
    return el;
  }
  function sv(tag, attrs, kids) {
    const el = document.createElementNS(SVG, tag);
    if (attrs) for (const k of Object.keys(attrs)) if (attrs[k] != null) el.setAttribute(k, String(attrs[k]));
    if (kids) for (const k of [].concat(kids)) if (k != null) el.append(k);
    return el;
  }
  function setText(el, v) {
    const t = v == null ? '' : String(v);
    if (el.textContent !== t) el.textContent = t;
  }
  function setAttr(el, k, v) {
    const t = String(v);
    if (el.getAttribute(k) !== t) el.setAttribute(k, t);
  }
  function setData(el, k, v) {
    const t = String(v);
    if (el.dataset[k] !== t) el.dataset[k] = t;
  }
  const show = (el, on) => {
    if (el.hidden === !!on) el.hidden = !on;
  };

  // Icons as plain paths (24 x 24), so the viewer needs nothing from the page's sprite but the logo.
  const ICONS = {
    swarm: ['M12 9.4a2.6 2.6 0 1 0 0 5.2 2.6 2.6 0 0 0 0-5.2Z', 'M5 3.6a1.9 1.9 0 1 0 0 3.8 1.9 1.9 0 0 0 0-3.8Z',
      'M19 3.6a1.9 1.9 0 1 0 0 3.8 1.9 1.9 0 0 0 0-3.8Z', 'M5 16.6a1.9 1.9 0 1 0 0 3.8 1.9 1.9 0 0 0 0-3.8Z',
      'M19 16.6a1.9 1.9 0 1 0 0 3.8 1.9 1.9 0 0 0 0-3.8Z', 'M6.5 6.8l3.6 3.4M17.5 6.8l-3.6 3.4M6.5 17.2l3.6-3.4M17.5 17.2l-3.6-3.4'],
    check: ['m5 12 4 4L19 6'],
    close: ['M6 6l12 12M6 18 18 6'],
    stop: ['M8 6.5h8A1.5 1.5 0 0 1 17.5 8v8a1.5 1.5 0 0 1-1.5 1.5H8A1.5 1.5 0 0 1 6.5 16V8A1.5 1.5 0 0 1 8 6.5Z'],
    alert: ['M12 6.5v7', 'M12 17.5h.01'],
    edit: ['m4 16 13-13a2.8 2.8 0 0 1 4 4L8 20l-6 2ZM14 6l4 4'],
    file: ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8ZM14 2v6h6M8 13h8m-8 4h5'],
    search: ['M10.5 3.5a7 7 0 1 0 0 14 7 7 0 0 0 0-14ZM16 16l5 5'],
    terminal: ['m4 6 6 6-6 6m9 0h7'],
    globe: ['M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19ZM2.5 12h19M12 2.5q-8 9.5 0 19 8-9.5 0-19Z'],
    think: ['M9 17c0-4-4-4-4-9a7 7 0 0 1 14 0c0 5-4 5-4 9Zm1 4h4'],
    clock: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z', 'M12 7.5V12l3 2'],
    stack: ['m2 7 10-5 10 5-10 5ZM2 12l10 5 10-5M2 17l10 5 10-5'],
    shield: ['m12 2 8 4v5c0 5-3 8-8 11-5-3-8-6-8-11V6Z', 'm9 12 2 2 4-4'],
    plus: ['M12 5v14M5 12h14'],
    minus: ['M5 12h14'],
    fit: ['M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5H15M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15'],
    play: ['M8 5.5v13l10.5-6.5Z'],
    verify: ['M10.5 3.5a7 7 0 1 0 0 14 7 7 0 0 0 0-14ZM16 16l5 5', 'm7.6 10.6 2 2 3.6-3.8'],
    doc: ['M7 3h7l5 5v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z', 'M14 3v5h5M8.5 13h7M8.5 17h5'],
    board: ['M4.5 4h6v7h-6ZM13.5 4h6v4h-6ZM13.5 11h6v9h-6ZM4.5 14h6v6h-6Z'],
    time: ['M4 6h9M8 12h11M6 18h7'],
    send: ['M12 19V5M6 11l6-6 6 6'],
    chevron: ['m6 9 6 6 6-6'],
    list: ['M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01'],
  };
  const LOGO = 'M0 0H28L46 29 63 0H89L105 28 119 0H146L117 51V100H92V51L76 22 60 48 87 100H59L44 71 27 100H0L30 49Z';
  function icon(name, cls) {
    const el = sv('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', class: cls || null });
    for (const d of ICONS[name] || []) el.append(sv('path', { d }));
    return el;
  }
  /** The app's logo: the page's sprite symbol when it has one, else the same shape inline. */
  function logo(w, hgt) {
    if (document.getElementById('i-exyle')) {
      return sv('use', { href: '#i-exyle', x: -w / 2, y: -hgt / 2, width: w, height: hgt, class: 'sw-logo' });
    }
    const s = w / 146;
    return sv('path', { d: LOGO, class: 'sw-logo', transform: `translate(${-w / 2} ${-(100 * s) / 2}) scale(${s})` });
  }

  const motionQuery = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  /** Reduced motion: the redesign's setting (html.still) or the system's. */
  const stillNow = () => document.documentElement.classList.contains('still') || !!(motionQuery && motionQuery.matches);
  const ease = (p) => 1 - (1 - p) ** 3;
  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const hashOf = (s) => {
    let x = 2166136261;
    for (let i = 0; i < s.length; i++) x = Math.imul(x ^ s.charCodeAt(i), 16777619);
    return (x >>> 0) / 4294967295;
  };
  const noise = (n) => {
    const v = Math.sin(n * 12.9898 + 78.233) * 43758.5453;
    return v - Math.floor(v);
  };
  const r1 = (v) => Math.round(v * 10) / 10;

  // ================================================================== state

  const S = {
    host: null,
    handlers: {},
    snaps: new Map(), // swarm id -> raw snapshot
    norm: new Map(), // swarm id -> normalized snapshot
    acts: new Map(), // swarm id -> Map(agent id -> rows)
    actSeq: 0,
    cards: new Map(), // swarm id -> the newest card element
    buttons: new Set(), // title buttons
    openId: '',
    selected: '',
    hover: '',
    peekId: '',
    peekTimer: 0,
    leaveTimer: 0,
    still: false,
    E: null, // the viewer's elements
    nodes: new Map(), // node id -> view
    edges: [], // edge views
    lay: null,
    layKey: '',
    size: { w: 0, h: 0 },
    cam: { k: 1, x: 0, y: 0 },
    camAnim: null,
    userCam: false,
    autoPan: false,
    raf: 0,
    renderQueued: false,
    clock: 0,
    rain: null,
    rainAt: 0,
    lastFrame: 0,
    flash: [], // one-off pulses: a worker hands its result back to the lead
    prevStatus: new Map(),
    fitTitles: new Set(),
    lastPhase: '',
    armTimer: 0,
    busyUntil: new Map(),
    view: 'board', // 'board' | 'time' | 'graph'
    more: new Map(), // rows the person opened: "<swarm>|<agent>|<row key>" -> { state, detail, error }
  };

  /** Runs a handler; resolves true when it worked. The IPC calls return promises: a refusal is logged, never unhandled. */
  function call(name, ...args) {
    const f = S.handlers && S.handlers[name];
    if (typeof f !== 'function') return Promise.resolve(false);
    const failed = (e) => {
      console.error(`swarm viewer: ${name} failed`, e);
      notice(str(e && e.message, 400).replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, '') || 'That did not work.');
      return false;
    };
    try {
      return Promise.resolve(f(...args)).then(() => true, failed);
    } catch (e) {
      return Promise.resolve(failed(e));
    }
  }
  /** A line above the message box for a few seconds: why something was refused. */
  function notice(text) {
    if (!S.E) return;
    clearTimeout(S.noticeTimer);
    setText(S.E.notice, text);
    show(S.E.notice, !!text);
    if (text) show(S.E.dock, true);
    if (text) S.noticeTimer = setTimeout(() => notice(''), 8000);
  }
  /** After a failed call: the buttons that were turned off for it work again. */
  const giveBack = (...btns) => (ok) => {
    if (ok) return;
    for (const b of btns) {
      if (!b) continue;
      S.busyUntil.delete(b);
      b.disabled = false;
    }
  };

  // ================================================================== activity rows

  function actOf(item, fallbackKey) {
    if (!item || typeof item !== 'object') return null;
    if (typeof item.text === 'string' && !item.tool && !item.type) return lineOf(item, fallbackKey);
    const state = item.state && typeof item.state === 'object' ? item.state : {};
    const input = (item.input && typeof item.input === 'object' && item.input) || (state.input && typeof state.input === 'object' && state.input) || {};
    const tool = str(item.tool || item.name || (item.type === 'reasoning' ? 'reasoning' : ''), 80);
    const st = str(item.status || state.status, 20);
    const t0 = when(item.start || item.startedAt || (item.time && item.time.start) || (state.time && state.time.start));
    const t1 = when(item.end || item.endedAt || (item.time && item.time.end) || (state.time && state.time.end));
    const status = st === 'completed' || st === 'done' ? 'done' : st === 'error' || st === 'failed' ? 'failed'
      : st === 'pending' || st === 'waiting' ? 'waiting' : st === 'declined' ? 'declined' : st === 'running' ? 'running'
        : t1 ? 'done' : 'running';
    return {
      key: str(item.id || item.callID || item.callId || item.key, 300) || fallbackKey,
      tool,
      label: str(item.label || item.title, 140),
      target: str(item.target || item.what || input.filePath || input.path || input.command || input.pattern || input.url || input.description, 800),
      status,
      t0,
      t1,
    };
  }

  function rowsFor(n, a) {
    if (a.activity) {
      const seen = new Map();
      return a.activity.map((it, i) => {
        const base = it && typeof it === 'object' && typeof it.text === 'string' ? `${str(it.text, 400)}` : `s${i}`;
        const k = seen.get(base) || 0;
        seen.set(base, k + 1);
        return actOf(it, k ? `${base}#${k}` : base);
      }).filter(Boolean);
    }
    const m = S.acts.get(n.id);
    return (m && m.get(a.id)) || [];
  }

  function activity(swarmId, agentId, item) {
    const sid = str(swarmId, 300);
    const aid = str(agentId, 300);
    if (!sid || !aid) return;
    const row = actOf(item, `a${++S.actSeq}`);
    if (!row) return;
    if (!S.acts.has(sid)) S.acts.set(sid, new Map());
    const m = S.acts.get(sid);
    const rows = m.get(aid) || [];
    const at = rows.findIndex((r) => r.key === row.key);
    if (at >= 0) rows[at] = Object.assign({}, rows[at], row, { t0: row.t0 || rows[at].t0 });
    else rows.push(row);
    if (rows.length > 300) rows.splice(0, rows.length - 300);
    m.set(aid, rows);
    if (S.openId === sid && S.selected === aid) schedule();
  }

  // ================================================================== the viewer

  function build() {
    const E = {};
    E.live = h('div', 'sw-sr', { 'aria-live': 'polite', role: 'status' });

    // Header: the task, Stop all and close; then the phase stepper, time, tokens and counts.
    E.mark = h('span', 'sw-mark', { 'aria-hidden': 'true' }, icon('swarm'));
    E.task = h('h2', 'sw-task', { id: 'sw-task' });
    E.phase = h('span', 'sw-phase');
    E.cancel = h('button', 'btn ghost sw-cancel', { type: 'button' }, 'Cancel');
    E.start = h('button', 'btn primary sw-start', { type: 'button' }, [icon('play'), h('span', null, null, 'Start swarm')]);
    // A quiet red, like the composer's stop; it fills in red once armed ("Confirm stop").
    E.stopAll = h('button', 'btn sw-stop sw-stopall', { type: 'button', title: 'Stop every agent in this swarm' },
      [icon('stop', 'sw-fill'), h('span', null, null, 'Stop all')]);
    E.resume = h('button', 'btn primary sw-resume', { type: 'button', title: 'Go on where this swarm stopped: finished agents keep their work' },
      [icon('play'), h('span', null, null, 'Continue')]);
    E.close = h('button', 'icon-btn sw-close', { type: 'button', 'aria-label': 'Close the swarm viewer', title: 'Close (Esc)' }, icon('close'));
    const tab = (id, word, ic, tip) => h('button', 'sw-tab', { type: 'button', role: 'radio', 'data-view': id, 'aria-checked': 'false', title: tip }, [icon(ic), h('span', null, null, word)]);
    E.tabs = h('div', 'sw-tabs', { role: 'radiogroup', 'aria-label': 'Show as' }, [
      tab('board', 'Board', 'board', 'Every agent and what it is doing'), tab('time', 'Timeline', 'time', 'Who worked when, and on what'),
      tab('graph', 'Graph', 'swarm', 'What waits for what')]);
    const row1 = h('div', 'sw-head-row', null, [E.mark, h('div', 'sw-titles', null, [E.task, E.phase]),
      E.tabs, h('div', 'sw-actions', null, [E.cancel, E.start, E.resume, E.stopAll, E.close])]);

    E.steps = ['Plan', 'Agents', 'Check', 'Summary'].map((word, i) => h('li', 'sw-step', { 'data-state': 'todo' }, [
      h('span', 'sw-step-dot', { 'aria-hidden': 'true' }, [icon('check', 'sw-i-done'), h('i', 'sw-i-now'),
        icon('stop', 'sw-i-stop sw-fill'), icon('alert', 'sw-i-fail')]),
      h('span', 'sw-step-word', null, word),
      // The step's state for screen readers (the dot shows it to the eye).
      h('span', 'sw-sr sw-step-state'),
    ].concat(i < 3 ? [h('span', 'sw-step-line', { 'aria-hidden': 'true' })] : [])));
    E.stepper = h('ol', 'sw-steps', { 'aria-label': 'Phase' }, E.steps);
    E.elapsedText = h('span', 'sw-num');
    E.elapsed = h('span', 'sw-meta-item sw-elapsed', { title: 'Time since the swarm started' }, [icon('clock'), E.elapsedText]);
    E.tokText = h('span', 'sw-num');
    E.meterFill = h('i');
    E.meter = h('span', 'sw-meter', { 'aria-hidden': 'true' }, E.meterFill);
    E.tokens = h('span', 'sw-meta-item sw-tokens', null, [icon('stack'), E.tokText, E.meter]);
    // Each count is a button: it shows the next agent in that state (keyboard too). The word hides in narrow columns,
    // so the title and the accessible name keep it.
    const count = (status, word, tip) => {
      const b = h('b', 'sw-num', null, '0');
      const el = h('button', 'sw-count', { type: 'button', 'data-status': status, title: tip }, [
        h('i', 'sw-ic', { 'data-status': status, 'aria-hidden': 'true' }), b, h('span', 'sw-count-word', null, word)]);
      el.num = b;
      el.word = word;
      return el;
    };
    E.counts = {
      running: count('running', 'running', 'Show a running agent'),
      waiting: count('waiting', 'need you', 'Show an agent that needs you'),
      queued: count('queued', 'queued', 'Show a queued agent'),
      done: count('done', 'done', 'Show a finished agent'),
      failed: count('failed', 'failed', 'Show a failed agent'),
    };
    E.countBox = h('span', 'sw-counts', null, Object.values(E.counts));
    E.note = h('span', 'sw-note');
    E.sepCounts = h('span', 'sw-sep sw-sep-counts');
    const row2 = h('div', 'sw-meta', null, [E.stepper, h('span', 'sw-sep'), E.elapsed, h('span', 'sw-sep'), E.tokens,
      E.sepCounts, E.countBox, E.note]);
    E.head = h('header', 'sw-head', null, [row1, row2]);
    E.banner = h('div', 'sw-banner', { hidden: '' });

    // The stage: a quiet code rain, a dot grid that follows the camera, and the SVG graph.
    E.rain = h('canvas', 'sw-rain', { 'aria-hidden': 'true' });
    E.svg = sv('svg', { class: 'sw-graph', role: 'group', 'aria-label': 'Agents' });
    const defs = sv('defs');
    const grad = (id, cls) => sv('radialGradient', { id }, [
      sv('stop', { offset: '0', class: `${cls} a` }), sv('stop', { offset: '.5', class: `${cls} b` }), sv('stop', { offset: '1', class: `${cls} c` })]);
    defs.append(grad('sw-g-glow', 'sw-gs-glow'), grad('sw-g-warn', 'sw-gs-warn'), grad('sw-g-lead', 'sw-gs-lead'),
      grad('sw-g-pulse', 'sw-gs-pulse'), grad('sw-g-bad', 'sw-gs-bad'));
    const marker = (id, cls) => sv('marker', { id, viewBox: '0 0 10 10', refX: '7.5', refY: '5', markerWidth: '7', markerHeight: '7', orient: 'auto-start-reverse', markerUnits: 'userSpaceOnUse' },
      sv('path', { d: 'M1.5 1.8 7.8 5 1.5 8.2', class: cls }));
    defs.append(marker('sw-m-dep', 'sw-mk'), marker('sw-m-dep-on', 'sw-mk on'), marker('sw-m-dep-hl', 'sw-mk hl'));
    E.svg.append(defs);
    E.cam = sv('g', { class: 'sw-cam' });
    E.leadGlow = sv('circle', { class: 'sw-lead-glow', r: '240', fill: 'url(#sw-g-lead)' });
    E.orbits = sv('g', { class: 'sw-orbits' });
    E.edgesG = sv('g', { class: 'sw-edges' });
    E.pulsesG = sv('g', { class: 'sw-pulses' });
    E.nodesG = sv('g', { class: 'sw-nodes' });
    E.cam.append(E.leadGlow, E.orbits, E.edgesG, E.pulsesG, E.nodesG);
    E.svg.append(E.cam);

    E.zoomIn = h('button', 'icon-btn', { type: 'button', 'aria-label': 'Zoom in', title: 'Zoom in (+)' }, icon('plus'));
    E.zoomOut = h('button', 'icon-btn', { type: 'button', 'aria-label': 'Zoom out', title: 'Zoom out (-)' }, icon('minus'));
    E.zoomFit = h('button', 'icon-btn', { type: 'button', 'aria-label': 'Fit to view', title: 'Fit (0 or double-click)' }, icon('fit'));
    E.zoom = h('div', 'sw-zoom', null, [E.zoomIn, E.zoomOut, E.zoomFit]);
    E.hint = h('span', 'sw-hint', null, 'Scroll to zoom, drag to move, double-click to fit');
    E.drawer = buildDrawer(E);
    E.peek = h('div', 'sw-peek', { hidden: '', 'aria-hidden': 'true' }, [h('div', 'sw-peek-t'), h('div', 'sw-peek-a'), h('div', 'sw-peek-k')]);
    const made = window.exyleSwarmBoard({
      h, icon, setText, setAttr, setData, show, fmtTokens, fmtFull, fmtDur, fmtWhen, shortPath, baseName, firstLine, liveOf, actionOf, permCard,
      plannedOf, canRetry, STATUS_WORD, LEAD_WORD, ENDED, logoSvg: () => sv('svg', { viewBox: '-73 -50 146 100', 'aria-hidden': 'true' }, sv('path', { d: LOGO, class: 'sw-logo', transform: 'translate(-73 -50)' })),
      select: (id) => select(id === '@lead' ? (current() && S.selected !== current().lead.id ? current().lead.id : '') : id),
    });
    E.views = { board: made.board, time: made.timeline };
    E.filesOf = made.filesOf;
    E.stage = h('div', 'sw-stage', { tabindex: '-1' }, [E.rain, E.svg, h('div', 'sw-tools', null, [E.zoom, E.hint]), E.peek, made.board.el, made.timeline.el, E.drawer]);

    // One line to every agent (or, while a plan waits, to the lead: what to change in it).
    E.notice = h('p', 'sw-notice', { hidden: '', role: 'alert' });
    E.tell = tellForm('sw-tell-all');
    E.dock = h('div', 'sw-dock', { hidden: '' }, [E.notice, E.tell]);

    E.root = h('section', 'sw-viewer', { hidden: '', role: 'dialog', 'aria-labelledby': 'sw-task' }, [E.head, E.banner, E.stage, E.dock, E.live]);
    return E;
  }

  /** A one-line message box: Enter or the button sends. */
  function tellForm(cls) {
    const input = h('input', 'sw-tell-in', { type: 'text', maxlength: '4000', autocomplete: 'off', spellcheck: 'true' });
    const btn = h('button', 'btn sw-tell-go', { type: 'submit', title: 'Send (Enter)', 'aria-label': 'Send' }, icon('send'));
    const form = h('form', `sw-tell ${cls}`, null, [input, btn]);
    form.input = input;
    form.btn = btn;
    btn.disabled = true;
    input.addEventListener('input', () => { btn.disabled = !input.value.trim() || !!form.sending; });
    // The app's own keys (Escape first) belong to the text being written.
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      if (input.value) {
        input.value = '';
        btn.disabled = true;
      } else S.E.stage.focus({ preventScroll: true });
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = input.value.trim();
      const n = current();
      if (!text || form.sending || !n) return;
      const to = form.agent ? form.agent() : '';
      const a = to ? n.byId.get(to) : null;
      form.sending = true;
      btn.disabled = true;
      call('onTell', S.openId, to, text).then((ok) => {
        form.sending = false;
        if (ok) {
          if (input.value.trim() === text) input.value = '';
          notice('');
          setText(S.E.live, a ? `Sent to ${a.title}` : n.phase === 'review' ? 'The lead changes the plan' : 'Sent to every agent');
        }
        btn.disabled = !input.value.trim();
      });
    });
    return form;
  }

  function buildDrawer(E) {
    const d = {};
    d.ring = h('span', 'sw-dr-ring', { 'aria-hidden': 'true' });
    d.title = h('h3', 'sw-dr-title', { id: 'sw-dr-title' });
    d.pill = h('span', 'sw-pill');
    d.who = h('span', 'sw-dr-who');
    d.close = h('button', 'icon-btn sw-dr-close', { type: 'button', 'aria-label': 'Close details', title: 'Close (Esc)' }, icon('close'));
    d.head = h('div', 'sw-dr-head', null, [d.ring, h('div', 'sw-dr-titles', null, [d.title, h('div', 'sw-dr-sub', null, [d.pill, d.who])]), d.close]);
    d.now = h('div', 'sw-dr-now');
    d.say = h('p', 'sw-dr-say', { hidden: '' });
    d.health = h('p', 'sw-health', { hidden: '', role: 'status' });
    d.perms = h('div', 'sw-dr-perms');
    d.kv = h('dl', 'sw-kv');
    const sec = (title, body, extra) => {
      const hd = h('h4', null, null, [h('span', null, null, title)].concat(extra || []));
      const el = h('section', 'sw-sec', { hidden: '' }, [hd, body]);
      el.body = body;
      return el;
    };
    d.chips = h('div', 'sw-chips');
    d.scopeNote = h('p', 'sw-scope-note', { hidden: '' });
    d.scope = sec('Scope', h('div', null, null, [d.chips, d.scopeNote]));
    d.files = sec('Changed', h('ul', 'sw-dr-files'));
    d.todoCount = h('span', 'sw-sec-count');
    d.todo = sec('To do', h('ol', 'sw-dr-todo'), [d.todoCount]);
    d.told = sec('You said', h('ul', 'sw-dr-told'));
    d.brief = sec('Task', h('p', 'sw-brief'));
    d.actCount = h('span', 'sw-sec-count');
    d.acts = sec('Activity', h('div', 'sw-acts'), [d.actCount]);
    d.report = sec('Report', h('div', 'sw-report md'));
    d.err = h('p', 'sw-err', { hidden: '' });
    // What happened first (now, approvals, facts, the report, what changed, its steps), then what it was given.
    d.body = h('div', 'sw-dr-body', null, [d.now, d.say, d.health, d.perms, d.kv, d.err, d.report, d.todo, d.files, d.told, d.acts, d.scope, d.brief]);
    d.stop = h('button', 'btn sw-stop sw-stop-agent', { type: 'button' }, [icon('stop', 'sw-fill'), h('span', null, null, 'Stop agent')]);
    d.again = h('button', 'btn', { type: 'button', 'data-sw': 'retry', title: 'It goes on where it was, and so do the parts that waited for it' }, 'Try again');
    d.tell = tellForm('sw-tell-one');
    d.tell.agent = () => S.selected;
    d.foot = h('div', 'sw-dr-foot', { hidden: '' }, [d.tell, h('div', 'sw-dr-btns', null, [d.again, d.stop])]);
    E.dr = d;
    return h('aside', 'sw-drawer', { hidden: '', 'aria-labelledby': 'sw-dr-title' }, [d.head, d.body, d.foot]);
  }

  function mount(rootEl, handlers) {
    if (!rootEl || !rootEl.appendChild) throw new Error('exyleSwarmView.mount needs an element');
    S.handlers = handlers && typeof handlers === 'object' ? handlers : {};
    if (S.E) {
      if (S.E.root.parentNode !== rootEl) rootEl.append(S.E.root);
      return api;
    }
    S.host = rootEl;
    S.E = build();
    rootEl.append(S.E.root);
    wire();
    // Titles are cut to fit their lines: measure again once the app's font has loaded.
    if (document.fonts && typeof document.fonts.addEventListener === 'function') {
      const again = () => {
        for (const v of S.nodes.values()) v.tKey = '';
        schedule();
      };
      document.fonts.addEventListener('loadingdone', again);
      if (document.fonts.ready) document.fonts.ready.then(again, () => {});
    }
    S.still = stillNow();
    S.E.root.classList.toggle('sw-still', S.still);
    let kept = '';
    try {
      kept = localStorage.getItem(VIEW_KEY) || '';
    } catch {}
    setView(VIEWS.includes(kept) ? kept : 'board', false);
    return api;
  }

  const VIEWS = ['board', 'time', 'graph'];
  const VIEW_KEY = 'exyle.swarm.view';
  /** The board, the timeline or the graph. The choice is kept for the next swarm. */
  function setView(view, keep = true) {
    if (!S.E || !VIEWS.includes(view)) return;
    const E = S.E;
    S.view = view;
    setData(E.root, 'view', view);
    for (const b of E.tabs.children) {
      const on = b.dataset.view === view;
      setAttr(b, 'aria-checked', String(on));
      setAttr(b, 'tabindex', on ? '0' : '-1');
    }
    for (const v of Object.keys(E.views)) show(E.views[v].el, v === view);
    hidePeek();
    if (keep) {
      try {
        localStorage.setItem(VIEW_KEY, view);
      } catch {}
    }
    if (!isOpen()) return;
    if (view === 'graph') {
      S.userCam = false;
      resized(true);
    }
    render();
    if (S.selected) select(S.selected);
  }
  /** Keyboard focus on an agent, in whichever view shows. */
  function focusAgent(id) {
    if (S.view !== 'graph') return S.E.views[S.view].focus(id);
    const v = S.nodes.get(id);
    return v ? v.g.focus({ preventScroll: true }) : S.E.stage.focus({ preventScroll: true });
  }

  // ------------------------------------------------------------------ events

  function wire() {
    const E = S.E;
    E.tabs.addEventListener('click', (e) => {
      const b = e.target.closest('.sw-tab');
      if (b) setView(b.dataset.view);
    });
    E.tabs.addEventListener('keydown', (e) => {
      const by = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      if (!by) return;
      e.preventDefault();
      e.stopPropagation();
      setView(VIEWS[(VIEWS.indexOf(S.view) + by + VIEWS.length) % VIEWS.length]);
      E.tabs.children[VIEWS.indexOf(S.view)].focus();
    });
    // Try again, and approvals answered on a card (the details panel has its own, below).
    E.stage.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-sw]');
      if (!b) return;
      if (b.dataset.sw === 'retry') {
        const id = b.dataset.agent || S.selected;
        b.disabled = true;
        call('onRetry', S.openId, id).then(() => { b.disabled = false; });
      } else if (b.dataset.sw === 'answer' && b.closest('.sw-board')) {
        const row = [...b.parentNode.querySelectorAll('button')];
        row.forEach((x) => { x.disabled = true; });
        call('onAnswer', S.openId, b.dataset.agent, b.dataset.perm, b.dataset.answer === 'once' ? 'once' : 'reject').then(giveBack(...row));
      }
    });
    E.close.addEventListener('click', () => close());
    E.dr.close.addEventListener('click', (e) => {
      const id = S.selected;
      select('');
      // From the keyboard, focus goes back to the node it came from (as with Esc); a click leaves the graph undimmed.
      if (e.detail === 0) focusAgent(id);
      else E.stage.focus({ preventScroll: true });
    });
    E.cancel.addEventListener('click', () => {
      busy(E.cancel);
      call('onCancel', S.openId).then(giveBack(E.cancel));
    });
    E.start.addEventListener('click', () => {
      busy(E.start);
      call('onApprove', S.openId).then(giveBack(E.start));
    });
    E.resume.addEventListener('click', () => {
      busy(E.resume);
      call('onResume', S.openId).then(giveBack(E.resume));
    });
    E.stopAll.addEventListener('click', () => armOrRun(E.stopAll, 'Confirm stop', () => call('onStop', S.openId).then(giveBack(E.stopAll))));
    E.dr.stop.addEventListener('click', () => {
      const id = S.selected;
      armOrRun(E.dr.stop, 'Confirm stop', () => call('onStopAgent', S.openId, id).then(giveBack(E.dr.stop)));
    });
    E.zoomIn.addEventListener('click', () => zoomBy(1.25));
    E.zoomOut.addEventListener('click', () => zoomBy(0.8));
    E.zoomFit.addEventListener('click', () => fit(true));
    for (const name of Object.keys(E.counts)) {
      E.counts[name].addEventListener('click', () => {
        // Each press shows the next agent in that state.
        const n = current();
        const list = n ? n.parts.filter((w) => w.status === name) : [];
        if (!list.length) return;
        const at = list.findIndex((w) => w.id === S.selected);
        select(list[(at + 1) % list.length].id, true);
      });
    }

    // A row of the agent's list opens and closes. Text picked with the mouse inside it is not a click.
    E.dr.acts.body.addEventListener('click', (e) => {
      const row = e.target.closest('.sw-act[aria-expanded]');
      const sel = typeof getSelection === 'function' ? getSelection() : null;
      if (!row || (sel && !sel.isCollapsed && row.contains(sel.anchorNode))) return;
      toggleAct(row);
    });
    E.dr.acts.body.addEventListener('keydown', (e) => {
      if ((e.key !== 'Enter' && e.key !== ' ') || !e.target.matches || !e.target.matches('.sw-act[aria-expanded]')) return;
      e.preventDefault();
      toggleAct(e.target);
    });

    // Approvals, report copy buttons, and anything else inside the drawer.
    E.dr.body.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-sw]');
      if (!b) return;
      if (b.dataset.sw === 'answer') {
        const row = [...b.parentNode.querySelectorAll('button')];
        row.forEach((x) => { x.disabled = true; });
        call('onAnswer', S.openId, b.dataset.agent, b.dataset.perm, b.dataset.answer === 'once' ? 'once' : 'reject').then(giveBack(...row));
      } else if (b.dataset.sw === 'allow-commands') {
        b.disabled = true;
        call('onAllowCommands', S.openId).then(giveBack(b));
      }
    });
    E.dr.body.addEventListener('click', async (e) => {
      const copy = e.target.closest('button[data-copy-code]');
      // The app's own copy when it has one (its self-tests keep the text in memory), else the page's.
      const app = window.exyle && typeof window.exyle.copyText === 'function' ? window.exyle : null;
      const write = app ? (t) => app.copyText(t) : navigator.clipboard ? (t) => navigator.clipboard.writeText(t) : null;
      if (!copy || !write) return;
      const code = copy.closest('.codeblock');
      const text = code && code.querySelector('pre') ? code.querySelector('pre').textContent : '';
      try {
        await write(text);
        copy.textContent = 'Copied';
      } catch {
        copy.textContent = 'Copy failed';
      }
      setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
    });

    // Graph: click and keyboard select, hover lights a node's edges, wheel zooms, drag pans, double-click fits.
    const svg = E.svg;
    let drag = null;
    let moved = false;
    svg.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('.sw-node')) return;
      drag = { x: e.clientX, y: e.clientY, cx: S.cam.x, cy: S.cam.y, id: e.pointerId };
      moved = false;
      svg.setPointerCapture(e.pointerId);
    });
    svg.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!moved && Math.hypot(dx, dy) < 3) return;
      if (!moved) E.stage.classList.add('sw-grabbing');
      moved = true;
      S.camAnim = null;
      S.userCam = true;
      S.autoPan = false;
      S.cam.x = drag.cx + dx;
      S.cam.y = drag.cy + dy;
      applyCam();
      quietHint();
    });
    const endDrag = (e) => {
      if (!drag || (e && e.pointerId !== drag.id)) return;
      drag = null;
      E.stage.classList.remove('sw-grabbing');
    };
    svg.addEventListener('pointerup', endDrag);
    svg.addEventListener('pointercancel', endDrag);
    svg.addEventListener('wheel', (e) => {
      e.preventDefault();
      const rect = svg.getBoundingClientRect();
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomAt(Math.exp(-dy * 0.0016), e.clientX - rect.left, e.clientY - rect.top, false);
      quietHint();
    }, { passive: false });
    svg.addEventListener('dblclick', (e) => {
      if (e.target.closest('.sw-node')) return;
      fit(true);
    });
    svg.addEventListener('click', (e) => {
      if (moved) {
        moved = false;
        return;
      }
      const g = e.target.closest('.sw-node');
      if (g) select(g.dataset.id === S.selected ? '' : g.dataset.id);
    });
    svg.addEventListener('pointerover', (e) => {
      const g = e.target.closest('.sw-node');
      setHover(g ? g.dataset.id : '');
    });
    svg.addEventListener('pointerleave', () => setHover(''));
    svg.addEventListener('focusin', (e) => {
      const g = e.target.closest('.sw-node');
      if (g) setHover(g.dataset.id);
    });
    svg.addEventListener('focusout', () => setHover(''));
    svg.addEventListener('keydown', (e) => {
      const g = e.target.closest('.sw-node');
      if (!g) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        select(g.dataset.id);
      } else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
        e.preventDefault();
        const next = neighbour(g.dataset.id, e.key);
        if (next) next.g.focus();
      }
    });
    E.stage.addEventListener('keydown', (e) => {
      if (S.view !== 'graph' || e.target.closest('.sw-drawer') || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === '+' || e.key === '=') zoomBy(1.25);
      else if (e.key === '-' || e.key === '_') zoomBy(0.8);
      else if (e.key === '0') fit(true);
      else return;
      e.preventDefault();
    });

    // Esc closes the drawer, then the viewer. It runs before the app's own keys while the viewer is open, but never
    // takes Esc from what sits above it or beside it: a dialog, an open popover (the title bar's theme picker; a
    // cancelled Esc would keep it open), or a text field outside the main column (the sidebar's search clears itself).
    window.addEventListener('keydown', (e) => {
      if (!isOpen() || e.key !== 'Escape' || e.isComposing || e.defaultPrevented) return;
      if (document.querySelector('dialog[open]') || popoverOpen()) return;
      const t = e.target;
      if (t instanceof Element && t.closest('.sw-tell')) return; // its own Esc: clears it, then leaves it
      if (t instanceof Element && S.host && !S.host.contains(t) && (t.isContentEditable || t.closest('input, textarea, select'))) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (S.selected) {
        const id = S.selected;
        select('');
        focusAgent(id);
      } else close();
    }, true);

    // Reduced motion, theme and visibility: re-read, and pause everything while hidden.
    const onLook = () => {
      const still = stillNow();
      if (still !== S.still) {
        S.still = still;
        E.root.classList.toggle('sw-still', still);
        S.camAnim = null;
      }
      S.rain = null;
      kick();
    };
    new MutationObserver(onLook).observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme'] });
    if (motionQuery) {
      if (motionQuery.addEventListener) motionQuery.addEventListener('change', onLook);
      else if (motionQuery.addListener) motionQuery.addListener(onLook);
    }
    document.addEventListener('visibilitychange', () => kick());
    if (typeof ResizeObserver === 'function') new ResizeObserver(() => resized()).observe(E.stage);
    else window.addEventListener('resize', () => resized());
  }

  /** An open popover anywhere in the page (the selector throws in engines without popovers). */
  function popoverOpen() {
    try {
      return !!document.querySelector(':popover-open');
    } catch {
      return false;
    }
  }

  function busy(btn) {
    btn.disabled = true;
    S.busyUntil.set(btn, Date.now() + 8000);
    setTimeout(() => {
      if (S.busyUntil.get(btn) <= Date.now()) {
        btn.disabled = false;
        S.busyUntil.delete(btn);
      }
    }, 8100);
  }
  function unbusy() {
    for (const btn of S.busyUntil.keys()) btn.disabled = false;
    S.busyUntil.clear();
  }

  /** A destructive button asks once more: the first press arms it for three seconds. */
  function armOrRun(btn, armedWord, run) {
    const label = btn.querySelector('span');
    if (btn.classList.contains('sw-armed')) {
      clearTimeout(btn.swTimer);
      btn.classList.remove('sw-armed');
      if (label && btn.swWord) label.textContent = btn.swWord;
      busy(btn);
      run();
      return;
    }
    btn.swWord = label ? label.textContent : '';
    if (label) label.textContent = armedWord;
    btn.classList.add('sw-armed');
    btn.swTimer = setTimeout(() => disarm(btn), 3000);
  }
  /** Back to the first press: an armed button that no longer fits (another agent is shown, the agent ended). */
  function disarm(btn) {
    if (!btn.classList.contains('sw-armed')) return;
    clearTimeout(btn.swTimer);
    btn.classList.remove('sw-armed');
    const label = btn.querySelector('span');
    if (label && btn.swWord) label.textContent = btn.swWord;
  }

  function quietHint() {
    if (S.E) S.E.hint.classList.add('sw-hint-off');
  }

  // ------------------------------------------------------------------ open / close / update

  function isOpen() {
    return !!(S.E && !S.E.root.hidden && !S.E.root.classList.contains('sw-leaving'));
  }

  function open(swarmId, agentId) {
    if (!S.E) return;
    const id = str(swarmId, 300) || S.openId || [...S.snaps.keys()].pop() || '';
    const was = isOpen();
    if (id !== S.openId) {
      resetGraph();
      S.openId = id;
      S.selected = '';
      // A Stop armed for the last swarm must not stop this one.
      disarm(S.E.stopAll);
      disarm(S.E.dr.stop);
    }
    if (!was) {
      clearTimeout(S.leaveTimer);
      S.returnFocus = document.activeElement;
      S.E.root.hidden = false;
      S.E.root.classList.remove('sw-leaving');
      S.E.root.classList.add('sw-entering');
      setTimeout(() => S.E && S.E.root.classList.remove('sw-entering'), 400);
      S.E.hint.classList.remove('sw-hint-off');
      setTimeout(quietHint, 7000);
      S.clock = setInterval(tick, 1000);
      call('onOpen', id);
    }
    S.size = { w: 0, h: 0 };
    resized(true);
    render();
    if (agentId) select(str(agentId, 300), true);
    if (!was) S.E.stage.focus({ preventScroll: true });
    markButtons();
    kick();
    return api;
  }

  /** The title buttons say whether their swarm's viewer is open (a screen reader hears "expanded"). */
  function markButtons() {
    const on = isOpen();
    for (const b of S.buttons) setAttr(b, 'aria-expanded', String(on && b.dataset.swarm === S.openId));
  }

  function close() {
    if (!isOpen()) return;
    const E = S.E;
    clearInterval(S.clock);
    S.clock = 0;
    cancelAnimationFrame(S.raf);
    S.raf = 0;
    const done = () => {
      E.root.hidden = true;
      E.root.classList.remove('sw-leaving');
    };
    if (S.still) done();
    else {
      E.root.classList.add('sw-leaving');
      S.leaveTimer = setTimeout(done, 150);
    }
    setHover('');
    hidePeek();
    const back = S.returnFocus;
    S.returnFocus = null;
    if (back && back.isConnected && typeof back.focus === 'function') back.focus({ preventScroll: true });
    markButtons();
    call('onClose');
  }

  function update(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return;
    const n = swarmOf(snapshot);
    const id = n.id || '__swarm';
    if (!n.id) snapshot = Object.assign({}, snapshot, { id });
    n.id = id;
    S.snaps.set(id, snapshot);
    S.norm.set(id, n);
    if (S.snaps.size > 24) {
      const old = [...S.snaps.keys()].find((k) => k !== S.openId);
      S.snaps.delete(old);
      S.norm.delete(old);
      S.acts.delete(old);
      S.cards.delete(old);
    }
    // Cards and buttons get every update; one that was in the page and has left it is dropped,
    // one that is not placed yet still gets them.
    const c = S.cards.get(id);
    if (c && !c.isConnected && c.swSeen) S.cards.delete(id);
    else if (c) {
      if (c.isConnected) c.swSeen = true;
      updateCard(c, snapshot);
    }
    for (const b of S.buttons) {
      if (!b.isConnected && b.swSeen) S.buttons.delete(b);
      else {
        if (b.isConnected) b.swSeen = true;
        if (b.dataset.swarm === id) updateTitleButton(b, snapshot);
      }
    }
    if (S.openId === id && isOpen()) schedule();
  }

  function current() {
    return S.norm.get(S.openId) || null;
  }

  function schedule() {
    if (S.renderQueued) return;
    S.renderQueued = true;
    requestAnimationFrame(() => {
      S.renderQueued = false;
      if (isOpen()) render();
    });
  }

  function tick() {
    const n = current();
    if (!n || !isOpen()) return;
    renderClock(n);
    if (S.selected) renderDrawerTime(n);
    if (S.view !== 'graph') S.E.views[S.view].tick(n);
    renderLive(n);
  }

  /** Once a second: the live row's timer and the quiet warning in the drawer, and the line under each working node. */
  function renderLive(n) {
    const now = Date.now();
    if (n.phase !== 'review') {
      for (const a of n.all) {
        if (a.status !== 'running' || !a.live || a.role === 'lead') continue;
        const v = S.nodes.get(a.id);
        if (!v || !v.m1) continue;
        const warn = liveWarn(n, a, now);
        // Only its own doing: a line it did not put there (what the agent does) is left to the next full render.
        if (warn) {
          setText(v.m1, warn);
          v.m1.dataset.status = 'waiting';
          v.liveWarned = true;
        } else if (v.liveWarned) {
          v.liveWarned = false;
          setText(v.m1, a.role === 'worker' ? actionOf(a, true) : endLine(a));
          v.m1.dataset.status = a.status;
        }
      }
    }
    const a = S.selected ? n.byId.get(S.selected) : null;
    if (a) paintDrawerLive(S.E.dr, n, a, now);
  }

  /** The drawer's "right now" line, its warning, and the live row at the end of the list (when there is one). */
  function paintDrawerLive(d, n, a, now) {
    const L = liveOf(n, a, now);
    const timer = L && L.since ? fmtDur(now - L.since) : '';
    const what = !L ? '' : L.tool === 'bash' ? firstLine(L.what, 80) : L.tool ? shortPath(L.what) || L.what : L.what;
    setText(d.now, L ? `${L.label}${what ? `: ${what}` : ''}${timer ? ` · ${timer}` : ''}` : '');
    d.now.title = L ? L.what : '';
    setData(d.now, 'status', L && L.tone !== 'run' ? 'waiting' : 'running');
    show(d.now, !!L && !a.perms.length); // a question has its own card, right below
    setText(d.say, a.say);
    setData(d.say, 'kind', a.sayKind);
    show(d.say, !!L && !!a.say);
    const health = healthOf(n, a, L);
    setText(d.health, health);
    show(d.health, !!health);
    const el = d.liveEl && d.liveEl.isConnected ? d.liveEl : null;
    if (!el || !L) return;
    const [ic, name, text, st] = el.children;
    const iconName = L.spin ? '@spin' : 'shield';
    if (ic.dataset.icon !== iconName) {
      ic.textContent = '';
      ic.append(L.spin ? h('i', 'sw-spin') : icon('shield'));
      ic.dataset.icon = iconName;
    }
    setText(name, L.label);
    setText(text, what);
    text.title = L.what;
    setData(el, 'status', L.tone === 'run' ? 'running' : 'waiting');
    setText(st, timer);
    st.title = L.since ? `Since ${fmtWhen(L.since)}` : '';
  }

  // ------------------------------------------------------------------ render

  function render() {
    const E = S.E;
    const n = current();
    E.root.dataset.phase = n ? n.phase : 'planning';
    if (!n) {
      setText(E.task, 'Swarm');
      setText(E.phase, 'Waiting for the swarm to start');
      return;
    }
    if (n.phase !== S.lastPhase) {
      if (S.lastPhase) setText(E.live, `Swarm: ${PHASE_WORD[n.phase]}`);
      S.lastPhase = n.phase;
      unbusy();
    }
    renderHeader(n);
    if (S.view === 'graph') renderGraph(n);
    else {
      S.E.views[S.view].render(n);
      for (const w of n.workers) {
        if (S.prevStatus.get(w.id) !== w.status && w.status === 'waiting') setText(E.live, `${w.title} needs approval`);
        S.prevStatus.set(w.id, w.status);
      }
    }
    renderDock(n);
    renderDrawer(n);
    kick();
  }

  /** The message box under the agents: to all of them, or to the lead about its plan. */
  function renderDock(n) {
    const E = S.E;
    const on = LIVE.has(n.phase) && n.phase !== 'summarizing' && typeof S.handlers.onTell === 'function';
    show(E.tell, on);
    show(E.dock, on || !E.notice.hidden);
    const word = n.phase === 'review' ? (n.round ? 'Ask the lead to change these parts' : 'Ask for changes to the plan')
      : n.phase === 'planning' ? 'Add something for the plan' : n.phase === 'checking' ? 'Tell the check something' : 'Tell every agent something';
    setAttr(E.tell.input, 'placeholder', word);
    setAttr(E.tell.input, 'aria-label', word);
  }

  /** How each of Plan / Agents / Check / Summary looks: todo, now, wait, done, skip, stopped or failed. */
  function stepStates(n) {
    const reached = (a) => !!a && !['queued', 'skipped'].includes(a.status);
    const ok = (a) => !!a && a.status === 'done';
    const ws = n.workers;
    // A check that will not run (off, a read-only swarm, nothing changed) shows as skipped, not as done.
    const noCheck = ws.length > 0 && (!n.check || n.check.status === 'skipped') && n.phase !== 'planning';
    const at = { planning: 0, review: n.round ? 1 : 0, running: 1, replanning: 1, checking: 2, summarizing: 3, done: 4 }[n.phase];
    if (at != null) {
      const look = n.phase === 'review' ? 'wait' : 'now';
      return [0, 1, 2, 3].map((i) => (i === 2 && noCheck && i !== at ? 'skip' : i < at ? 'done' : i === at ? look : 'todo'));
    }
    // Stopped or failed: each step by what its agents got to.
    const bad = n.phase === 'failed' ? 'failed' : 'stopped';
    const started = ws.some(reached);
    return [
      n.reason === 'cancelled' || !ok(n.lead) ? bad : 'done',
      !started ? 'todo' : ws.every(ok) ? 'done' : bad,
      noCheck ? (started ? 'skip' : 'todo') : ok(n.check) ? 'done' : reached(n.check) ? bad : 'todo',
      // A summary the stop skipped looks like the check beside it, not like a step still to come.
      ok(n.summary) ? 'done' : reached(n.summary) ? bad : started && n.summary && n.summary.status === 'skipped' ? 'skip' : 'todo',
    ];
  }

  function renderHeader(n) {
    const E = S.E;
    setText(E.task, n.task || n.goal || 'Swarm');
    E.task.title = n.task || '';
    const c = countsOf(n);
    const total = n.parts.length;
    const phaseText = n.phase === 'planning' ? 'Planning the agents'
      : n.phase === 'review' && n.round ? (() => {
        const more = n.workers.filter((w) => w.round === n.round).length;
        return `The lead read the reports and wants to add ${more === 1 ? 'one part' : `${more} parts`}.`;
      })()
      : n.phase === 'replanning' ? `${c.done} of ${total} agents done. The lead is reading their reports for anything missing.`
      : n.phase === 'review' ? `Plan ready: ${total} agent${total === 1 ? '' : 's'}. Start it when it looks right.`
        : n.phase === 'done' ? `Done: ${c.done} of ${total} agents finished`
          : n.phase === 'stopped' ? (n.reason === 'cancelled' ? 'Plan cancelled' : total ? `Stopped: ${c.done} of ${total} agents finished` : 'Stopped')
            : n.phase === 'failed' ? (total ? `Failed: ${c.done} of ${total} agents finished` : 'Failed')
              : `${c.done} of ${total} agents done`;
    setText(E.phase, phaseText);
    setData(E.phase, 'phase', n.phase);
    setData(E.root, 'phase', n.phase);

    const states = stepStates(n);
    E.steps.forEach((li, i) => {
      setData(li, 'state', states[i]);
      setText(li.querySelector('.sw-step-state'), `, ${STEP_WORD[states[i]]}`);
      if (states[i] === 'now' || states[i] === 'wait') setAttr(li, 'aria-current', 'step');
      else if (li.hasAttribute('aria-current')) li.removeAttribute('aria-current');
    });
    setAttr(E.stepper, 'aria-label', `Phase: ${PHASE_WORD[n.phase]}`);

    renderClock(n);
    const cap = n.limits.tokenCap;
    const used = n.tokens;
    setText(E.tokText, cap ? `${fmtTokens(used)} / ${fmtTokens(cap)}` : `${fmtTokens(used)} tokens`);
    E.tokens.title = cap ? `${fmtFull(used)} of ${fmtFull(cap)} tokens used` : `${fmtFull(used)} tokens used`;
    show(E.meter, !!cap);
    const share = cap ? clamp01(used / cap) : 0;
    E.meterFill.style.width = `${(share * 100).toFixed(1)}%`;
    setData(E.tokens, 'level', share >= 1 ? 'out' : share >= 0.8 ? 'high' : 'ok');

    const planningish = n.phase === 'planning' || (n.phase === 'review' && !n.round);
    setText(E.cancel, n.round ? 'Leave out' : 'Cancel');
    E.cancel.title = n.round ? 'Go on to the check without these parts' : 'Drop this plan';
    setText(E.start.lastChild, n.round ? 'Start them' : 'Start swarm');
    show(E.countBox, !planningish);
    for (const k of Object.keys(E.counts)) {
      setText(E.counts[k].num, c[k]);
      setAttr(E.counts[k], 'aria-label', `${c[k]} ${E.counts[k].word}`);
      E.counts[k].classList.toggle('sw-zero', !c[k]);
      // Only what there is: "0 queued" says nothing. Done always shows, it is the progress.
      show(E.counts[k], k === 'done' || c[k] > 0);
      E.counts[k].disabled = !c[k];
    }
    const conflicts = n.conflicts.length;
    const checks = n.check && n.check.status !== 'skipped';
    const ended = ENDED.has(n.phase);
    // Overlapping files show in the banner; here only when the banner is busy with an error.
    const overlapNote = conflicts && n.error && n.phase !== 'failed';
    // In a plan the meter already shows the token cap.
    const note = n.phase === 'review' && !n.round
      ? [n.limits.atOnce ? `up to ${n.limits.atOnce} at once` : '', checks ? 'checked at the end' : '',
        n.approval === 'read' ? 'reads only' : ''].filter(Boolean).join(' · ')
      : ended && n.note ? n.note
        : overlapNote ? `${conflicts} file${conflicts === 1 ? '' : 's'} changed by two agents` : '';
    setText(E.note, note);
    setData(E.note, 'kind', overlapNote && !ended ? 'warn' : 'plain');
    show(E.note, !!note);
    show(E.sepCounts, !planningish || !!note);

    const live = !ENDED.has(n.phase) && n.phase !== 'review';
    show(E.cancel, n.phase === 'review');
    show(E.start, n.phase === 'review');
    show(E.stopAll, live);
    show(E.resume, !live && n.resumable);
    if (!live && E.stopAll.classList.contains('sw-armed')) {
      clearTimeout(E.stopAll.swTimer);
      E.stopAll.classList.remove('sw-armed');
      E.stopAll.querySelector('span').textContent = 'Stop all';
    }

    // A banner for what went wrong, or what needs a look.
    let banner = '';
    let kind = 'warn';
    if (n.phase === 'failed') {
      banner = n.error || 'The swarm stopped with an error.';
      kind = 'bad';
    } else if (n.error) banner = n.error;
    else if (conflicts) {
      // What the check does about them, only when there is a check.
      const after = !checks ? '' : n.check.status === 'done' ? ' The check looked at these.' : ended ? '' : ' The check looks at these.';
      banner = `Changed by more than one agent: ${n.conflicts.slice(0, 4).map((x) => shortPath(x.file)).join(', ')}${conflicts > 4 ? ` and ${conflicts - 4} more` : ''}.${after}`;
    } else if (cap && used >= cap * 0.8 && LIVE.has(n.phase)) {
      banner = used >= cap ? 'The token cap is reached. The swarm stops and sums up what was done.' : `${Math.floor((used / cap) * 100)}% of the token cap is used.`;
    }
    // After a stop, agents the engine could not stop yet: worth knowing, whatever else the banner says.
    if (ended && n.stuck.length) {
      const k = n.stuck.length;
      banner = `${banner ? `${banner} ` : ''}${k === 1 ? 'One agent' : `${k} agents`} did not stop when asked and may still be running.`;
    }
    setText(E.banner, banner);
    setData(E.banner, 'kind', kind);
    show(E.banner, !!banner);
  }

  function renderClock(n) {
    const start = n.startedAt;
    const t = start ? (n.endedAt || Date.now()) - start : 0;
    setText(S.E.elapsedText, start ? fmtDur(t) : '0:00');
  }

  // ------------------------------------------------------------------ graph

  function resetGraph() {
    if (!S.E) return;
    S.E.nodesG.textContent = '';
    S.E.edgesG.textContent = '';
    S.E.pulsesG.textContent = '';
    S.E.orbits.textContent = '';
    S.nodes.clear();
    S.edges = [];
    S.lay = null;
    S.layKey = '';
    S.flash = [];
    S.prevStatus.clear();
    S.cam = { k: 1, x: 0, y: 0 };
    S.camAnim = null;
    S.userCam = false;
    S.autoPan = false;
    S.lastPhase = '';
  }

  function structureKey(n) {
    const w = n.workers.map((a) => `${a.id}<${a.deps.join(',')}`).join('|');
    return `${S.size.w}x${S.size.h}#${n.lead.id}#${w}#${n.check ? n.check.id : ''}#${n.summary ? n.summary.id : ''}`;
  }

  function resized(force) {
    if (!S.E || !isOpen()) return;
    const w = Math.round(S.E.stage.clientWidth);
    const hgt = Math.round(S.E.stage.clientHeight);
    if (!w || !hgt) return;
    if (!force && Math.abs(w - S.size.w) < 2 && Math.abs(hgt - S.size.h) < 2) return;
    S.size = { w, h: hgt };
    S.rain = null;
    if (S.view !== 'graph') return;
    const n = current();
    if (n) renderGraph(n);
    if (!S.userCam) fit(false);
    kick();
  }

  function renderGraph(n) {
    const E = S.E;
    if (!S.size.w) return;
    const key = structureKey(n);
    if (key !== S.layKey) {
      S.layKey = key;
      const prev = S.lay;
      S.lay = layout(n, S.size.w, S.size.h);
      E.root.dataset.mode = S.lay.mode;
      buildOrbits(S.lay);
      syncNodes(n, prev);
      syncEdges();
      routeEdges();
      if (!S.userCam) fit(!!prev);
    }
    const mode = S.lay.mode;
    for (const a of n.all) {
      const v = S.nodes.get(a.id);
      if (v) paintNode(v, a, n, mode);
    }
    if (S.fitTitles.size && S.E.stage.clientWidth) {
      for (const v of S.fitTitles) if (v.g.isConnected) v.cutTitle = fitTitle(v.t, v.fullTitle);
      S.fitTitles.clear();
    }
    if (S.peekId) showPeek(S.peekId);
    // Edge states: light the spokes of running agents, satisfied dependencies, and the flow into Check and Summary.
    for (const e of S.edges) {
      const from = n.byId.get(e.from);
      const to = n.byId.get(e.to);
      if (!from || !to) continue;
      let on = false;
      let done = false;
      if (e.kind === 'spoke') {
        on = to.status === 'running';
        done = to.status === 'done';
      } else if (e.kind === 'dep') {
        on = from.status === 'done' && (to.status === 'running' || to.status === 'waiting');
        done = from.status === 'done' && to.status === 'done';
      } else {
        on = to.status === 'running';
        done = to.status === 'done';
      }
      e.on = on;
      e.el.classList.toggle('on', on);
      e.el.classList.toggle('done', done && !on);
      if (e.kind === 'dep') setAttr(e.el, 'marker-end', `url(#${e.el.classList.contains('hl') ? 'sw-m-dep-hl' : on || done ? 'sw-m-dep-on' : 'sw-m-dep'})`);
    }
    // A worker that just finished sends a short pulse back to the lead.
    for (const w of n.workers) {
      const before = S.prevStatus.get(w.id);
      if (before === 'running' && w.status === 'done' && !S.still) {
        const e = S.edges.find((x) => x.kind === 'spoke' && x.to === w.id);
        if (e) S.flash.push({ e, t0: performance.now(), dur: 900 });
      }
      if (before && before !== w.status && (w.status === 'done' || w.status === 'failed')) {
        const v = S.nodes.get(w.id);
        if (v && !S.still) {
          v.g.classList.remove('sw-pop');
          void v.g.getBoundingClientRect();
          v.g.classList.add('sw-pop');
          setTimeout(() => v.g.classList.remove('sw-pop'), 700);
        }
      }
      if (before !== w.status && w.status === 'waiting') setText(S.E.live, `${w.title} needs approval`);
      S.prevStatus.set(w.id, w.status);
    }
    E.svg.classList.toggle('sw-dim', !!S.hover);
    if (S.still || !S.raf) paintFrame(performance.now(), true);
  }

  function buildOrbits(lay) {
    const g = S.E.orbits;
    g.textContent = '';
    for (const o of lay.orbits) {
      const half = (o.gap || 0) / 2;
      let d;
      if (!half) {
        d = `M${r1(o.cx - o.rx)} ${r1(o.cy)}a${r1(o.rx)} ${r1(o.ry)} 0 1 0 ${r1(2 * o.rx)} 0a${r1(o.rx)} ${r1(o.ry)} 0 1 0 ${r1(-2 * o.rx)} 0`;
      } else {
        // The C: from just above the opening, the long way round to just below it.
        const p = (th) => `${r1(o.cx + o.rx * Math.cos(th))} ${r1(o.cy + o.ry * Math.sin(th))}`;
        d = `M${p(-half)}A${r1(o.rx)} ${r1(o.ry)} 0 1 0 ${p(half)}`;
      }
      g.append(sv('path', { d, class: `sw-orbit${o.ghost ? ' ghost' : ''}`, 'data-ring': o.ring }));
      if (o.ghost) {
        for (let i = 0; i < 3; i++) g.append(sv('circle', { class: 'sw-ghost-dot', r: 2.6, 'data-i': i }));
      }
    }
    S.ghost = lay.orbits.find((o) => o.ghost) || null;
  }

  function syncNodes(n, prev) {
    const E = S.E;
    const want = new Map(S.lay.nodes.map((L) => [L.id, L]));
    for (const [id, v] of S.nodes) {
      if (!want.has(id)) {
        v.g.remove();
        S.nodes.delete(id);
      }
    }
    const lead = S.lay.nodes.find((L) => L.role === 'lead');
    const now = performance.now();
    let order = 0;
    for (const L of S.lay.nodes) {
      let v = S.nodes.get(L.id);
      const a = n.byId.get(L.id);
      if (!v) {
        v = makeNode(L, a);
        S.nodes.set(L.id, v);
        E.nodesG.append(v.g);
        // New nodes fly out of the lead, one after another.
        if (prev && lead && L.role !== 'lead' && !S.still) {
          v.anim = { fx: lead.x, fy: lead.y, t0: now + 40 * order++, dur: 620, enter: true };
        }
      } else if (v.laid && (v.laid.x !== L.x || v.laid.y !== L.y) && !S.still) {
        v.anim = { fx: v.cx == null ? v.laid.x : v.cx, fy: v.cy == null ? v.laid.y : v.cy, t0: now, dur: 420 };
      }
      shapeNode(v, L);
      v.laid = L;
    }
    // Keep the focus order: lead, workers in plan order, check, summary.
    for (const L of S.lay.nodes) {
      const v = S.nodes.get(L.id);
      if (v) E.nodesG.append(v.g);
    }
    if (lead) {
      E.leadGlow.setAttribute('cx', lead.x);
      E.leadGlow.setAttribute('cy', lead.y);
    }
  }

  function makeNode(L, a) {
    const v = { id: L.id, role: L.role };
    const ph = hashOf(L.id);
    v.w1 = 0.31 + ph * 0.22;
    v.w2 = 0.27 + noise(ph * 97) * 0.22;
    v.p1 = ph * 6.283;
    v.p2 = noise(ph * 31) * 6.283;
    v.g = sv('g', { class: `sw-node role-${L.role}`, tabindex: '0', role: 'button', 'data-id': L.id });
    v.glow = sv('circle', { class: 'sw-n-glow' });
    v.sel = sv('circle', { class: 'sw-n-sel' });
    v.halo = L.role === 'lead' ? sv('circle', { class: 'sw-n-halo' }) : null;
    v.disk = sv('circle', { class: 'sw-n-disk' });
    v.ring = sv('circle', { class: 'sw-n-ring' });
    v.arc = sv('circle', { class: 'sw-n-arc' });
    v.arc2 = sv('circle', { class: 'sw-n-arc sw-n-arc2' });
    v.prog = sv('circle', { class: 'sw-n-prog', transform: 'rotate(-90)' });
    v.core = sv('g', { class: 'sw-n-core' });
    v.badge = sv('g', { class: 'sw-n-badge' });
    v.badgeText = sv('text', { 'text-anchor': 'middle', 'dominant-baseline': 'central' });
    v.badge.append(sv('g', { class: 'sw-n-badge-in' }, [sv('circle', { r: 7.5 }), v.badgeText]));
    v.fo = sv('foreignObject', { class: 'sw-n-fo' });
    v.lbl = h('div', 'sw-lbl');
    v.fo.append(v.lbl);
    // The body drifts gently; the label stays where the layout put it, so its text stays crisp.
    v.body = sv('g', { class: 'sw-n-body' });
    v.body.append(v.glow, v.sel);
    if (v.halo) v.body.append(v.halo);
    v.body.append(v.disk, v.ring, v.prog, v.arc, v.arc2, v.core, v.badge);
    v.g.append(v.body, v.fo);
    if (L.role === 'lead') {
      v.core.append(logo(L.r * 1.05, L.r * 1.05 * (100 / 146)));
      v.pill = h('span', 'sw-lead-pill', null, [h('b', null, null, 'Lead'), h('span', 'sw-lead-word')]);
      v.leadAct = h('div', 'sw-lbl-a sw-lead-act');
      v.lbl.append(v.pill, v.leadAct);
    } else {
      v.num = sv('text', { class: 'sw-n-num', 'text-anchor': 'middle', 'dominant-baseline': 'central' });
      v.glyph = sv('path', { class: 'sw-n-glyph' });
      v.core.append(v.num, v.glyph);
      v.t = h('div', 'sw-lbl-t');
      v.m1 = h('div', 'sw-lbl-a');
      v.m2 = h('div', 'sw-lbl-k');
      v.lbl.append(v.t, v.m1, v.m2);
    }
    if (a) v.g.dataset.status = a.role === 'lead' ? a.visual : a.status;
    return v;
  }

  /** Geometry that depends on the layout: radii, label box, badge spot. */
  function shapeNode(v, L) {
    const r = L.r;
    v.glow.setAttribute('r', r + 18);
    v.sel.setAttribute('r', r + 8.5);
    if (v.halo) v.halo.setAttribute('r', r + 7);
    v.disk.setAttribute('r', r);
    v.ring.setAttribute('r', r);
    v.progR = Math.max(4, r - 4);
    v.prog.setAttribute('r', v.progR);
    const ar = r + 4;
    v.arc.setAttribute('r', ar);
    v.arc2.setAttribute('r', ar);
    const C = 2 * Math.PI * ar;
    v.arc.setAttribute('stroke-dasharray', `${r1(C * 0.24)} ${r1(C * 0.76)}`);
    v.arc2.setAttribute('stroke-dasharray', `${r1(C * 0.07)} ${r1(C * 0.43)}`);
    v.badge.setAttribute('transform', `translate(${r1(r * 0.74)} ${r1(-r * 0.74)})`);
    v.fo.setAttribute('x', L.label.x);
    v.fo.setAttribute('y', L.label.y);
    v.fo.setAttribute('width', L.label.w);
    v.fo.setAttribute('height', L.label.h);
    v.lbl.className = `sw-lbl side-${L.side}`;
    if (v.glyph) {
      const s = r / 24;
      v.glyph.setAttribute('transform', `translate(${r1(-12 * s * 0.78)} ${r1(-12 * s * 0.78)}) scale(${(s * 0.78).toFixed(3)})`);
    }
  }

  const doneOf = (a) => a.todo.filter((t) => t.status === 'completed' || t.status === 'cancelled').length;
  const GLYPH = { done: 'check', failed: 'alert', stopped: 'stop' };
  function paintNode(v, a, n, mode) {
    const status = a.role === 'lead' ? a.visual : a.status;
    setData(v.g, 'status', status);
    v.g.classList.toggle('sel', S.selected === a.id);
    const approvals = a.perms.length;
    v.badge.classList.toggle('on', approvals > 0);
    setText(v.badgeText, approvals > 9 ? '9+' : approvals || '');
    const review = plannedOf(n, a);
    v.g.classList.toggle('planned', review);
    if (a.role === 'lead') {
      setText(v.pill.lastChild, LEAD_WORD[n.phase]);
      // What it is doing, while it plans alone.
      const act = n.phase === 'planning' && !n.workers.length && a.status === 'running' ? actionOf(a) : '';
      setText(v.leadAct, act);
      v.leadAct.title = a.tool && a.tool.target ? a.tool.target : act;
      setData(v.leadAct, 'status', 'running');
      setAttr(v.g, 'aria-label', `Lead. ${LEAD_WORD[n.phase]}.${act ? ` ${act}.` : ''}${approvals ? ' Needs approval.' : ''}`);
      return;
    }
    // Inside the circle: the agent's number, or a glyph once it has finished.
    const glyph = GLYPH[status];
    const label = a.role === 'worker' ? String(a.index) : '';
    if (a.role === 'check' || a.role === 'summary') {
      const name = a.role === 'check' ? 'verify' : 'doc';
      const want = status === 'done' ? 'check' : status === 'failed' ? 'alert' : status === 'stopped' ? 'stop' : name;
      if (v.glyphName !== want) {
        v.glyph.setAttribute('d', ICONS[want].join(''));
        v.glyphName = want;
      }
      setText(v.num, '');
    } else {
      setText(v.num, glyph ? '' : label);
      if (v.glyphName !== (glyph || '')) {
        v.glyph.setAttribute('d', glyph ? ICONS[glyph].join('') : '');
        v.glyphName = glyph || '';
      }
    }
    v.glyph.classList.toggle('sw-fill', status === 'stopped');
    // The label: title, then what it is doing (or its scope in a plan), then tokens (or what it waits for).
    const tKey = `${a.title}|${mode}|${v.laid ? v.laid.label.w : 0}`;
    if (v.tKey !== tKey) {
      v.tKey = tKey;
      v.t.textContent = a.title;
      v.fullTitle = a.title;
      v.cutTitle = false;
      S.fitTitles.add(v);
    }
    // In a plan, Check and Summary say what they add (a check that is off says why); short enough for their label.
    const line1 = review ? (a.role === 'worker' ? scopeLine(a) : a.status === 'skipped' ? endLine(a)
      : a.role === 'check' ? 'Runs the tests' : 'Final answer')
      : liveWarn(n, a, Date.now()) || (a.role === 'worker' ? actionOf(a, true) : endLine(a));
    const line2 = review ? (a.role === 'worker' ? depsLine(a, n) : '') : [a.todo.length && a.status !== 'done' ? `${doneOf(a)}/${a.todo.length} to do` : '', a.tokens ? `${fmtTokens(a.tokens)}${a.todo.length && a.status !== 'done' ? '' : ' tokens'}` : ''].filter(Boolean).join(' · ');
    // Its to-do list as a ring inside the node.
    const share = !review && a.todo.length && a.status !== 'done' ? doneOf(a) / a.todo.length : 0;
    const around = 2 * Math.PI * v.progR;
    setAttr(v.prog, 'stroke-dasharray', `${r1(around * share)} ${r1(around)}`);
    v.prog.classList.toggle('on', share > 0);
    setText(v.m1, line1);
    setText(v.m2, mode === 'full' ? line2 : '');
    v.m1.dataset.status = !review && liveWarn(n, a, Date.now()) ? 'waiting' : status;
    const who = a.role === 'worker' ? `Agent ${a.index}` : ROLE_WORD[a.role];
    setAttr(v.g, 'aria-label', `${who}, ${a.title}. ${review ? 'Planned' : STATUS_WORD[status]}.${!review && line1 && line1 !== STATUS_WORD[status] ? ` ${line1}.` : ''}`);
  }

  /**
   * At most the lines the label has, cut after a word with an ellipsis. The CSS line clamp does this too, but
   * drops the ellipsis on right-aligned text (labels left of their node).
   */
  function fitTitle(el, text) {
    el.textContent = text;
    const room = el.clientHeight;
    if (!room || el.scrollHeight <= room + 1) return el.scrollWidth > el.clientWidth + 1;
    const words = text.split(/\s+/).filter(Boolean);
    let lo = 1;
    let hi = words.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      el.textContent = `${words.slice(0, mid).join(' ')}\u2026`;
      if (el.scrollHeight <= room + 1) lo = mid;
      else hi = mid - 1;
    }
    el.textContent = `${words.slice(0, lo).join(' ')}\u2026`;
    return true;
  }

  /** Check's and Summary's line. A skipped Check says why ("Check is off", "No files changed"). */
  function endLine(a) {
    if (a.status === 'running' && a.tool) return actionOf(a, true);
    const why = a.status === 'skipped' && a.role === 'check' && !a.synthetic ? firstLine(a.error, 80).replace(/\.$/, '') : '';
    return { queued: 'Not started', running: a.role === 'check' ? 'Checking' : 'Writing', waiting: 'Needs approval',
      done: 'Done', failed: shortErr(a.error) || 'Failed', stopped: 'Stopped', skipped: why || 'Skipped' }[a.status];
  }

  function syncEdges() {
    const E = S.E;
    E.edgesG.textContent = '';
    E.pulsesG.textContent = '';
    S.edges = S.lay.edges.map((e, i) => {
      const gather = e.kind === 'flow' && (S.nodes.get(e.from) || {}).role === 'worker';
      const el = sv('path', { class: `sw-e ${e.kind}${gather ? ' gather' : ''}`, 'data-from': e.from, 'data-to': e.to });
      E.edgesG.append(el);
      return Object.assign({ el, i, d: '', on: false, pulses: null }, e);
    });
    S.flash = [];
  }

  function setHover(id) {
    if (S.hover === id) return;
    S.hover = id;
    if (!S.E) return;
    for (const e of S.edges) {
      const hl = !!id && (e.from === id || e.to === id);
      e.el.classList.toggle('hl', hl);
      if (e.kind === 'dep') setAttr(e.el, 'marker-end', `url(#${hl ? 'sw-m-dep-hl' : e.on || e.el.classList.contains('done') ? 'sw-m-dep-on' : 'sw-m-dep'})`);
    }
    const near = new Set(id ? [id] : []);
    for (const e of S.edges) if (id && (e.from === id || e.to === id)) near.add(e.from).add(e.to);
    for (const [nid, v] of S.nodes) v.g.classList.toggle('hl', near.has(nid));
    S.E.svg.classList.toggle('sw-dim', !!id);
    peekFor(id);
  }

  // ------------------------------------------------------------------ peek: a node's whole label, when it is cut

  function peekFor(id) {
    clearTimeout(S.peekTimer);
    if (!id || id === S.selected) {
      hidePeek();
      return;
    }
    // A short wait on the first one, so moving across the graph does not flash cards; none between neighbours.
    S.peekTimer = setTimeout(() => showPeek(id), S.E.peek.hidden ? 280 : 0);
  }

  function hidePeek() {
    clearTimeout(S.peekTimer);
    S.peekId = '';
    if (S.E && !S.E.peek.hidden) S.E.peek.hidden = true;
  }

  function showPeek(id) {
    const n = current();
    const v = S.nodes.get(id);
    const a = n && n.byId.get(id);
    if (!v || !v.laid || !a || a.role === 'lead' || !isOpen() || id === S.selected) {
      hidePeek();
      return;
    }
    // Only when the graph shows less than all of it: a smaller label mode, a cut title or a cut action line.
    const cut = (S.lay && S.lay.mode !== 'full') || v.cutTitle || (v.m1 && v.m1.scrollWidth > v.m1.clientWidth + 1);
    if (!cut) {
      hidePeek();
      return;
    }
    const P = S.E.peek;
    const [t, line, meta] = P.children;
    const review = plannedOf(n, a);
    const what = review ? (a.role === 'worker' ? (a.scope.length ? a.scope.slice(0, 3).join(', ') + (a.scope.length > 3 ? ` +${a.scope.length - 3}` : '') : scopeLine(a)) : '')
      : a.role === 'worker' && a.status === 'running' && a.tool && a.tool.target
        ? `${VERB_NOW[a.tool.name] || toolWords(a.tool.name, false)} ${a.tool.name === 'bash' ? firstLine(a.tool.target, 160) : a.tool.target}`
        : a.status === 'waiting' && a.perms.length && a.perms[0].title ? `Asks: ${firstLine(a.perms[0].title, 200)}`
          // Why it failed, or why it was stopped or skipped, in the engine's words.
          : ['failed', 'stopped', 'skipped'].includes(a.status) && a.error ? firstLine(a.error, 200)
            : a.role === 'worker' ? actionOf(a) : endLine(a);
    setText(t, a.title);
    setText(line, what || '');
    setData(line, 'status', review ? 'queued' : a.status);
    const who = a.role === 'worker' ? `Agent ${a.index}` : ROLE_WORD[a.role];
    const bits = [who];
    if (review && a.role === 'worker') {
      const after = depsLine(a, n);
      if (after) bits.push(after);
    } else {
      if (a.tokens) bits.push(`${fmtTokens(a.tokens)} tokens`);
      if (a.startedAt) bits.push(fmtDur((a.endedAt || Date.now()) - a.startedAt));
    }
    setText(meta, bits.join(' · '));
    S.peekId = id;
    P.hidden = false;
    placePeek();
  }

  /** Next to its node: above it, or below when there is no room above; inside the part the drawer leaves free. */
  function placePeek() {
    const P = S.E && S.E.peek;
    if (!P || P.hidden) return;
    const v = S.nodes.get(S.peekId);
    if (!v || !v.laid) {
      hidePeek();
      return;
    }
    const { k, x, y } = S.cam;
    const sx = x + v.laid.x * k;
    const sy = y + v.laid.y * k;
    const r = (v.laid.r + 9) * k;
    const pw = P.offsetWidth;
    const ph = P.offsetHeight;
    const area = visibleArea();
    let top = sy - r - 6 - ph;
    if (top < 8) top = sy + r + 6;
    const left = Math.max(8, Math.min(area.w - pw - 8, sx - pw / 2));
    P.style.left = `${Math.round(left)}px`;
    P.style.top = `${Math.round(Math.min(top, S.size.h - ph - 8))}px`;
  }

  function neighbour(id, key) {
    const from = S.nodes.get(id);
    if (!from) return null;
    const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[key];
    let best = null;
    let bestScore = Infinity;
    for (const v of S.nodes.values()) {
      if (v === from) continue;
      const dx = v.laid.x - from.laid.x;
      const dy = v.laid.y - from.laid.y;
      const along = dx * dir[0] + dy * dir[1];
      if (along <= 4) continue;
      const across = Math.abs(dx * dir[1] - dy * dir[0]);
      const score = along + across * 2.2;
      if (score < bestScore) {
        bestScore = score;
        best = v;
      }
    }
    return best;
  }

  // ------------------------------------------------------------------ camera

  function applyCam() {
    const E = S.E;
    const { k, x, y } = S.cam;
    E.cam.setAttribute('transform', `translate(${r1(x)} ${r1(y)}) scale(${k.toFixed(4)})`);
    const gs = 28 * k;
    E.stage.style.setProperty('--sw-gs', `${gs.toFixed(2)}px`);
    E.stage.style.setProperty('--sw-gx', `${(((x % gs) + gs) % gs).toFixed(1)}px`);
    E.stage.style.setProperty('--sw-gy', `${(((y % gs) + gs) % gs).toFixed(1)}px`);
    if (!E.peek.hidden) placePeek();
  }

  function setCam(to, animate) {
    if (animate && !S.still) {
      S.camAnim = { from: Object.assign({}, S.cam), to, t0: performance.now(), dur: 380 };
      kick();
    } else {
      S.camAnim = null;
      S.cam = to;
      applyCam();
    }
  }

  function visibleArea() {
    const w = S.size.w;
    const hgt = S.size.h;
    const dr = S.E.drawer;
    const cover = dr.hidden ? 0 : Math.min(w * 0.6, dr.offsetWidth + 24);
    return { x: 0, y: 0, w: Math.max(120, w - cover), h: hgt };
  }

  /** Fit the whole graph into the visible part of the stage (never larger than 1:1). */
  function fit(animate) {
    if (!S.lay || !S.size.w) return;
    let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
    for (const L of S.lay.nodes) {
      x0 = Math.min(x0, L.box.x0); y0 = Math.min(y0, L.box.y0);
      x1 = Math.max(x1, L.box.x1); y1 = Math.max(y1, L.box.y1);
    }
    // The whole stage, drawer or not: the text stays readable, and the selected node is then kept clear of it.
    const area = { x: 0, y: 0, w: S.size.w, h: S.size.h };
    const pad = 12;
    const k = clampNum(Math.min(1, (area.w - 2 * pad) / (x1 - x0), (area.h - 2 * pad) / (y1 - y0)), 0.3, 1);
    const fitsAsIs = k === 1 && x0 >= 0 && y0 >= 0 && x1 <= S.size.w && y1 <= S.size.h;
    const to = fitsAsIs ? { k: 1, x: 0, y: 0 } : {
      k,
      x: area.x + (area.w - k * (x0 + x1)) / 2,
      y: area.y + (area.h - k * (y0 + y1)) / 2,
    };
    S.userCam = false;
    S.autoPan = false;
    setCam(to, animate);
    if (S.selected && !S.E.drawer.hidden) reveal(S.selected);
  }

  function zoomAt(f, px, py, animate) {
    const k0 = S.camAnim ? S.camAnim.to.k : S.cam.k;
    const base = S.camAnim ? S.camAnim.to : S.cam;
    const k = clampNum(k0 * f, 0.3, 2.6);
    const to = { k, x: px - (px - base.x) * (k / k0), y: py - (py - base.y) * (k / k0) };
    S.userCam = true;
    S.autoPan = false;
    setCam(to, animate);
  }
  function zoomBy(f) {
    const a = visibleArea();
    zoomAt(f, a.w / 2, a.h / 2, true);
    quietHint();
  }

  /** Bring a node into the part of the stage the drawer leaves free. */
  function reveal(id) {
    const v = S.nodes.get(id);
    if (!v || !v.laid) return;
    const area = visibleArea();
    const base = S.camAnim ? S.camAnim.to : S.cam;
    const sx = base.x + v.laid.x * base.k;
    const sy = base.y + v.laid.y * base.k;
    const m = 70 * base.k + 30;
    let dx = 0;
    let dy = 0;
    if (sx > area.w - m) dx = area.w - m - sx;
    else if (sx < m) dx = m - sx;
    if (sy > area.h - m) dy = area.h - m - sy;
    else if (sy < m) dy = m - sy;
    if (!dx && !dy) return;
    S.autoPan = !S.userCam;
    setCam({ k: base.k, x: base.x + dx, y: base.y + dy }, true);
  }

  // ------------------------------------------------------------------ frames

  function kick() {
    if (!S.E || !isOpen() || S.view !== 'graph') return;
    if (document.hidden || S.still) {
      cancelAnimationFrame(S.raf);
      S.raf = 0;
      if (S.still) paintFrame(performance.now(), true);
      return;
    }
    if (!S.raf) S.raf = requestAnimationFrame(frame);
  }

  function frame(now) {
    S.raf = 0;
    if (!S.E || !isOpen() || S.view !== 'graph' || document.hidden || S.still) return;
    // A busy swarm gets every frame; a settled one only drifts, at half the rate.
    const n = current();
    const busyNow = n && LIVE.has(n.phase);
    if (!busyNow && now - S.lastFrame < 30) {
      S.raf = requestAnimationFrame(frame);
      return;
    }
    S.lastFrame = now;
    paintFrame(now, false);
    S.raf = requestAnimationFrame(frame);
  }

  function paintFrame(now, still) {
    const t = now / 1000;
    if (S.camAnim) {
      const a = S.camAnim;
      const p = still ? 1 : clamp01((now - a.t0) / a.dur);
      const e = ease(p);
      S.cam = { k: a.from.k + (a.to.k - a.from.k) * e, x: a.from.x + (a.to.x - a.from.x) * e, y: a.from.y + (a.to.y - a.from.y) * e };
      if (p >= 1) S.camAnim = null;
      applyCam();
    }
    placeNodes(now, t, still);
    drawEdges();
    drawPulses(now, t, still);
    drawGhost(t, still);
    drawRain(now, t, still);
  }

  function placeNodes(now, t, still) {
    for (const v of S.nodes.values()) {
      const L = v.laid;
      if (!L) continue;
      let x = L.x;
      let y = L.y;
      let sc = 1;
      let op = 1;
      if (v.anim) {
        const p = still ? 1 : clamp01((now - v.anim.t0) / v.anim.dur);
        const e = ease(p);
        x = v.anim.fx + (L.x - v.anim.fx) * e;
        y = v.anim.fy + (L.y - v.anim.fy) * e;
        if (v.anim.enter) {
          sc = 0.5 + 0.5 * e;
          op = Math.min(1, p * 1.7);
        }
        if (p >= 1) v.anim = null;
      }
      let dx = 0;
      let dy = 0;
      if (!still) {
        const amp = v.role === 'lead' ? 1.1 : 2.4;
        dx = amp * Math.sin(t * v.w1 + v.p1);
        dy = amp * Math.cos(t * v.w2 + v.p2);
      }
      v.cx = x + dx;
      v.cy = y + dy;
      v.sc = sc;
      const tr = sc === 1 ? `translate(${r1(x)} ${r1(y)})` : `translate(${r1(x)} ${r1(y)}) scale(${sc.toFixed(3)})`;
      if (tr !== v.tr) {
        v.g.setAttribute('transform', tr);
        v.tr = tr;
      }
      const bt = dx || dy ? `translate(${r1(dx)} ${r1(dy)})` : '';
      if (bt !== v.bt) {
        if (bt) v.body.setAttribute('transform', bt);
        else v.body.removeAttribute('transform');
        v.bt = bt;
      }
      if (op !== v.op) {
        v.g.style.opacity = op >= 1 ? '' : op.toFixed(3);
        v.op = op;
      }
    }
  }

  function edgeGeo(a, b, e) {
    const ax = a.cx;
    const ay = a.cy;
    const bx = b.cx;
    const by = b.cy;
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    // off: how far the middle of the curve sits from the straight line (routeEdges), along (nx, ny).
    const off = e.off || 0;
    const cx = (ax + bx) / 2 + nx * off * 2;
    const cy = (ay + by) / 2 + ny * off * 2;
    const ra = (a.laid.r + 3) * (a.sc || 1);
    const rb = (b.laid.r + (e.kind === 'dep' ? 7 : 5)) * (b.sc || 1);
    const ux = cx - ax;
    const uy = cy - ay;
    const ul = Math.hypot(ux, uy) || 1;
    const wx = bx - cx;
    const wy = by - cy;
    const wl = Math.hypot(wx, wy) || 1;
    return { sx: ax + (ux / ul) * ra, sy: ay + (uy / ul) * ra, cx, cy, ex: bx - (wx / wl) * rb, ey: by - (wy / wl) * rb };
  }

  /**
   * How much each edge bends, worked out once per layout from where the nodes sit: spokes curve a little, an edge
   * between neighbours arcs outward, a longer one curves gently, and none runs through the lead, Check, Summary
   * (with their labels) or another node's circle. The bend that is nearest the wish and clear of all of them wins.
   */
  function routeEdges() {
    const at = new Map(S.lay.nodes.map((nd) => [nd.id, nd]));
    const lead = S.lay.nodes[0];
    const blocks = [];
    for (const nd of S.lay.nodes) {
      const pad = nd.role === 'worker' ? 5 : 7;
      blocks.push({ id: nd.id, own: false, box: { x0: nd.x - nd.r - pad, y0: nd.y - nd.r - pad, x1: nd.x + nd.r + pad, y1: nd.y + nd.r + pad } });
      const l = nd.label;
      blocks.push({ id: nd.id, own: true, lead: nd.role === 'lead', box: { x0: nd.x + l.x - 3, y0: nd.y + l.y - 2, x1: nd.x + l.x + l.w + 3, y1: nd.y + l.y + l.h + 2 } });
    }
    for (const e of S.edges) {
      const a = at.get(e.from);
      const b = at.get(e.to);
      e.off = 0;
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len;
      const ny = dx / len;
      let want = 0;
      if (e.kind === 'spoke') want = 0.035 * len;
      else if (a.role === 'worker') {
        const side = (lead.x - a.x) * nx + (lead.y - a.y) * ny;
        const rm = (Math.hypot(a.x - lead.x, a.y - lead.y) + Math.hypot(b.x - lead.x, b.y - lead.y)) / 2;
        want = (side >= 0 ? 1 : -1) * (e.kind === 'dep' && len < 0.8 * rm ? -0.09 * len : 0.05 * len);
      }
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      const steps = Math.min(80, Math.max(12, Math.ceil(len / 9)));
      const clear = (off) => {
        const cx = mx + nx * off * 2;
        const cy = my + ny * off * 2;
        for (let i = 1; i < steps; i++) {
          const u = i / steps;
          const m = 1 - u;
          const px = m * m * a.x + 2 * m * u * cx + u * u * b.x;
          const py = m * m * a.y + 2 * m * u * cy + u * u * b.y;
          for (const k of blocks) {
            // A node's own circle is where its edges start and end; the lead's label sits under its spokes.
            if (!k.own && (k.id === e.from || k.id === e.to)) continue;
            if (k.own && k.lead && e.kind === 'spoke') continue;
            if (px > k.box.x0 && px < k.box.x1 && py > k.box.y0 && py < k.box.y1) return false;
          }
        }
        return true;
      };
      let best = want;
      if (!clear(want)) {
        best = null;
        for (let step = 1; step <= 30 && best == null; step++) {
          for (const sign of [1, -1]) {
            const off = want + sign * step * 7;
            if (Math.abs(off) <= 0.6 * len && clear(off)) {
              best = off;
              break;
            }
          }
        }
        if (best == null) best = want;
      }
      e.off = best;
    }
  }

  function drawEdges() {
    for (const e of S.edges) {
      const a = S.nodes.get(e.from);
      const b = S.nodes.get(e.to);
      if (!a || !b || a.cx == null || b.cx == null) continue;
      const g = edgeGeo(a, b, e);
      e.geo = g;
      const d = `M${r1(g.sx)} ${r1(g.sy)}Q${r1(g.cx)} ${r1(g.cy)} ${r1(g.ex)} ${r1(g.ey)}`;
      if (d !== e.d) {
        e.el.setAttribute('d', d);
        e.d = d;
      }
    }
  }

  const qPoint = (g, u) => {
    const m = 1 - u;
    return { x: m * m * g.sx + 2 * m * u * g.cx + u * u * g.ex, y: m * m * g.sy + 2 * m * u * g.cy + u * u * g.ey };
  };

  function pulsePair() {
    const halo = sv('circle', { class: 'sw-p-halo', r: 7 });
    const dot = sv('circle', { class: 'sw-p', r: 2.2 });
    S.E.pulsesG.append(halo, dot);
    return { halo, dot };
  }
  function putPulse(p, pt, alpha) {
    p.halo.setAttribute('cx', r1(pt.x));
    p.halo.setAttribute('cy', r1(pt.y));
    p.dot.setAttribute('cx', r1(pt.x));
    p.dot.setAttribute('cy', r1(pt.y));
    const o = alpha.toFixed(3);
    if (p.o !== o) {
      p.halo.style.opacity = o;
      p.dot.style.opacity = o;
      p.o = o;
    }
  }

  /** Light travelling along active edges, toward the agents doing the work. */
  function drawPulses(now, t, still) {
    for (const e of S.edges) {
      const live = e.on && !still && e.geo;
      if (!live) {
        if (e.pulses) {
          for (const p of e.pulses) {
            p.halo.remove();
            p.dot.remove();
          }
          e.pulses = null;
        }
        continue;
      }
      if (!e.pulses) e.pulses = [pulsePair(), pulsePair()];
      const period = e.kind === 'spoke' ? 1.9 : 1.5;
      e.pulses.forEach((p, i) => {
        const u = (((t + e.i * 0.37) / period) + i / e.pulses.length) % 1;
        putPulse(p, qPoint(e.geo, u), Math.sin(Math.PI * u) ** 0.7);
      });
    }
    S.flash = S.flash.filter((f) => {
      const p = (now - f.t0) / f.dur;
      if (p >= 1 || still || !f.e.geo) {
        if (f.p) {
          f.p.halo.remove();
          f.p.dot.remove();
        }
        return false;
      }
      if (!f.p) f.p = pulsePair();
      putPulse(f.p, qPoint(f.e.geo, 1 - ease(clamp01(p))), Math.sin(Math.PI * clamp01(p)) ** 0.6);
      return true;
    });
  }

  function drawGhost(t, still) {
    const o = S.ghost;
    if (!o) return;
    const dots = S.E.orbits.querySelectorAll('.sw-ghost-dot');
    dots.forEach((dot, i) => {
      const th = (still ? 0 : t * 0.55) + (i * 2 * Math.PI) / dots.length - Math.PI / 2;
      const lead = S.nodes.get(S.lay.nodes[0].id);
      const cx = lead && lead.cx != null ? lead.cx : o.cx;
      const cy = lead && lead.cy != null ? lead.cy : o.cy;
      dot.setAttribute('cx', r1(cx + o.rx * Math.cos(th)));
      dot.setAttribute('cy', r1(cy + o.ry * Math.sin(th)));
    });
  }

  // A very quiet code rain behind the graph (like the home screen's, much dimmer), redrawn about 20 times a second.
  function setupRain() {
    const c = S.E.rain;
    const w = S.size.w;
    const hgt = S.size.h;
    if (!w || !hgt) return null;
    const scale = Math.min(2, window.devicePixelRatio || 1);
    c.width = Math.round(w * scale);
    c.height = Math.round(hgt * scale);
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    const cs = getComputedStyle(document.documentElement);
    const accent = cs.getPropertyValue('--accent').trim() || '#61f5a7';
    const light = cs.colorScheme === 'light' || (cs.getPropertyValue('color-scheme') || '').trim() === 'light';
    const glyphs = '01ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉ+<>:=EXY';
    const cell = Math.ceil(14 * scale);
    const atlas = document.createElement('canvas');
    atlas.width = cell * glyphs.length;
    atlas.height = cell;
    const ink = atlas.getContext('2d');
    if (!ink) return null;
    ink.fillStyle = accent;
    ink.font = `500 ${Math.round(11 * scale)}px Consolas, "MS Gothic", monospace`;
    ink.textAlign = 'center';
    ink.textBaseline = 'middle';
    for (let i = 0; i < glyphs.length; i++) ink.fillText(glyphs[i], (i + 0.5) * cell, cell / 2);
    const lanes = [];
    for (let x = 10, i = 0; x < w; x += 19, i++) {
      if (noise(i + 3.1) < 0.42) continue;
      lanes.push({ x, phase: (hgt + 240) * noise(i + 11), rate: 12 + noise(i + 41) * 26, len: 5 + Math.floor(noise(i + 71) * 13), a: 0.35 + noise(i + 97) * 0.65 });
    }
    const peak = light ? 0.075 : 0.12;
    const row = 13;
    return (t) => {
      ctx.clearRect(0, 0, w, hgt);
      for (const L of lanes) {
        const head = (L.phase + t * L.rate) % (hgt + 240);
        const end = Math.floor(head / row);
        for (let j = 0; j < L.len; j++) {
          const r = end - j;
          const y = r * row;
          if (y < -row || y > hgt) continue;
          const alpha = peak * L.a * (j === 0 ? 1 : 0.7 * (1 - j / L.len) ** 1.6);
          if (alpha < 0.005) continue;
          const glyph = Math.floor(noise(L.x * 31 + r * 7 + Math.floor(t * (j ? 0.35 : 3))) * glyphs.length);
          ctx.globalAlpha = alpha;
          ctx.drawImage(atlas, cell * glyph, 0, cell, cell, L.x - 6, y, 12, 12);
        }
      }
      ctx.globalAlpha = 1;
    };
  }

  function drawRain(now, t, still) {
    if (still) {
      if (S.rainShown) {
        const ctx = S.E.rain.getContext('2d');
        if (ctx) ctx.clearRect(0, 0, S.E.rain.width, S.E.rain.height);
        S.rainShown = false;
      }
      return;
    }
    if (now - S.rainAt < 48) return;
    S.rainAt = now;
    if (!S.rain) S.rain = setupRain();
    if (!S.rain) return;
    S.rain(t);
    S.rainShown = true;
  }

  // ------------------------------------------------------------------ drawer

  function select(id, focusDrawer) {
    if (!S.E) return;
    const n = current();
    const a = id && n ? n.byId.get(id) : null;
    const was = S.selected;
    S.selected = a ? a.id : '';
    for (const v of S.nodes.values()) v.g.classList.toggle('sel', v.id === S.selected);
    S.E.root.classList.toggle('sw-has-drawer', !!S.selected);
    for (const v of Object.values(S.E.views)) v.select(S.selected);
    if (S.selected) hidePeek();
    const dr = S.E.drawer;
    if (!S.selected) {
      if (!dr.hidden) {
        dr.hidden = true;
        if (S.autoPan && !S.userCam) fit(true);
      }
      return;
    }
    if (dr.hidden) dr.hidden = false;
    if (was !== S.selected) {
      S.E.dr.body.scrollTop = 0;
      S.drawnFor = '';
      S.E.dr.tell.input.value = '';
      S.E.dr.tell.btn.disabled = true;
      // One Stop agent button serves every agent: a press armed for the last one must not stop this one.
      disarm(S.E.dr.stop);
      giveBack(S.E.dr.stop)(false);
    }
    renderDrawer(n);
    if (S.view === 'graph') reveal(S.selected);
    if (focusDrawer) S.E.dr.close.focus({ preventScroll: true });
  }

  function renderDrawerTime(n) {
    const a = n.byId.get(S.selected);
    if (!a || !S.E.dr.timeDd) return;
    setText(S.E.dr.timeDd, timeOf(a, n));
  }

  function timeOf(a, n) {
    if (a.role === 'lead') return n.startedAt ? fmtDur((n.endedAt || Date.now()) - n.startedAt) : '0:00';
    if (!a.startedAt) return a.status === 'queued' ? 'Not started' : '-';
    return fmtDur((a.endedAt || (ENDED.has(n.phase) ? n.endedAt : 0) || Date.now()) - a.startedAt);
  }

  function renderDrawer(n) {
    const E = S.E;
    const d = E.dr;
    if (!S.selected) return;
    const a = n.byId.get(S.selected);
    if (!a) {
      select('');
      return;
    }
    const review = plannedOf(n, a);
    const status = a.role === 'lead' ? a.visual : a.status;
    setText(d.title, a.role === 'lead' ? 'Lead' : a.title);
    d.title.title = a.role === 'lead' ? '' : a.title;
    setData(d.ring, 'status', status);
    setData(d.pill, 'status', status);
    setText(d.pill, a.role === 'lead' ? LEAD_WORD[n.phase] : review ? 'Planned' : STATUS_WORD[status]);
    // Check's and Summary's brief says what they do; this line says when.
    setText(d.who, a.role === 'worker' ? `Agent ${a.index} of ${n.workers.length}` : a.role === 'lead' ? 'Plans and coordinates'
      : a.role === 'check' ? 'Runs after the agents' : 'Runs last');

    // What it is doing right now (with its timer), and a warning when it has been quiet too long: painted below,
    // with the list's live row, and again every second.

    // Approvals first: they are why the drawer was opened.
    renderPerms(d, a, n);

    // Facts.
    const rows = [];
    if (a.role === 'lead') {
      rows.push(['Agents', String(n.parts.length)]);
      if (n.round) rows.push(['Parts added since', String(n.workers.filter((w) => w.round).length)]);
      if (n.limits.atOnce) rows.push(['At once', n.atOnceNow && n.atOnceNow !== n.limits.atOnce ? `${n.atOnceNow} (of ${n.limits.atOnce})` : String(n.limits.atOnce)]);
      if (n.limits.tokenCap) rows.push(['Token cap', fmtFull(n.limits.tokenCap)]);
      rows.push(['Tokens', fmtFull(n.tokens)]);
      rows.push(['Time', '@time']);
    } else if (review) {
      if (a.kind) rows.push(['Kind', { research: 'Research', edit: 'Edits files', test: 'Tests', act: 'Does it' }[a.kind] || a.kind]);
      if (a.uses.length) rows.push(['Uses', a.uses.map((x) => USES[x]).join(', ')]);
      rows.push(['After', a.deps.length ? a.deps.map((x) => { const o = n.byId.get(x); return o && o.index ? `Agent ${o.index}` : x; }).join(', ') : 'Starts first']);
    } else {
      rows.push(['Time', '@time']);
      rows.push(['Tokens', a.tokens ? fmtFull(a.tokens) : '0']);
      const kinds = [['read', 'read', 'reads'], ['search', 'search', 'searches'], ['edit', 'edit', 'edits'], ['run', 'command', 'commands'], ['web', 'web page', 'web pages'], ['act', 'action', 'actions'], ['failed', 'failed', 'failed']]
        .filter(([x]) => a.calls[x]).map(([x, one, many]) => `${a.calls[x]} ${a.calls[x] === 1 ? one : many}`);
      if (kinds.length || a.steps) rows.push(['Steps', kinds.length ? kinds.join(', ') : String(a.steps)]);
      if (a.uses.length) rows.push(['Uses', a.uses.map((x) => USES[x]).join(', ')]);
      if (a.context) rows.push(['Last call read', `${fmtTokens(a.context)} tokens`]);
      if (a.deps.length) rows.push(['After', a.deps.map((x) => { const o = n.byId.get(x); return o && o.index ? `Agent ${o.index}` : x; }).join(', ')]);
      if (a.round) rows.push(['Added', a.round === 1 ? 'after the reports' : 'after a second look']);
      if (a.replaced) rows.push(['Taken over', 'by a later part']);
    }
    const sig = rows.map((r) => r.join('=')).join('|');
    if (d.kvSig !== sig) {
      d.kvSig = sig;
      d.kv.textContent = '';
      d.timeDd = null;
      for (const [k, v] of rows) {
        const dd = h('dd', null, null, v === '@time' ? timeOf(a, n) : v);
        if (v === '@time') d.timeDd = dd;
        d.kv.append(h('dt', null, null, k), dd);
      }
    } else if (d.timeDd) setText(d.timeDd, timeOf(a, n));

    // Error. The engine also says why an agent was stopped or skipped ("Check is off.", "No files changed."):
    // that is a plain note, only a failure is red.
    const err = a.role === 'lead' ? n.error : a.error;
    setText(d.err, err);
    setData(d.err, 'kind', a.role === 'lead' || a.status === 'failed' ? 'bad' : 'note');
    show(d.err, !!err);

    // Scope (the files it may change) and what it changed.
    const scopeSig = a.scope.join('\n');
    if (d.scope.sig !== scopeSig) {
      d.scope.sig = scopeSig;
      d.chips.textContent = '';
      for (const p of a.scope.slice(0, 40)) d.chips.append(h('span', 'sw-chip', { title: p }, shortPath(p)));
    }
    show(d.scope, a.role === 'worker' && (a.scope.length > 0 || review));
    if (!a.scope.length && a.role === 'worker' && review) setText(d.chips, a.uses.length ? 'Changes no files.' : a.kind === 'research' ? 'Reads only, changes nothing.' : 'No files named.');
    const outside = a.outside.length ? `Changed outside its scope: ${a.outside.slice(0, 6).map(shortPath).join(', ')}${a.outside.length > 6 ? ` and ${a.outside.length - 6} more` : ''}` : '';
    setText(d.scopeNote, outside);
    show(d.scopeNote, !!outside);
    if (outside) show(d.scope, true);
    // A file another agent also changed is marked: a new overlap repaints the list too.
    const overlap = new Set(n.conflicts.filter((c) => c.agents.includes(a.id)).map((c) => c.file));
    const files = E.filesOf(a);
    const filesSig = `${files.map((f) => `${f.file}+${f.add}-${f.del}`).join('\n')}|${[...overlap].join('\n')}`;
    if (d.files.sig !== filesSig) {
      d.files.sig = filesSig;
      d.files.body.textContent = '';
      for (const f of files.slice(0, 60)) {
        const both = overlap.has(f.file);
        d.files.body.append(h('li', both ? 'warn' : null, { title: both ? `${f.file} (also changed by another agent)` : f.file }, [
          h('span', 'sw-bc-file', null, shortPath(f.file)), h('b', 'add sw-num', null, f.add ? `+${f.add}` : ''), h('b', 'del sw-num', null, f.del ? `\u2212${f.del}` : '')]));
      }
    }
    show(d.files, !review && files.length > 0);

    // Its to-do list, and what the person told it (the lead: what everyone was told).
    const todoSig = a.todo.map((t) => `${t.status}:${t.text}`).join('\n');
    if (d.todo.sig !== todoSig) {
      d.todo.sig = todoSig;
      d.todo.body.textContent = '';
      for (const t of a.todo) d.todo.body.append(h('li', null, { 'data-is': t.status }, [h('i', null, { 'aria-hidden': 'true' }, t.status === 'completed' ? icon('check') : null), h('span', null, null, t.text), h('span', 'sw-sr', null, { completed: ' (done)', in_progress: ' (now)', cancelled: ' (dropped)', pending: '' }[t.status])]));
      setText(d.todoCount, `${doneOf(a)} of ${a.todo.length} done`);
    }
    show(d.todo, !review && a.todo.length > 0);
    const told = a.role === 'lead' ? n.notes.concat(a.told).filter((t, x, all) => all.findIndex((y) => y.text === t.text) === x) : a.told;
    const toldSig = told.map((t) => `${t.at}`).join();
    if (d.told.sig !== `${a.id}|${toldSig}`) {
      d.told.sig = `${a.id}|${toldSig}`;
      d.told.body.textContent = '';
      for (const t of told) d.told.body.append(h('li', null, null, [h('span', null, null, t.text), h('time', 'sw-num', null, t.at ? fmtClock(t.at) : '')]));
    }
    show(d.told, told.length > 0);

    // The brief: the task the plan gave it (for the lead, the whole task).
    const brief = a.role === 'lead' ? n.task : a.brief;
    setText(d.brief.body, brief);
    show(d.brief, !!brief);
    d.brief.querySelector('h4 span').textContent = a.role === 'lead' ? 'Task' : 'Brief';

    // Activity.
    const live = review ? null : liveOf(n, a, Date.now());
    renderActs(d, rowsFor(n, a), a.startedAt || n.startedAt, !!a.activity && a.activity.length >= 20, !!live, `${n.id}|${a.id}`);
    show(d.acts, !review && (d.actRows > 0 || !!live));
    paintDrawerLive(d, n, a, Date.now());

    // Report.
    if (d.report.sig !== a.report) {
      d.report.sig = a.report;
      const body = d.report.body;
      if (a.report && typeof window.renderMarkdown === 'function') {
        body.innerHTML = window.renderMarkdown(a.report);
        body.classList.add('md');
      } else {
        body.textContent = a.report;
        body.classList.remove('md');
      }
    }
    show(d.report, !!a.report);

    // Stop agent: only for a real agent that is still working or waiting to.
    const looking = a.role === 'lead' && n.phase === 'replanning';
    const canStop = looking || (a.role !== 'lead' && a.role !== 'summary' && !a.synthetic && n.phase !== 'review' && LIVE.has(n.phase) && ['running', 'waiting', 'queued'].includes(a.status));
    const again = canRetry(n, a);
    const tell = canTell(n, a);
    if (!d.stop.classList.contains('sw-armed')) setText(d.stop.lastChild, looking ? 'Stop looking' : 'Stop agent');
    show(d.stop, canStop);
    show(d.again, again);
    setData(d.again, 'agent', a.id);
    show(d.tell, tell);
    const word = a.role === 'lead' ? 'Tell the lead something' : a.role === 'check' ? 'Tell the check something' : ENDED_AGENT.has(a.status) ? 'Ask it for something more' : 'Tell this agent something';
    setAttr(d.tell.input, 'placeholder', word);
    setAttr(d.tell.input, 'aria-label', word);
    show(d.foot, canStop || again || tell);
    if (!canStop) disarm(d.stop);
    // A stop in flight keeps its button off until the agent stops, the call is refused, or another agent is shown
    // (select() gives it back); an update must not turn it on again.
  }

  function permTitle(p, who) {
    // Our own words for the kinds we know (the command or address shows below); the engine's title for the rest.
    const k = p.kind;
    if (k === 'edit' || k === 'write' || k === 'apply_patch') return `${who} wants to change ${shortPath(p.file || p.patterns[0]) || 'a file'}`;
    if (k === 'bash') return `${who} wants to run a command`;
    if (k === 'webfetch') return `${who} wants to open a web page`;
    if (k === 'websearch' || k === 'search_web') return `${who} wants to search the web`;
    if (k === 'external_directory') return `${who} wants to work outside your folder`;
    if (k === 'doom_loop') return `${who} keeps repeating the same step`;
    if (k === 'read') return `${who} wants to read ${shortPath(p.file || p.patterns[0]) || 'a file'}`;
    if (p.title) return `${who}: ${p.title}`;
    return `${who} is asking to use ${k ? k.replace(/_/g, ' ') : 'a tool'}`;
  }

  /** An approval card: what the agent wants, the command or diff, and the two answers. */
  function permCard(p, a, who, compact) {
    const box = h('div', `sw-perm${compact ? ' compact' : ''}`, { 'data-perm': p.id });
    box.append(h('div', 'sw-perm-title', null, [icon('shield'), h('span', null, null, permTitle(p, who))]));
    if (p.kind === 'external_directory') box.append(h('p', 'sw-perm-warn', null, 'This is outside the folder you picked. Allow it only if you expected it.'));
    const detail = p.diff || p.command || p.url || p.patterns.join('\n') || p.detail;
    if (detail) {
      const pre = h('pre', `sw-perm-pre${p.diff ? ' diff' : ''}`);
      if (p.diff) {
        for (const line of p.diff.split('\n').filter((l) => !/^(Index:|====|--- |\+\+\+ )/.test(l)).slice(0, compact ? 12 : 160)) {
          pre.append(h('span', line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : line.startsWith('@@') ? 'hunk' : null, null, line), '\n');
        }
      } else pre.textContent = compact ? detail.split('\n').slice(0, 4).join('\n') : detail;
      box.append(pre);
    }
    // data-answer, never data-reply: the chat's own approval cards use that, and the thread answers them itself.
    const btn = (answer, word, cls) => h('button', cls, { type: 'button', 'data-sw': 'answer', 'data-agent': a.id, 'data-perm': p.id, 'data-answer': answer }, word);
    const row = h('div', 'sw-perm-row', null, [btn('reject', "Don't allow", 'btn ghost'), btn('once', 'Allow once', 'btn primary')]);
    box.append(row);
    if (p.kind === 'bash' && !compact) {
      box.append(h('button', 'sw-link', { type: 'button', 'data-sw': 'allow-commands', title: 'Run every command in this swarm without asking' }, 'Allow all commands in this swarm'));
    }
    return box;
  }

  function renderPerms(d, a, n) {
    const who = a.role === 'worker' ? `Agent ${a.index}` : ROLE_WORD[a.role] || 'An agent';
    const want = new Set(a.perms.map((p) => p.id || p.kind));
    for (const el of [...d.perms.children]) if (!want.has(el.dataset.perm) || el.dataset.agent !== a.id) el.remove();
    for (const p of a.perms) {
      const key = p.id || p.kind;
      if ([...d.perms.children].some((el) => el.dataset.perm === key)) continue;
      const box = permCard(Object.assign({}, p, { id: key }), a, who, false);
      box.dataset.agent = a.id;
      d.perms.append(box);
    }
    // Once commands are allowed for the whole swarm, the offer goes away.
    for (const l of d.perms.querySelectorAll('[data-sw="allow-commands"]')) show(l, !n.allowCommands);
    show(d.perms, a.perms.length > 0 && !ENDED.has(n.phase));
  }

  const ROW_ICON = (tool) => {
    if (/^web_browser_|^webfetch$|^websearch$|^search_web$/.test(tool)) return 'globe';
    if (['edit', 'write', 'multiedit', 'apply_patch', 'patch'].includes(tool)) return 'edit';
    if (['glob', 'grep', 'list'].includes(tool)) return 'search';
    if (tool === 'read') return 'file';
    if (tool === 'reasoning') return 'think';
    if (tool === 'skill') return 'stack';
    if (tool === 'todowrite' || tool === 'todoread') return 'list';
    return 'terminal';
  };

  /** `capped`: the engine sends only an agent's latest lines (20), so a full list says "last 20", not "20 actions". */
  /** The row's own time, and what it took: under an opened row. */
  function moreFoot(r, det, base) {
    const bits = [];
    if (det && det.exit != null) bits.push(`Exit code ${det.exit}`);
    if (det && det.start && det.end && det.end >= det.start) {
      const ms = det.end - det.start;
      bits.push(`took ${ms < 1000 ? `${ms} ms` : ms < 60000 ? `${trim1(ms / 1000)} s` : fmtDur(ms)}`);
    }
    const at = (det && det.end) || r.t1 || r.t0;
    if (at) bits.push(`${fmtWhen(at)}${base && at >= base ? ` (${fmtDur(at - base)} after it started)` : ''}`);
    return bits.join(' · ');
  }

  /** An opened row: the whole line, and for a step the whole command (or path, pattern, address) and what came back. */
  function paintMore(el, m, r, base) {
    const det = m.detail || null;
    const sig = `${m.state}|${r.status}|${r.t0}|${r.t1}|${base}|${m.error || ''}|${det ? `${det.status}|${det.outputChars}|${det.start}|${det.end}|${det.input.length}` : ''}`;
    if (el.dataset.sig === sig) return false;
    el.dataset.sig = sig;
    el.textContent = '';
    const block = (label, text, cls) => {
      el.append(h('div', 'sw-more-label', null, label), h('pre', `sw-more-pre${cls ? ` ${cls}` : ''}`, { tabindex: '0' }, text));
    };
    const whole = (r.line ? r.full || [r.label, r.target].filter(Boolean).join(' ') : [r.label || toolWords(r.tool, r.status === 'done'), r.target].filter(Boolean).join(' '))
      + (r.line && r.step && r.status === 'failed' ? ' (did not work)' : '');
    if (m.state === 'loading') {
      el.append(h('p', 'sw-more-wait', null, [h('i', 'sw-spin'), 'Reading what it did']));
      return true;
    }
    if (m.state === 'ok' && det) {
      for (const f of det.input) block(INPUT_WORD[f.name] || f.name, f.text, f.name === 'command' ? 'cmd' : '');
      if (!det.input.length) el.append(h('p', 'sw-more-line', null, whole));
      // The engine's words for a step its rules refused are long and written for the agent: ours go first.
      if (DENIED.test(det.error)) el.append(h('p', 'sw-more-line', null, 'Not allowed: a rule of this swarm stops this step, so it never ran.'));
      if (det.error) block(det.status === 'error' ? (DENIED.test(det.error) ? 'What the agent was told' : 'It did not work') : 'Error', det.error, 'bad');
      if (det.output) {
        const cut = det.outputChars > det.output.length;
        block(cut ? `Output (its start and its end; ${fmtFull(det.outputChars)} characters in all)` : 'Output', det.output, 'out');
      } else if (!det.error) el.append(h('p', 'sw-more-none', null, 'It gave no output.'));
    } else {
      el.append(h('p', 'sw-more-line', null, whole));
      if (m.state === 'none') el.append(h('p', 'sw-more-none', null, 'The agent engine has no more than this line for this step.'));
      if (m.state === 'error') el.append(h('p', 'sw-more-none bad', null, m.error || 'Could not read what this step did.'));
    }
    const foot = moreFoot(r, m.state === 'ok' ? det : null, base);
    if (foot) el.append(h('p', 'sw-more-foot', null, foot));
    return true;
  }

  /** A click (or Enter, Space) on a row of an agent's list opens it, and closes it again. */
  function toggleAct(el) {
    const d = S.E && S.E.dr;
    const key = el.dataset.key;
    if (!d || !key || !S.openId || !S.selected) return;
    const swarmId = S.openId;
    const agentId = S.selected;
    const id = `${swarmId}|${agentId}|${key}`;
    if (S.more.has(id)) {
      S.more.delete(id);
      schedule();
      return;
    }
    const r = (d.actList || []).find((x) => x.key === key);
    if (!r) return;
    const f = S.handlers && S.handlers.onDetail;
    if (!r.step || typeof f !== 'function') {
      S.more.set(id, { state: 'text' });
      schedule();
      return;
    }
    const m = { state: 'loading' };
    S.more.set(id, m);
    if (S.more.size > 200) S.more.delete(S.more.keys().next().value);
    schedule();
    const settle = (state, detail, error) => {
      if (S.more.get(id) !== m) return; // closed meanwhile
      Object.assign(m, { state, detail, error });
      schedule();
    };
    let p;
    try {
      p = Promise.resolve(f(swarmId, agentId, r.src));
    } catch (e) {
      p = Promise.reject(e);
    }
    p.then((x) => {
      const det = detailOf(x);
      settle(det ? 'ok' : 'none', det, '');
    }, (e) => settle('error', null, str(e && e.message, 400).replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '')));
  }

  function renderActs(d, rows, base, capped, live, scope) {
    const list = d.acts.body;
    // The live row (what it is at right now, with a spinner and a timer) is the list's last; paintDrawerLive fills it.
    const shown = [];
    for (const r of rows.slice(-60)) {
      const m = S.more.get(`${scope}|${r.key}`);
      shown.push(m ? Object.assign({}, r, { open: true }) : r);
      if (m) shown.push({ key: `${r.key}@more`, more: m, of: r });
    }
    if (live) shown.push({ key: '@live', live: true });
    d.actList = rows;
    d.liveEl = null;
    d.actRows = rows.length;
    setText(d.actCount, !rows.length ? '' : capped ? `last ${rows.length}` : `${rows.length} ${rows.length === 1 ? 'action' : 'actions'}`);
    const keep = new Map();
    for (const el of [...list.children]) keep.set(el.dataset.key, el);
    let prev = null;
    for (const r of shown) {
      let el = keep.get(r.key);
      if (r.more) {
        if (!el) el = h('div', 'sw-act-more', { 'data-key': r.key });
        keep.delete(r.key);
        const painted = paintMore(el, r.more, r.of, base);
        if ((prev ? prev.nextSibling : list.firstChild) !== el) list.insertBefore(el, prev ? prev.nextSibling : list.firstChild);
        // Just opened, or its content just came: bring it into view if it fell below the drawer's edge.
        if (painted && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
        prev = el;
        continue;
      }
      if (!el) {
        el = h('div', 'sw-act', { 'data-key': r.key }, [h('span', 'sw-act-ic'), h('span', 'sw-act-name'), h('span', 'sw-act-what'), h('span', 'sw-act-st')]);
      }
      keep.delete(r.key);
      if (r.live) {
        el.classList.add('sw-act-live');
        d.liveEl = el;
        if ((prev ? prev.nextSibling : list.firstChild) !== el) list.insertBefore(el, prev ? prev.nextSibling : list.firstChild);
        prev = el;
        continue;
      }
      const [ic, name, what, st] = el.children;
      const iconName = r.line ? r.icon : ROW_ICON(r.tool);
      if (ic.dataset.icon !== iconName) {
        ic.textContent = '';
        ic.append(icon(iconName));
        ic.dataset.icon = iconName;
      }
      setText(name, r.label || toolWords(r.tool, r.status === 'done'));
      setText(what, r.tool === 'bash' || (r.line && !['file', 'edit'].includes(r.icon)) ? r.target : shortPath(r.target) || r.target);
      what.title = r.target;
      setData(el, 'status', r.status);
      // Every finished row opens: a step shows its whole command and what came back, any other line its whole text.
      if (el.getAttribute('role') !== 'button') {
        el.setAttribute('role', 'button');
        el.setAttribute('tabindex', '0');
      }
      setAttr(el, 'aria-expanded', r.open ? 'true' : 'false');
      setAttr(el, 'aria-label', `${r.label || toolWords(r.tool, r.status === 'done')} ${r.target}`.trim() + (r.open ? ': close' : r.step ? ': show the whole command and what came back' : ': show the whole line'));
      const sig = `${r.status}|${r.t0}|${r.t1}|${r.line ? base : ''}`;
      if (st.dataset.sig !== sig) {
        st.dataset.sig = sig;
        st.textContent = '';
        if (r.line) {
          // A line from the engine: the time of day it happened; counted from the agent's start in its tooltip.
          st.append(h('span', 'sw-num', { title: r.t0 ? `${fmtWhen(r.t0)}${base && r.t0 >= base ? ` (${fmtDur(r.t0 - base)} after it started)` : ''}` : '' }, r.t0 ? fmtClock(r.t0) : ''));
          if (r.status === 'done') st.append(icon('check'));
          else if (r.status === 'failed' || r.status === 'declined') st.append(icon('alert'));
        } else if (r.status === 'done') {
          const dur = r.t0 && r.t1 ? r.t1 - r.t0 : 0;
          st.append(h('span', 'sw-num', null, dur ? (dur < 1000 ? `${dur} ms` : `${trim1(dur / 1000)} s`) : ''), icon('check'));
        } else st.append(h('span', null, null, { running: 'Running', waiting: 'Waiting', failed: 'Failed', declined: 'Declined' }[r.status] || ''));
      }
      if ((prev ? prev.nextSibling : list.firstChild) !== el) list.insertBefore(el, prev ? prev.nextSibling : list.firstChild);
      prev = el;
    }
    for (const el of keep.values()) el.remove();
  }

  // ================================================================== the card in the chat

  /**
   * The card's small graph reads left to right like the plan: the lead, then each layer of parts (a part sits right
   * of the parts it waits for), then Check and Summary. A layer wider than four stacks into side-by-side columns.
   */
  function miniLayout(n, W, H) {
    const pts = new Map();
    const mid = H / 2;
    const ROWS = 4;
    const GAP = Math.min(13, (H - 22) / (ROWS - 1));
    // Stops from left to right, in units: the lead, each column of parts (the columns of one wide layer closer
    // together), Check, Summary. Spread evenly over the width.
    const stops = [{ ids: [n.lead.id], r: 7.5, u: 0 }];
    let u = 0;
    const ys = new Map();
    planLayers(n.workers).forEach((layer, li) => {
      // Fewer crossings: a part sits level with the parts it waits for.
      const at = (w) => {
        const v = w.deps.map((d) => ys.get(d)).filter((y) => y != null);
        return v.length ? v.reduce((a, b) => a + b, 0) / v.length : mid;
      };
      const order = li ? layer.map((w, i) => ({ w, k: at(w), i })).sort((a, b) => a.k - b.k || a.i - b.i).map((x) => x.w) : layer;
      const parts = Math.ceil(order.length / ROWS);
      const per = Math.ceil(order.length / parts);
      for (let i = 0, k = 0; i < order.length; i += per, k++) {
        const col = order.slice(i, i + per);
        u += k ? 0.55 : 1;
        // A wide layer's columns sit a quarter row up and down in turn, so the dots do not line up in a grid.
        const shift = parts > 1 ? ((k % 2 ? 1 : -1) * GAP) / 4 : 0;
        col.forEach((w, j) => ys.set(w.id, mid + (j - (col.length - 1) / 2) * GAP + shift));
        stops.push({ ids: col.map((w) => w.id), r: 4.6, u });
      }
    });
    if (n.check) {
      u += 1;
      stops.push({ ids: [n.check.id], r: 5.5, u });
    }
    if (n.summary) {
      u += n.check ? 0.7 : 1;
      stops.push({ ids: [n.summary.id], r: 5.5, u });
    }
    const pad = 22;
    for (const st of stops) {
      const x = u ? pad + ((W - 2 * pad) * st.u) / u : W / 2;
      for (const id of st.ids) pts.set(id, { x, y: ys.has(id) ? ys.get(id) : mid, r: st.r });
    }
    return pts;
  }

  function cardSvg(n) {
    const W = 760;
    const H = 64;
    const pts = miniLayout(n, W, H);
    const svgEl = sv('svg', { class: 'sw-mini', viewBox: `0 0 ${W} ${H}`, 'aria-hidden': 'true', preserveAspectRatio: 'xMidYMid meet' });
    const edges = sv('g', { class: 'sw-mini-edges' });
    const dots = sv('g', { class: 'sw-mini-dots' });
    const curve = (a, b) => {
      const mx = (a.x + b.x) / 2;
      return `M${r1(a.x)} ${r1(a.y)}C${r1(mx)} ${r1(a.y)} ${r1(mx)} ${r1(b.y)} ${r1(b.x)} ${r1(b.y)}`;
    };
    for (const e of planEdges(n, new Set(pts.keys()))) {
      const a = pts.get(e.from);
      const b = pts.get(e.to);
      edges.append(sv('path', { d: curve(a, b), class: `sw-mini-e ${e.kind}`, 'data-from': e.from, 'data-to': e.to }));
    }
    for (const a of n.all) {
      const p = pts.get(a.id);
      if (!p) continue;
      const g = sv('g', { class: `sw-mini-n role-${a.role}`, 'data-id': a.id, transform: `translate(${r1(p.x)} ${r1(p.y)})` });
      g.append(sv('circle', { class: 'sw-mini-halo', r: p.r + 4 }), sv('circle', { class: 'sw-mini-dot', r: p.r }));
      dots.append(g);
    }
    svgEl.append(edges, dots);
    svgEl.swKey = `${n.all.map((a) => a.id).join('|')}`;
    return svgEl;
  }

  function card(snapshot) {
    const n = swarmOf(snapshot);
    const el = h('div', 'sw-card', { 'aria-live': 'off', role: 'group', 'aria-label': 'Swarm' });
    el.dataset.swarm = n.id || '__swarm';
    const mark = h('span', 'sw-mark', { 'aria-hidden': 'true' }, icon('swarm'));
    const title = h('div', 'sw-card-title', null, [h('b', null, null, 'Swarm'), h('span', 'sw-pill sw-card-phase')]);
    const sub = h('div', 'sw-card-sub');
    const openBtn = h('button', 'btn sw-card-open', { type: 'button', 'data-sw': 'open' }, [h('span', null, null, 'Open viewer')]);
    const stop = h('button', 'btn ghost sw-card-stop', { type: 'button', 'data-sw': 'stop' }, [icon('stop', 'sw-fill'), h('span', null, null, 'Stop all')]);
    const cancel = h('button', 'btn ghost sw-card-cancel', { type: 'button', 'data-sw': 'cancel' }, [h('span', null, null, 'Cancel')]);
    const resume = h('button', 'btn sw-card-resume', { type: 'button', 'data-sw': 'resume', title: 'Go on where this swarm stopped' }, [icon('play'), h('span', null, null, 'Continue')]);
    const head = h('div', 'sw-card-head', null, [mark, h('div', 'sw-card-titles', null, [title, sub]), h('div', 'sw-card-actions', null, [cancel, stop, resume, openBtn])]);
    // The small graph opens the viewer too.
    const graph = h('button', 'sw-card-graph', { type: 'button', 'data-sw': 'open', 'aria-label': 'Open the swarm viewer', title: 'Open the swarm viewer' });
    const perms = h('div', 'sw-card-perms');
    el.append(head, graph, h('ul', 'sw-card-now', { hidden: '' }), perms);
    el.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-sw]');
      if (!b || !el.contains(b)) return;
      const id = el.dataset.swarm;
      const what = b.dataset.sw;
      if (what === 'open') {
        if (S.E) open(id);
      } else if (what === 'stop') armOrRun(b, 'Confirm stop', () => call('onStop', id).then(giveBack(b)));
      else if (what === 'resume') {
        busy(b);
        call('onResume', id).then(giveBack(b));
      } else if (what === 'cancel') {
        busy(b);
        call('onCancel', id).then(giveBack(b));
      } else if (what === 'answer') {
        const row = [...b.parentNode.querySelectorAll('button')];
        row.forEach((x) => { x.disabled = true; });
        call('onAnswer', id, b.dataset.agent, b.dataset.perm, b.dataset.answer === 'once' ? 'once' : 'reject').then(giveBack(...row));
      } else if (what === 'more') {
        if (S.E) open(id, b.dataset.agent);
      }
    });
    updateCard(el, snapshot);
    if (n.id) S.cards.set(n.id, el);
    return el;
  }

  function updateCard(el, snapshot) {
    if (!el || !el.querySelector) return;
    const n = swarmOf(snapshot);
    if (n.id) el.dataset.swarm = n.id;
    const c = countsOf(n);
    const total = n.parts.length;
    el.dataset.phase = n.phase;
    const phase = el.querySelector('.sw-card-phase');
    setText(phase, PHASE_WORD[n.phase]);
    setData(phase, 'status', { planning: 'running', review: 'waiting', running: 'running', replanning: 'running', checking: 'running', summarizing: 'running', done: 'done', stopped: 'stopped', failed: 'failed' }[n.phase]);
    const bits = [];
    // The pill already says the phase ("Plan ready", "Stopped"): the line says what is in it.
    if (n.phase === 'planning') bits.push('Splitting the task into agents');
    else if (n.phase === 'review') bits.push(n.round ? `${n.workers.filter((w) => w.round === n.round).length} more planned after the reports` : `${total} agent${total === 1 ? '' : 's'} planned`);
    else if (n.phase === 'stopped' && n.reason === 'cancelled') bits.push('Plan cancelled');
    else bits.push(`${c.done} of ${total} agent${total === 1 ? '' : 's'} done`);
    if (c.failed) bits.push(`${c.failed} failed`);
    if (n.tokens) bits.push(`${fmtTokens(n.tokens)} tokens`);
    if (ENDED.has(n.phase) && n.startedAt && n.endedAt) bits.push(fmtDur(n.endedAt - n.startedAt));
    setText(el.querySelector('.sw-card-sub'), bits.join(' · '));
    const live = LIVE.has(n.phase) && n.phase !== 'review';
    show(el.querySelector('.sw-card-stop'), live);
    show(el.querySelector('.sw-card-resume'), !live && n.resumable);
    show(el.querySelector('.sw-card-cancel'), n.phase === 'review');
    setText(el.querySelector('.sw-card-cancel').firstChild, n.round ? 'Leave out' : 'Cancel');
    const openBtn = el.querySelector('.sw-card-open');
    setText(openBtn.firstChild, n.phase === 'review' ? 'Review plan' : 'Open viewer');
    openBtn.classList.toggle('primary', n.phase === 'review');

    // The small graph: rebuilt when the agents change, recoloured on every update.
    const box = el.querySelector('.sw-card-graph');
    const key = n.all.map((a) => a.id).join('|');
    let svgEl = box.firstChild;
    if (!svgEl || svgEl.swKey !== key) {
      box.textContent = '';
      svgEl = cardSvg(n);
      box.append(svgEl);
    }
    for (const g of svgEl.querySelectorAll('.sw-mini-n')) {
      const a = n.byId.get(g.dataset.id);
      if (a) setData(g, 'status', a.role === 'lead' ? a.visual : a.status);
    }
    for (const p of svgEl.querySelectorAll('.sw-mini-e')) {
      const to = n.byId.get(p.dataset.to);
      const from = n.byId.get(p.dataset.from);
      const fromDone = !!from && (from.role === 'lead' ? !['planning', 'review'].includes(n.phase) : from.status === 'done');
      p.classList.toggle('on', fromDone && !!to && (to.status === 'running' || to.status === 'waiting'));
      p.classList.toggle('done', fromDone && !!to && to.status === 'done');
    }
    show(box, total > 0 || n.phase === 'planning');

    // Who is at work, and at what: up to four, one line each.
    const nowEl = el.querySelector('.sw-card-now');
    const atWork = n.all.filter((a) => a.status === 'running' && a.role !== 'summary');
    while (nowEl.children.length > Math.min(4, atWork.length)) nowEl.lastChild.remove();
    atWork.slice(0, 4).forEach((a, i) => {
      const li = nowEl.children[i] || nowEl.appendChild(h('li', null, null, [h('b'), h('span')]));
      setText(li.firstChild, a.role === 'worker' ? a.title : ROLE_WORD[a.role]);
      setText(li.lastChild, `${actionOf(a)}${a.todo.length ? ` · ${doneOf(a)}/${a.todo.length}` : ''}`);
    });
    show(nowEl, live && atWork.length > 0);

    // Approvals that wait, answerable right here (at most two; the rest in the viewer).
    const perms = el.querySelector('.sw-card-perms');
    const pending = [];
    for (const a of n.all) for (const p of a.perms) pending.push({ a, p });
    const sig = pending.map((x) => `${x.a.id}:${x.p.id || x.p.kind}`).join('|');
    if (perms.dataset.sig !== sig) {
      perms.dataset.sig = sig;
      perms.textContent = '';
      for (const { a, p } of pending.slice(0, 2)) {
        const who = a.role === 'worker' ? `Agent ${a.index} · ${a.title}` : ROLE_WORD[a.role];
        const cardEl = permCard(Object.assign({}, p, { id: p.id || p.kind }), a, who, true);
        perms.append(cardEl);
      }
      if (pending.length > 2) {
        perms.append(h('button', 'sw-link', { type: 'button', 'data-sw': 'more', 'data-agent': pending[2].a.id }, `${pending.length - 2} more waiting in the viewer`));
      }
    }
    show(perms, pending.length > 0 && !ENDED.has(n.phase));
  }

  // ================================================================== the title bar button

  function titleButton(snapshot) {
    const n = swarmOf(snapshot);
    const ringC = 2 * Math.PI * 6.2;
    const prog = sv('circle', { class: 'sw-tb-prog', cx: 9, cy: 9, r: 6.2, 'stroke-dasharray': `0 ${r1(ringC)}`, transform: 'rotate(-90 9 9)' });
    const ring = sv('svg', { class: 'sw-tb-ring', viewBox: '0 0 18 18', 'aria-hidden': 'true' }, [
      sv('circle', { class: 'sw-tb-track', cx: 9, cy: 9, r: 6.2 }), prog, sv('circle', { class: 'sw-tb-core', cx: 9, cy: 9, r: 2.2 })]);
    const el = h('button', 'sw-tb', { type: 'button', title: 'Open the swarm viewer' }, [
      ring, h('span', 'sw-tb-word', null, 'Swarm'), h('span', 'sw-tb-count'), h('span', 'sw-tb-badge', { hidden: '' })]);
    el.swProg = prog;
    el.swRing = ringC;
    el.dataset.swarm = n.id || '__swarm';
    el.addEventListener('click', () => {
      if (S.E) {
        if (isOpen() && S.openId === el.dataset.swarm) close();
        else open(el.dataset.swarm);
      }
    });
    updateTitleButton(el, snapshot);
    S.buttons.add(el);
    setAttr(el, 'aria-expanded', String(isOpen() && el.dataset.swarm === S.openId));
    return el;
  }

  function updateTitleButton(el, snapshot) {
    if (!el || !el.querySelector) return;
    const n = swarmOf(snapshot);
    if (n.id) el.dataset.swarm = n.id;
    const c = countsOf(n);
    const total = n.parts.length;
    const waiting = approvalsOf(n);
    const ask = n.phase === 'review' ? 1 : waiting;
    el.dataset.phase = n.phase;
    setText(el.querySelector('.sw-tb-count'), n.phase === 'planning' ? 'planning' : n.phase === 'review' ? 'plan' : `${c.done}/${total}`);
    const badge = el.querySelector('.sw-tb-badge');
    setText(badge, n.phase === 'review' ? '!' : waiting > 9 ? '9+' : String(waiting));
    show(badge, ask > 0 && !ENDED.has(n.phase));
    const share = n.phase === 'done' ? 1 : total ? c.done / total : 0;
    if (el.swProg) el.swProg.setAttribute('stroke-dasharray', `${r1(el.swRing * share)} ${r1(el.swRing)}`);
    const label = `Swarm, ${PHASE_WORD[n.phase]}${total ? `, ${c.done} of ${total} agents done` : ''}${waiting ? `, ${waiting} waiting for approval` : ''}${n.phase === 'review' ? ', the plan needs your OK' : ''}`;
    setAttr(el, 'aria-label', label);
    el.title = `${label}. Open the swarm viewer.`;
  }

  const api = {
    mount, update, activity, open, close, isOpen, setView, card, updateCard, titleButton, updateTitleButton, layout,
    normalize: swarmOf,
  };
  window.exyleSwarmView = api;
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})();
