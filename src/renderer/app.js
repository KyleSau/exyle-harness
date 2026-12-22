'use strict';
const VOICE_ON = false; // spoken chat with Exa (voice-panel.js); the server has it off too (EXYLE_VOICE=off)
/* exyle desktop window. All engine and gateway calls go through window.exyle (the preload bridge). */
(function () {
  const $ = (id) => document.getElementById(id);
  const esc = window.escapeHtml;
  const api = window.exyle;
  const tokens = window.exyleTokens; // an allowance is shown in tokens, never in credits (tokens.js)

  const state = {
    changingControl: false,
    commands: [], // the engine's slash commands (loadCommands): "/name arguments" runs one
    commandList: [], // the same with their descriptions and kind ({ name, description, source }), for the / menu (skills.js)
    settings: {},
    engine: { status: 'starting', error: '' },
    sessions: [], // session infos, newest first
    current: null, // session id
    messages: new Map(), // session id -> Map(message id -> { info, parts: Map(part id -> part) })
    status: new Map(), // session id -> 'busy' | 'idle' | 'retry'
    runStart: new Map(), // session id -> when its running turn was sent from this window (the run line's clock)
    sentAfter: new Map(), // session id -> its newest message from the person when this window sent the next (renderThread)
    errors: new Map(), // session id -> message
    permissions: new Map(), // permission id -> request
    model: 'exyle',
    panelOpen: false,
    creating: false,
    attachments: [], // { path, name, size }
    drafts: new Map(), // unsent text and attachments, in memory for this window only
    search: '',
    turnFiles: new Map(), // session id -> { user message id: [changed files] } (from the app's checkpoints)
    where: 'chat', // what a new task is: 'chat' (no folder, the app's chats folder) or 'project' (the open folder)
    swarms: new Map(), // swarm id -> its latest snapshot (main/swarm.js), this computer's swarms
    voice: new Map(), // session id -> what was said in its voice calls (voice-thread.js turns), shown with its messages
    voiceRead: new Set(), // session ids whose voice log (main/voice-log.js) was read
  };

  /**
   * Chats and projects (main/places.js): every session is one or the other (s._where), and every engine call says
   * which, so the main process sends it to the chats folder or to the open project.
   */
  const whereOf = (sid) => {
    if (!sid) return state.where;
    const s = state.sessions.find((x) => x.id === sid);
    return (s && s._where) || 'project';
  };
  const placeNow = () => (state.current ? whereOf(state.current) : state.where);
  const hasProject = () => Boolean(state.settings && state.settings.workspace);
  function engine(method, p, body, where) {
    let w = where;
    if (!w) {
      const ses = /\/session\/(ses_[\w-]+)/.exec(p);
      const per = /\/permission\/(per_[\w-]+)/.exec(p);
      w = ses ? whereOf(ses[1]) : per ? (state.permissions.get(per[1]) || {}).where || 'project' : placeNow();
    }
    return api.engine(method, p, body, w);
  }

  // ---------- helpers ----------
  const fmtBytes = (b) => {
    if (b == null) return '–';
    const gb = b / 1024 ** 3;
    return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(b / 1024 ** 2)} MB`;
  };
  const fmtNum = (n) => (n == null ? '–' : Number(n).toLocaleString());
  const ago = (ms) => {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return new Date(ms).toLocaleDateString();
  };
  const icon = (name) => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
  // A file inside the working folder is named from the folder down; any other file in full (paths.js).
  const inFolder = (p) => window.exylePaths.inFolder(p, state.settings.workspace);
  const ready = () => state.engine.status === 'ready';
  const busySession = (sid) => ['busy', 'retry'].includes(state.status.get(sid));
  // Notices (notify.js, main/desk-extras.js): main shows one only while Exyle is not in front. A task's end is told
  // once (status and idle both say it); a helper agent's own end is not told, its approvals are.
  const noticeAt = new Map();
  function notice(kind, sid, detail) {
    if (!window.exyleNotify || !sid) return;
    const s = state.sessions.find((x) => x.id === sid);
    if (!s && kind !== 'ask') return;
    const key = kind === 'ask' ? `ask:${sid}` : sid;
    if (Date.now() - (noticeAt.get(key) || 0) < 4000) return;
    noticeAt.set(key, Date.now());
    window.exyleNotify.fire({ kind, sessionId: s ? sid : '', title: (s && s.title) || 'A task', detail: detail ? String(detail).slice(0, 160) : '' }, state.settings && state.settings.chime);
  }

  // In a narrow window the task list makes room while the account and system panel is open.
  const compactWindow = matchMedia('(max-width: 1160px)');
  let sidebarWanted = true;
  function syncSidebar() {
    const visible = sidebarWanted && !(compactWindow.matches && state.panelOpen);
    $('app').classList.toggle('no-side', !visible);
    $('toggle-side').setAttribute('aria-expanded', String(visible));
  }
  function showSidebar(visible) {
    sidebarWanted = visible;
    if (visible && compactWindow.matches && state.panelOpen) setPanel(false, false);
    syncSidebar();
  }

  function showError(id, message) {
    $(id).textContent = message;
    $(id).hidden = !message;
  }

  function msgsFor(sid) {
    if (!state.messages.has(sid)) state.messages.set(sid, new Map());
    return state.messages.get(sid);
  }

  function upsertMessage(sid, info) {
    const map = msgsFor(sid);
    const m = map.get(info.id) || { info, parts: new Map() };
    m.info = info;
    map.set(info.id, m);
    return m;
  }

  function upsertPart(part) {
    const map = msgsFor(part.sessionID);
    let m = map.get(part.messageID);
    if (!m) {
      m = { info: { id: part.messageID, role: 'assistant', time: { created: Date.now() } }, parts: new Map() };
      map.set(part.messageID, m);
    }
    m.parts.set(part.id, part);
  }

  // ---------- engine status ----------
  function renderEngine() {
    const s = state.engine.status;
    const dot = $('engine-dot');
    // 'needs-trust': the folder brings agent settings of its own, and nothing starts in it until the person says yes.
    const asking = s === 'needs-trust';
    dot.className = `dot ${s === 'ready' ? 'ok' : s === 'crashed' ? 'bad' : s === 'needs-key' || asking ? 'warn' : 'busy'}`;
    $('engine-text').textContent =
      s === 'ready' ? 'Agent ready' : s === 'starting' ? 'Starting the agent…' : s === 'needs-key' ? 'Not connected' : asking ? 'Waiting for your answer' : s === 'crashed' ? 'Agent stopped' : 'Agent off';
    $('engine-text').title = state.engine.error || '';
    $('app').classList.toggle('connecting', s === 'needs-key' || asking);
    $('trust').hidden = !asking;
    if (asking) {
      $('trust-list').innerHTML = (state.engine.waiting || []).map((p) => `<li>${esc(p)}</li>`).join('');
      showError('trust-error', '');
    }
    if (s === 'needs-key') {
      if (state.engine.error) showError('connect-error', state.engine.error);
      clearView();
      state.me = null;
      // The side panel is hidden while signed out (.connecting) and comes back as it was after signing in.
      $('account').textContent = '';
    }
    $('connect').hidden = s !== 'needs-key';
    $('composer').hidden = s === 'needs-key' || asking;
    $('engine-warning').hidden = !['stopped', 'crashed', 'starting'].includes(s);
    $('engine-message').textContent = state.engine.error || $('engine-text').textContent;
    $('restart').hidden = s === 'starting';
    renderThread();
    renderAllowance();
    renderOpenChoice();
    syncMonitor();
  }

  /** Forget every task shown: after signing out, or when the switcher moves to another computer. */
  function clearView() {
    clearLoops();
    answeredDuringRead = null;
    $('title').textContent = 'New chat';
    $('input').value = '';
    $('input').dispatchEvent(new Event('input'));
    $('search').value = state.search = '';
    state.current = null;
    closeSwarmView();
    state.sessions = [];
    projectTasksDir = '';
    pendingTask = null;
    state.attachments = [];
    state.drafts.clear();
    state.permissions.clear();
    state.messages.clear();
    state.status.clear();
    state.runStart.clear();
    state.errors.clear();
    state.turnFiles.clear();
    state.voice.clear();
    state.voiceRead.clear();
    renderAttachments();
    renderTasks();
    showError('composer-error', '');
  }

  // ---------- the computer switcher: this computer, or another of the account (main/remote-control.js) ----------
  const otherPC = () => (state.settings && state.settings.remoteTarget) || null;
  let devices = [];
  function renderComputers() {
    const other = otherPC();
    const list = other && !devices.some((d) => d.id === other.id) ? [other, ...devices] : devices;
    const sel = $('computer');
    const sig = JSON.stringify(list.map((d) => [d.id, d.name]));
    // Not rebuilt when nothing changed, so a list someone has open stays open.
    if (sel.dataset.sig !== sig) sel.innerHTML = '<option value="">This computer</option>' + list.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('');
    sel.dataset.sig = sig;
    sel.value = other ? other.id : '';
    // Only shown when there is another computer to pick, or one is picked.
    // An app signed in before computers could control each other is told to sign in once more (app_key_only).
    $('computer-pick').hidden = !list.length && !state.computersError;
    $('computer-pick').title = state.computersError && !other ? state.computersError : other ? `Tasks on ${other.name}, through exyle.ai. Pick This computer to come back.` : 'Pick another computer signed in to this account to see and run its tasks here.';
    $('app').classList.toggle('on-other', Boolean(other));
    $('open-folder').hidden = Boolean(other);
    renderControl();
    $('input').placeholder = placeholderNow();
  }
  // The message box's hint, in one place: the computer switcher and the task (renderThread) both set it.
  function placeholderNow() {
    const sid = state.current;
    const other = otherPC();
    if (swarmHolds(sid)) return SWARM_HOLD;
    if (sid && busySession(sid)) return 'Steer it: Exyle reads this at its next step…';
    if (swarmWanted(sid) && !swarmBlock()) return swarmReads() ? 'Ask something big. Swarm looks it up with several agents' : 'Say what you want done. Swarm splits it across agents';
    if (sid) return 'Ask a follow-up…';
    if (other) return `Ask Exyle on ${other.name}…`;
    return modeNow() === 'chat' ? 'Ask Exyle anything…' : 'Ask Exyle to work on a task…';
  }
  async function refreshComputers() {
    try {
      const r = await api.remoteDevices();
      devices = r.devices || [];
      state.computersError = r.code === 'app_key_only' ? r.error : '';
    } catch {
      devices = [];
    }
    renderComputers();
  }
  /** Shows this computer (id '') or another one; the same window, compose box, approvals and Stop. */
  async function switchComputer(id) {
    if ((otherPC() ? otherPC().id : '') === (id || '')) return;
    $('computer').disabled = true;
    try {
      const r = await api.remoteSelect(id || null);
      clearView();
      const s = r && r.settings ? r : await api.state();
      state.settings = s.settings;
      state.engine = s.engine;
      state.where = hasProject() ? 'project' : 'chat';
      $('title').textContent = state.where === 'chat' ? 'New chat' : 'New task';
      afterSwitch();
      if (ready()) await afterReady();
    } catch (e) {
      renderComputers();
      showError('composer-error', errorText(e));
    } finally {
      $('computer').disabled = false;
    }
  }
  function afterSwitch() {
    renderComputers();
    renderFolder();
    renderModel();
    renderMode();
    renderPlace();
    renderEngine();
    renderRemoteChip();
  }
  /** The agent (here or on the other computer) is ready: read its tasks, commands and open questions. */
  async function afterReady() {
    renderModel();
    await loadSessions();
    loadCommands();
    await loadTaskActivity();
    await loadSwarms();
    renderTasks();
    renderThread();
    refreshMe();
  }

  // Open questions belong to a chat or a project. Remember the owner even if a different task is open on reply.
  let answeredDuringRead = null;
  async function loadTaskActivity() {
    // Replies can arrive on the event stream before an older GET /permission finishes.
    const answered = new Set();
    answeredDuringRead = answered;
    const target = otherPC()?.id;
    const workspace = state.settings.workspace;
    await Promise.all((hasProject() ? ['chat', 'project'] : ['chat']).map(async (where) => {
      const [pending, status] = await Promise.all([
        engine('GET', '/permission', undefined, where).catch(() => null),
        engine('GET', '/session/status', undefined, where).catch(() => null),
      ]);
      if (answeredDuringRead !== answered || !ready() || otherPC()?.id !== target || workspace !== state.settings.workspace) return;
      for (const [sid, s] of Object.entries(status || {})) {
        // Hidden swarm agents have their own status UI. Their idle events never reach this window.
        if (!state.status.has(sid) && ['busy', 'retry'].includes(s?.type) && state.sessions.some((task) => task.id === sid)) state.status.set(sid, s.type);
      }
      if (!Array.isArray(pending)) return;
      for (const p of pending) {
        if (answered.has(p.id) || state.permissions.has(p.id)) continue;
        state.permissions.set(p.id, { ...p, where: state.sessions.find((s) => s.id === p.sessionID)?._where || where });
      }
    }));
    if (answeredDuringRead === answered) answeredDuringRead = null;
  }

  // ---------- sessions ----------
  async function loadSessions() {
    if (!ready()) return;
    const dir = hasProject() ? state.settings.workspace : '';
    let list;
    try {
      const tag = (where) => (l) => (l || []).map((x) => ({ ...x, _where: where }));
      const [chats, work] = await Promise.all([engine('GET', '/session', undefined, 'chat').then(tag('chat')), hasProject() ? engine('GET', '/session', undefined, 'project').then(tag('project')) : []]);
      list = [...chats, ...work];
    } catch (e) {
      if (ready()) showError('composer-error', errorText(e));
      return;
    }
    if (!ready()) return;
    state.sessions = (list || []).filter((s) => !s.parentID).sort((a, b) => b.time.updated - a.time.updated);
    // The project's tasks are kept for the sidebar, unless another folder was opened while they were read.
    projectTasksDir = dir && sameDir(dir, state.settings.workspace) ? dir : '';
    keepProjectTasks();
    renderTasks();
    openPendingTask();
    if (resumeSaved) resumeAfterUpdate().catch(() => {});
  }

  function dayGroup(ms) {
    const d = new Date(ms);
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    if (d >= start) return 'Today';
    if (d >= new Date(start.getTime() - 86400000)) return 'Yesterday';
    if (d >= new Date(start.getTime() - 6 * 86400000)) return 'This week';
    return 'Earlier';
  }

  const folderName = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || String(p || '');
  // The same folder as the system sees it (main/places.js sameDir, without following links): either slash, no
  // trailing slash, and no case on Windows and macOS.
  const dirKey = (p) => {
    const s = String(p || '').replace(/[\\/]+$/, '').replace(/\\/g, '/');
    return state.platform === 'linux' ? s : s.toLowerCase();
  };
  const sameDir = (a, b) => Boolean(a && b) && dirKey(a) === dirKey(b);

  // ---------- folded groups in the sidebar ----------
  // The chevron at the end of a folder's row (or of Chats) folds its tasks away, and the window remembers which
  // (localStorage). A folded group still shows how many tasks it holds, and whether one is working or waiting for an
  // approval. A search shows every match, folded or not.
  const FOLDED = 'exyle.foldedGroups';
  let folded = new Set();
  try {
    const saved = JSON.parse(localStorage.getItem(FOLDED) || '[]');
    if (Array.isArray(saved)) folded = new Set(saved.filter((k) => typeof k === 'string' && k.length < 2000).slice(-200));
  } catch {}
  const foldKey = (dir) => `folder:${dirKey(dir)}`;
  function setFolded(key, fold) {
    if (!key || fold === folded.has(key)) return;
    if (fold) folded.add(key);
    else folded.delete(key);
    try {
      localStorage.setItem(FOLDED, JSON.stringify([...folded]));
    } catch {}
  }
  // ---------- archived tasks ----------
  // The × on a task's row closes it: the task leaves the list and waits under Archived, at the end of the list,
  // where a click puts it back and the bin deletes it for good. The engine keeps no such mark, so the window does
  // (localStorage), with the title and place shown there.
  const ARCHIVED = 'exyle.archivedTasks';
  const SHOW_ARCHIVED = 'exyle.showArchived';
  const archived = new Map();
  try {
    const saved = JSON.parse(localStorage.getItem(ARCHIVED) || '{}');
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      for (const [id, a] of Object.entries(saved).slice(-500)) {
        if (/^ses_[\w-]+$/.test(id) && a && typeof a === 'object') {
          archived.set(id, { title: String(a.title || '').slice(0, 200), where: a.where === 'chat' ? 'chat' : 'project', dir: String(a.dir || ''), at: Number(a.at) || 0 });
        }
      }
    }
  } catch {}
  function saveArchived() {
    try {
      localStorage.setItem(ARCHIVED, JSON.stringify(Object.fromEntries(archived)));
    } catch {}
  }
  let renaming = null; // { sid, draft, fresh }: the task whose name is being changed in its row
  let redrawingTasks = false; // while the list is redrawn, the rename field leaving is not the person leaving it

  /** The chevron that folds a group: it points right when the group is folded, down when it is open. */
  const foldButton = (key, shut, what) =>
    `<button type="button" class="fold-btn" data-fold="${esc(key)}" aria-expanded="${!shut}" title="${shut ? 'Show' : 'Hide'} ${esc(what)}" aria-label="${shut ? 'Show' : 'Hide'} ${esc(what)}">${icon('chevron')}</button>`;
  /** What a folded group still says: a task working or waiting for approval, and how many tasks it holds. */
  function foldedNote(list) {
    const waiting = list.some((t) => [...state.permissions.values()].some((p) => p.sessionID === t.id));
    const busy = !waiting && list.some((t) => busySession(t.id) || loops.has(t.id));
    const n = list.length;
    const flag = waiting
      ? `<span class="fold-flag" title="A task here needs your approval">${icon('shield')}<span class="sr-only">Needs approval</span></span>`
      : busy ? '<span class="fold-flag" title="A task here is working"><span class="spinner" aria-hidden="true"></span><span class="sr-only">Working</span></span>' : '';
    return `${flag}${n ? `<span class="fold-count" title="${n} ${n === 1 ? 'task' : 'tasks'}">${n}<span class="sr-only"> ${n === 1 ? 'task' : 'tasks'}</span></span>` : ''}`;
  }

  // ---------- other projects' tasks, as last seen ----------
  // The engine works in one folder at a time, and asking it about another folder would start one there with its MCP
  // servers. So the window keeps each open project's newest tasks (localStorage) to list them under that folder's
  // name once another folder is open.
  const PROJECT_TASKS = 'exyle.projectTasks';
  const KEPT_PER_PROJECT = 10;
  let projectTasks = {};
  try {
    const saved = JSON.parse(localStorage.getItem(PROJECT_TASKS) || '{}');
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) projectTasks = saved;
  } catch {}
  let projectTasksDir = ''; // the open project whose tasks state.sessions holds, once loadSessions has read them
  /** Keeps the open project's newest tasks, and forgets folders that are no longer on the list of projects. */
  function keepProjectTasks() {
    const dir = state.settings.workspace;
    if (otherPC() || !dir || !sameDir(dir, projectTasksDir)) return;
    const known = state.settings.projects || [];
    const next = {};
    for (const [p, list] of Object.entries(projectTasks)) if (!sameDir(p, dir) && known.some((k) => sameDir(k, p))) next[p] = list;
    next[dir] = state.sessions.filter((s) => s._where === 'project').slice(0, KEPT_PER_PROJECT)
      .map((s) => ({ id: s.id, title: String(s.title || '').slice(0, 200), updated: (s.time && s.time.updated) || 0 }));
    const text = JSON.stringify(next);
    if (text === JSON.stringify(projectTasks)) return;
    projectTasks = next;
    try {
      localStorage.setItem(PROJECT_TASKS, text);
    } catch {}
  }
  function keptTasks(dir) {
    const key = Object.keys(projectTasks).find((p) => sameDir(p, dir));
    const list = key ? projectTasks[key] : null;
    return Array.isArray(list) ? list.filter((t) => t && /^ses_[\w-]+$/.test(t.id)) : [];
  }

  // Only the current engine can report live state. Never report cached folder history as running.
  let activeOnly = false;
  function activeTasks() {
    const pending = new Set([...state.permissions.values()].map(p => p.sessionID));
    const running = [];
    const waiting = [];
    for (const s of state.sessions) {
      const swarm = swarmLive(s.id);
      if (pending.has(s.id) || swarm?.waiting || swarm?.phase === 'review') waiting.push(s);
      else if (busySession(s.id) || loops.has(s.id) || swarm || swarmStarting.has(s.id)) running.push(s);
    }
    const count = waiting.length + running.length;
    if (!count) activeOnly = false;
    const filter = $('active-filter');
    filter.hidden = !count;
    filter.setAttribute('aria-pressed', String(activeOnly));
    filter.title = activeOnly ? 'Show all tasks' : 'Show active tasks on this computer';
    $('active-count').textContent = count + ' active';
    $('waiting-count').textContent = waiting.length ? waiting.length + ' waiting' : '';
    return { waiting, running };
  }

  const actions = [
    ['new-task', 'New chat', 'plus'],
    ['open-folder', 'Open folder', 'folder'],
    ['term-toggle', 'Terminal', 'terminal'],
    ['toggle-panel', 'System monitor', 'pulse'],
    ['open-settings', 'Settings', 'settings'],
  ];

  function searchActions(has) {
    const html = [];
    const results = actions.filter(([id, label]) => has(label) && $(id) && !$(id).disabled && !$(id).hidden);
    const tabs = [...document.querySelectorAll('#settings [role=tab]')].filter(tab => {
      const panel = $(tab.getAttribute('aria-controls'));
      return has(tab.textContent) || [...panel.querySelectorAll('h3,legend')].some(el => has(el.textContent));
    });
    const commands = [{ name: 'skills' }, ...state.commandList.filter(c => c.name !== 'skills')]
      .filter(c => has('/' + c.name)).slice(0, 5);
    const row = (type, id, label, glyph) =>
      `<button type="button" class="task-btn result" data-${type}="${esc(id)}">${icon(glyph)}<span class="task-title">${esc(label)}</span></button>`;
    if (results.length) html.push('<div class="side-label side-section">Actions</div>',
      ...results.map(([id, label, glyph]) => row('action', id, label, glyph)));
    if (tabs.length) html.push('<div class="side-label side-section">Settings</div>',
      ...tabs.map(tab => row('setting', tab.id, tab.textContent.trim(), 'settings')));
    if (commands.length) html.push('<div class="side-label side-section">Commands</div>',
      ...commands.map(c => row('command', c.name, '/' + c.name, 'terminal')));
    return html;
  }

  /**
   * The sidebar, by folder: Projects first (the open one with its tasks, live; then the folders opened before, each
   * with its newest tasks as last seen there), then plain chats by day. A search looks through every group.
   */
  function renderTasks() {
    renderControl();
    const box = $('tasks');
    const q = state.search.trim().toLowerCase();
    const has = (text) => String(text || '').toLowerCase().includes(q);
    const match = (s) => !q || has(s.title);
    const activeNow = activeTasks();
    const open = hasProject() ? state.settings.workspace : '';
    const others = ((state.settings && state.settings.projects) || []).filter((p) => !sameDir(p, open)).slice(0, 6);
    const groups = [];
    if (open) {
      const named = q && has(folderName(open));
      const work = state.sessions.filter((s) => s._where === 'project' && !archived.has(s.id) && (named || match(s)));
      if (!q || named || work.length) {
        const key = foldKey(open);
        const shut = !q && folded.has(key);
        groups.push(`<div class="proj open${shut ? ' folded' : ''}" role="group" aria-label="${esc(folderName(open))}, the open folder">
          <div class="proj-row"><div class="proj-head side-project" title="${esc(open)}">${icon('folder')}<span class="proj-name">${esc(folderName(open))}</span>${shut ? foldedNote(work) : ''}
            <span class="proj-actions"><button type="button" class="icon-btn" data-new-in="project" title="New task in this folder" aria-label="New task in this folder">${icon('plus')}</button><button type="button" class="icon-btn" data-close-project title="Close the folder" aria-label="Close the folder">${icon('close')}</button></span>
          </div>${q ? '<span class="fold-btn" aria-hidden="true"></span>' : foldButton(key, shut, `the tasks in ${folderName(open)}`)}</div>
          ${shut ? '' : taskList(work, false) || '<p class="dim small pad">No tasks in this folder yet.</p>'}
        </div>`);
      }
    }
    for (const p of others) {
      const named = q && has(folderName(p));
      const kept = otherPC() ? [] : keptTasks(p).filter((t) => !archived.has(t.id) && (named || match(t)));
      if (q && !named && !kept.length) continue;
      const shown = kept.slice(0, q ? KEPT_PER_PROJECT : 4);
      const key = foldKey(p);
      const shut = !q && shown.length > 0 && folded.has(key);
      groups.push(`<div class="proj${shut ? ' folded' : ''}" role="group" aria-label="${esc(folderName(p))}">
        <div class="proj-row"><button type="button" class="proj-head" data-project="${esc(p)}" title="${esc(p)}&#10;Click to open this folder">${icon('folder')}<span class="proj-name">${esc(folderName(p))}</span>${shut ? foldedNote(shown) : ''}</button>${q || !shown.length ? '<span class="fold-btn" aria-hidden="true"></span>' : foldButton(key, shut, `the tasks in ${folderName(p)}`)}</div>
        ${shut ? '' : keptList(p, shown)}
      </div>`);
    }
    const chats = state.sessions.filter((s) => s._where === 'chat' && !archived.has(s.id) && match(s));
    const html = q ? searchActions(has) : [];
    if (groups.length) html.push('<div class="side-label side-section">Projects</div>', ...groups);
    if (chats.length || !q) {
      // Chats fold only below folders; with no folders on the list they are all there is.
      const shut = groups.length > 0 && !q && folded.has('chats');
      if (groups.length && q) html.push('<div class="side-label side-section">Chats</div>');
      else if (groups.length) {
        html.push(`<button type="button" class="side-label side-section fold-head" data-fold="chats" aria-expanded="${!shut}" title="${shut ? 'Show' : 'Hide'} your chats"><span>Chats</span>${shut ? foldedNote(chats) : ''}${icon('chevron')}</button>`);
      }
      if (!shut) html.push(taskList(chats, true) || '<p class="dim small pad">Your chats will appear here.</p>');
    }
    const shelved = [...archived.entries()].filter(([, a]) => !q || has(a.title)).sort((a, b) => b[1].at - a[1].at);
    if (shelved.length) {
      const shown = Boolean(q) || localStorage.getItem(SHOW_ARCHIVED) === '1';
      html.push(`<button type="button" class="side-label side-section fold-head" data-show-archived aria-expanded="${shown}" title="${shown ? 'Hide' : 'Show'} archived tasks"${q ? ' disabled' : ''}><span>Archived</span><span class="fold-count" title="${shelved.length} archived">${shelved.length}</span>${icon('chevron')}</button>`);
      if (shown) html.push(`<ul class="task-list archived-list">${shelved.map(([id, a]) => archivedRow(id, a)).join('')}</ul>`);
    }
    if (activeOnly) {
      html.length = 0;
      for (const [label, list] of [['Needs review', activeNow.waiting], ['Running', activeNow.running]]) {
        const hits = list.filter(match);
        if (hits.length) html.push(`<div class="side-label side-section">${label}</div>`, taskList(hits, false));
      }
    }
    if (q && !html.length) html.push('<p class="dim small pad">No matches. Try another search.</p>');
    // Keyboard focus stays on the same row or button across the redraw.
    const active = document.activeElement;
    const held = box.contains(active) && ['session', 'keptSession', 'project', 'newIn', 'closeProject', 'fold', 'showArchived', 'unarchive', 'action', 'setting', 'command'].find((k) => k in active.dataset);
    const value = held && active.dataset[held];
    // A name being typed survives the redraw: its text, the cursor and the focus.
    const typing = box.querySelector('[data-rename-input]');
    const caret = typing && active === typing ? [typing.selectionStart, typing.selectionEnd] : null;
    redrawingTasks = true;
    box.innerHTML = html.join('');
    redrawingTasks = false;
    if (renaming) {
      const input = box.querySelector(`[data-rename-input="${CSS.escape(renaming.sid)}"]`);
      if (!input) renaming = null; // its row is not shown any more (folded, searched away, deleted)
      else {
        input.value = renaming.draft;
        if (renaming.fresh || caret) {
          input.focus({ preventScroll: true });
          if (renaming.fresh) input.select();
          else input.setSelectionRange(caret[0], caret[1]);
          renaming.fresh = false;
          return;
        }
      }
    }
    if (held) {
      const attr = held.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
      box.querySelector(`[data-${attr}${value ? `="${CSS.escape(value)}"` : ''}]`)?.focus({ preventScroll: true });
    }
  }

  /** Tasks of a folder that is not open: no live status (the engine is not there); a click opens the folder first. */
  function keptList(dir, list) {
    if (!list.length) return '';
    return `<ul class="task-list">${list.map((t) => {
      const title = esc(t.title || 'Untitled');
      return `<li class="task"><button type="button" class="task-btn kept" data-kept-session="${esc(t.id)}" data-kept-project="${esc(dir)}" title="${title}${t.updated ? ` (${ago(t.updated)})` : ''}&#10;Opens the folder ${esc(folderName(dir))} first">${icon('chat')}<span class="task-title">${title}</span></button><span class="task-actions"><button type="button" class="icon-btn" tabindex="-1" data-archive-kept="${esc(t.id)}" data-archive-dir="${esc(dir)}" title="Close: it moves to Archived" aria-label="Close ${title}">${icon('close')}</button></span></li>`;
    }).join('')}</ul>`;
  }

  /** A row under Archived: a click puts the task back in the list (and opens it, if it is here); the bin deletes it. */
  function archivedRow(id, a) {
    const title = esc(a.title || 'Untitled');
    const here = a.where === 'chat' || (hasProject() && sameDir(a.dir, state.settings.workspace));
    const place = a.where === 'chat' ? 'Chats' : folderName(a.dir) || 'a folder';
    return `<li class="task archived"><button type="button" class="task-btn" data-unarchive="${esc(id)}" title="${title}&#10;${esc(place)}${a.at ? `, archived ${ago(a.at)}` : ''}&#10;Click to put it back in the list">${icon('chat')}<span class="task-title">${title}</span></button><span class="task-actions"><button type="button" class="icon-btn" data-delete="${esc(id)}"${here ? '' : ' disabled'} title="${here ? 'Delete for good' : `Open the folder ${esc(place)} to delete it`}" aria-label="Delete ${title} for good">${icon('trash')}</button></span></li>`;
  }

  function startRename(sid) {
    const s = state.sessions.find((x) => x.id === sid);
    if (!s || s.linked || archived.has(sid)) return;
    renaming = { sid, draft: String(s.title || ''), fresh: true };
    renderTasks();
  }
  /** Ends the rename in the row: saved (Enter, or leaving the field) or not (Esc); Enter and Esc keep the focus. */
  async function finishRename(save, refocus = false) {
    const r = renaming;
    if (!r) return;
    renaming = null;
    const s = state.sessions.find((x) => x.id === r.sid);
    const title = r.draft.replace(/\s+/g, ' ').trim().slice(0, 200);
    const before = s ? s.title : '';
    const changed = save && s && title && title !== before;
    if (changed) {
      s.title = title; // shown at once; the engine's session.updated confirms it
      if (r.sid === state.current) $('title').textContent = title;
    }
    renderTasks();
    const row = refocus && $('tasks').querySelector(`[data-session="${CSS.escape(r.sid)}"]`);
    if (row) row.focus({ preventScroll: true });
    if (!changed) return;
    try {
      await engine('PATCH', `/session/${r.sid}`, { title });
      keepProjectTasks();
    } catch (e) {
      const now = state.sessions.find((x) => x.id === r.sid);
      if (now && now.title === title) now.title = before;
      if (r.sid === state.current) $('title').textContent = before || 'Task';
      renderTasks();
      sideNote(`The name could not be changed: ${errorText(e)}`);
    }
  }

  /** Close: the task leaves the list for Archived. One still working is stopped first, after a question. */
  async function archiveTask(sid) {
    const s = state.sessions.find((x) => x.id === sid);
    if (!s || archived.has(sid)) return;
    const waiting = [...state.permissions.values()].some((p) => p.sessionID === sid);
    if (busySession(sid) || loops.has(sid) || waiting) {
      const yes = await confirmBox({
        title: 'Stop this task and close it?',
        text: `“${s.title || 'Untitled'}” is still working. Closing it stops it first; you can open it again from Archived.`,
        yes: 'Stop and close',
      });
      if (!yes) return;
      try {
        await stopTask(sid);
      } catch (error) {
        return sideNote(`Couldn't stop this task. ${errorText(error)}`);
      }
    }
    stopLoop(sid);
    if (renaming && renaming.sid === sid) renaming = null;
    const wasOpen = state.current === sid;
    archived.set(sid, { title: String(s.title || '').slice(0, 200), where: s._where === 'chat' ? 'chat' : 'project', dir: s._where === 'chat' ? '' : String(state.settings.workspace || ''), at: Date.now() });
    saveArchived();
    if (wasOpen) newTask(s._where === 'chat' ? 'chat' : 'project');
    renderTasks();
    sideNote(`Closed “${s.title || 'Untitled'}”. It is under Archived.`, () => unarchive(sid, wasOpen));
  }
  /** Close a task of a folder that is not open: it leaves that folder's list for Archived. */
  function archiveKept(sid, dir) {
    const t = keptTasks(dir).find((k) => k.id === sid);
    if (!t || archived.has(sid)) return;
    archived.set(sid, { title: String(t.title || '').slice(0, 200), where: 'project', dir: String(dir || ''), at: Date.now() });
    saveArchived();
    renderTasks();
    sideNote(`Closed “${t.title || 'Untitled'}”. It is under Archived.`, () => unarchive(sid, false));
  }
  /** Back in the list; opened too when asked and it belongs here (a chat, or a task of the open folder). */
  function unarchive(sid, open) {
    const a = archived.get(sid);
    if (!a) return;
    archived.delete(sid);
    saveArchived();
    renderTasks();
    const here = a.where === 'chat' || (hasProject() && sameDir(a.dir, state.settings.workspace));
    if (open && here && state.sessions.some((s) => s.id === sid)) openSession(sid);
  }
  /** Delete for good, after a question: the task and its messages. Files it changed stay as they are. */
  async function deleteTask(sid) {
    const a = archived.get(sid);
    if (!a) return;
    const yes = await confirmBox({
      title: 'Delete this task for good?',
      text: `“${a.title || 'Untitled'}” and its messages are removed from this computer, and this cannot be undone. Files the task changed stay as they are.`,
      yes: 'Delete',
      danger: true,
    });
    if (!yes) return;
    try {
      await engine('DELETE', `/session/${sid}`, undefined, a.where);
    } catch (e) {
      if (!/not found|404/i.test(errorText(e))) {
        sideNote(`The task could not be deleted: ${errorText(e)}`);
        return;
      }
    }
    archived.delete(sid);
    saveArchived();
    state.sessions = state.sessions.filter((s) => s.id !== sid);
    if (a.where === 'project') keepProjectTasks();
    renderTasks();
    sideNote(`Deleted “${a.title || 'Untitled'}”.`);
  }

  /** A question with two answers, in the app's own dialog. Resolves true for yes. */
  function confirmBox({ title, text, yes = 'OK', danger = false }) {
    const box = $('confirm-box');
    $('confirm-title').textContent = title;
    $('confirm-text').textContent = text;
    $('confirm-yes').textContent = yes;
    $('confirm-yes').classList.toggle('danger', danger);
    $('confirm-yes').classList.toggle('primary', !danger);
    box.returnValue = '';
    box.showModal();
    (danger ? $('confirm-no') : $('confirm-yes')).focus();
    return new Promise((resolve) => box.addEventListener('close', () => resolve(box.returnValue === 'yes'), { once: true }));
  }

  async function restoreTurn(sid, messageID) {
    const undo = messageID !== null;
    const action = undo ? 'Undo' : 'Redo';
    if (whereOf(sid) !== 'project' || busySession(sid)) throw new Error('Wait for the project task to finish.');
    const preview = await api.previewCheckpoint(sid, messageID);
    if (state.current !== sid) return;
    showError('composer-error', '');
    const box = $('restore-box');
    const files = preview.files;
    $('restore-title').textContent = action + ' changes?';
    $('restore-scope').textContent = undo
      ? 'Undo this message and all later turns. Restore the folder to its state just before this message.'
      : 'Restore this folder to its state before Undo.';
    $('restore-folder').textContent = preview.folder;
    $('restore-warning').hidden = !files.length;
    $('restore-count').textContent = files.length
      ? `${files.length} ${files.length === 1 ? 'file' : 'files'} will change`
      : 'Only the conversation will change. No files will change.';
    $('restore-files').hidden = !files.length;
    $('restore-files').innerHTML = files.map(f => `<li><span class="${esc(f.action)}">${esc({ add: 'Add', modify: 'Modify', delete: 'Delete' }[f.action])}</span><code dir="ltr">${esc(f.path)}</code></li>`).join('');
    $('restore-files').scrollTop = 0;
    $('restore-apply').textContent = action;
    box.returnValue = '';
    box.showModal();
    $('restore-cancel').focus();
    await new Promise(resolve => box.addEventListener('close', resolve, { once: true }));
    if (box.returnValue !== 'yes' || state.current !== sid || busySession(sid)) return;
    const body = { previewToken: preview.token };
    if (undo) body.messageID = messageID;
    await engine('POST', `/session/${sid}/${undo ? 'revert' : 'unrevert'}`, body, 'project');
    state.errors.delete(sid);
    await refreshSession(sid);
  }

  /** A short note under the tasks list, with Undo when there is something to undo. */
  let sideNoteTimer = 0;
  let sideNoteUndo = null;
  function sideNote(text, undo) {
    $('side-note-text').textContent = text;
    sideNoteUndo = undo || null;
    $('side-note-undo').hidden = !undo;
    $('side-note').hidden = false;
    clearTimeout(sideNoteTimer);
    sideNoteTimer = setTimeout(() => {
      $('side-note').hidden = true;
      sideNoteUndo = null;
    }, undo ? 9000 : 6000);
  }

  // A task picked under another folder: that folder opens (the agent restarts in it), then the task, once the
  // folder's tasks are read. If it is gone by then, the folder is shown.
  let pendingTask = null;
  async function openProjectTask(dir, sid) {
    pendingTask = { dir, sid };
    if (!sameDir(dir, state.settings.workspace)) await switchProject(dir);
    if (!pendingTask || pendingTask.sid !== sid) return; // something else was picked meanwhile
    if (!sameDir(dir, state.settings.workspace)) pendingTask = null; // the folder could not be opened
    else openPendingTask();
  }
  function openPendingTask() {
    const p = pendingTask;
    if (!p || !ready() || !sameDir(p.dir, state.settings.workspace) || !sameDir(p.dir, projectTasksDir)) return;
    pendingTask = null;
    if (state.sessions.some((s) => s.id === p.sid && s._where === 'project')) openSession(p.sid);
  }

  function taskList(list, byDay) {
    if (!list.length) return '';
    const html = [];
    let group = '';
    if (!byDay) html.push('<ul class="task-list">');
    for (const s of list) {
      const g = dayGroup(s.time.updated);
      if (byDay && g !== group) {
        if (group) html.push('</ul>');
        html.push(`<div class="side-label">${g}</div><ul class="task-list">`);
        group = g;
      }
      const sw = swarmLive(s.id);
      const busy = busySession(s.id) || loops.has(s.id) || Boolean(sw);
      const waiting = [...state.permissions.values()].some((p) => p.sessionID === s.id) || Boolean(sw && (sw.waiting || sw.phase === 'review'));
      const title = esc(s.title || 'Untitled');
      if (renaming && renaming.sid === s.id) {
        html.push(`<li class="task renaming${s.id === state.current ? ' active' : ''}"><label class="task-rename">${icon('edit')}<input data-rename-input="${esc(s.id)}" value="${esc(renaming.draft)}" maxlength="200" spellcheck="false" aria-label="New name for this task (Enter saves, Esc cancels)"></label></li>`);
        continue;
      }
      html.push(`<li class="task${s.id === state.current ? ' active' : ''}">
        <button type="button" class="task-btn" data-session="${esc(s.id)}" aria-current="${s.id === state.current}" aria-keyshortcuts="F2 Delete" title="${title} (${ago(s.time.updated)})&#10;Double-click or F2 to rename, Delete to close">
          ${busy && !waiting ? '<span class="spinner" aria-hidden="true"></span>' : icon(waiting ? 'shield' : 'chat')}
          <span class="task-title">${title}</span>${s.linked ? `<span class="lk-tag" title="${esc(s.linked.label)}">${esc(s.linked.label.split(' · ')[0])}</span>` : ''}
          ${waiting ? '<span class="task-meta">Needs approval</span>' : busy ? '<span class="sr-only">Working</span>' : ''}
        </button><span class="task-actions">${s.linked ? '' : `<button type="button" class="icon-btn" tabindex="-1" data-rename="${esc(s.id)}" title="Rename (F2)" aria-label="Rename ${title}">${icon('edit')}</button>`}<button type="button" class="icon-btn" tabindex="-1" data-archive="${esc(s.id)}" title="Close (Delete): it moves to Archived" aria-label="Close ${title}">${icon('close')}</button></span></li>`);
    }
    html.push('</ul>');
    return html.join('');
  }

  function switchTask(sid) {
    if (state.current === sid) return;
    const input = $('input');
    if (input.value || state.attachments.length) {
      state.drafts.set(state.current, { text: input.value, files: state.attachments });
    }
    state.current = sid;
    closeSwarmView();
    const draft = state.drafts.get(sid);
    state.drafts.delete(sid);
    state.attachments = draft?.files || [];
    input.value = draft?.text || '';
    input.dispatchEvent(new Event('input'));
    renderAttachments();
    showError('composer-error', '');
  }

  async function openSession(sid) {
    if (state.creating) return;
    const changing = sid !== state.current;
    switchTask(sid);
    const s = state.sessions.find((x) => x.id === sid);
    $('title').textContent = (s && s.title) || 'Task';
    renderTasks();
    renderPlace();
    loadVoice(sid);
    if (!msgsFor(sid).size) {
      renderThread();
      try {
        const list = await engine('GET', `/session/${sid}/message`);
        if (!ready()) return;
        for (const m of list || []) {
          const entry = upsertMessage(sid, m.info);
          for (const p of m.parts || []) entry.parts.set(p.id, p);
        }
      } catch (e) {
        if (sid === state.current) showError('composer-error', errorText(e));
        return;
      }
    }
    if (sid !== state.current) return;
    renderThread();
    $('thread').scrollTop = $('thread').scrollHeight;
    if (changing && !document.documentElement.classList.contains('still')) {
      $('thread').animate([{ opacity: .65, transform: 'translateY(5px)' }, { opacity: 1, transform: 'none' }],
        { duration: 165, easing: 'cubic-bezier(.2,.8,.2,1)' });
    }
    loadTurnFiles(sid);
  }

  /** Asks the app which files each turn changed, then redraws the Undo rows. */
  async function loadTurnFiles(sid) {
    const turns = [...msgsFor(sid).values()].filter((m) => m.info.role === 'user').map((m) => ({ id: m.info.id, created: m.info.time.created }));
    if (!turns.length || !api.turnChanges) return;
    try {
      state.turnFiles.set(sid, (await api.turnChanges(sid, turns)) || {});
    } catch {
      return;
    }
    if (sid === state.current) renderThread();
  }

  /** Re-read one session's info (after undo / redo the engine updates its revert marker). */
  async function refreshSession(sid) {
    try {
      const info = await engine('GET', `/session/${sid}`);
      const i = state.sessions.findIndex((x) => x.id === sid);
      if (i >= 0) state.sessions[i] = info;
    } catch {}
    renderThread();
    loadTurnFiles(sid);
  }

  /** A new chat (no folder), or a new task in the open project. */
  function newTask(where = placeNow()) {
    if (state.creating) return;
    switchTask(null);
    swarmNew = false;
    state.where = where === 'project' && hasProject() ? 'project' : 'chat';
    showError('composer-error', '');
    $('title').textContent = state.where === 'chat' ? 'New chat' : 'New task';
    renderTasks();
    renderPlace();
    renderThread();
    $('input').focus();
  }

  /** What the composer offers in this place: a chat has no folder and only talks (with pictures and voice). */
  function renderPlace() {
    const chat = placeNow() === 'chat';
    showTaskTools(!chat || swarmWanted(state.current) || controlNow() === 'off');
    $('mode').value = modeNow();
    $('app').classList.toggle('in-chat', chat);
    $('mode-chip').hidden = chat;
    // The title bar names the folder before the task's title; a chat has no folder, so only its title.
    $('folder').hidden = chat;
    document.querySelector('.crumbs > svg').toggleAttribute('hidden', chat);
    // Voice is off for now, so
    // its button and its starter stay hidden. VOICE_ON brings both back.
    $('talk').hidden = !VOICE_ON || (!chat && modeNow() !== 'chat');
    document.querySelectorAll('.starter').forEach((b) => (b.hidden = (b.dataset.voice && !VOICE_ON) || (b.dataset.place || 'project') !== (chat ? 'chat' : 'project')));
    $('empty-title').textContent = chat ? 'What’s on your mind?' : 'What should we work on?';
  }

  function showTaskTools(open) {
    $('task-tools').hidden = !open;
    $('task-options').setAttribute('aria-expanded', String(open));
  }

  // ---------- thread ----------
  const isMedia = (p) => p.type === 'tool' && /^media_(create_image|make_video)$/.test(p.tool || '');
  const toolIcon = (tool) => {
    if (browserTool(tool) || ['webfetch', 'search_web'].includes(tool)) return 'globe';
    if (['edit', 'write', 'apply_patch'].includes(tool)) return 'edit';
    if (['glob', 'grep', 'websearch'].includes(tool)) return 'search';
    return tool === 'read' ? 'file' : 'terminal';
  };

  function duration(time) {
    const ms = time?.end - time?.start;
    if (!(ms >= 0)) return '';
    if (ms < 1000) return `${ms} ms`;
    return `${Number((ms / 1000).toFixed(1))} s`;
  }

  /**
   * How a part's text is drawn (markdown.js): the person's own words as typed; thinking without cards; an answer
   * with source chips and cards, where a card still being written shows "Getting the forecast…" until the answer
   * is done (the part says it ended, its message is over, or its task is no longer running). An answer stopped
   * half way through a card stays as it was left while a later one runs.
   */
  function mdOptions(p) {
    if (p.type === 'reasoning') return { cards: false };
    const m = state.messages.get(p.sessionID)?.get(p.messageID);
    if (m && m.info.role === 'user') return { cards: false, chips: false };
    return { done: Boolean(p.time && p.time.end) || Boolean(m && answerOver(m)) || !busySession(p.sessionID) };
  }
  /** An answer (assistant message) that is over: it has ended, or failed or was stopped. */
  const answerOver = (m) => Boolean(m.info.error || (m.info.time && m.info.time.completed));

  function partHtml(p) {
    if (p.type === 'text') return p.synthetic ? '' : `<div class="md" data-stream="text-${esc(p.id)}">${window.renderMarkdown(p.text || '', mdOptions(p))}</div>`;
    if (p.type === 'file') return `<div class="att-line"><span class="att"><span>${esc(p.filename || 'file')}</span></span></div>`;
    if (p.type === 'reasoning') {
      const t = (p.text || '').trim();
      return t ? `<details class="thinking" data-key="think-${esc(p.id)}">
        <summary>${icon('think')}Thinking <span>${duration(p.time)}</span>${icon('chevron')}</summary>
        <div class="md dim" data-stream="reasoning-${esc(p.id)}">${window.renderMarkdown(t, mdOptions(p))}</div></details>` : '';
    }
    if (isMedia(p)) return mediaHtml(p);
    if (p.type === 'tool') {
      const st = p.state || {};
      const input = st.input || {};
      const what = input.filePath || input.path || input.command || input.pattern || input.url || input.query || input.element || input.text || input.key || input.description || '';
      // A step that waits for an approval card says so; one the person turned down is not shown as failed.
      const waiting = p.callID && [...state.permissions.values()].some((q) => q.sessionID === p.sessionID && q.tool?.callID === p.callID);
      const declined = st.status === 'error' && /^The user rejected permission\b/i.test(String(st.error));
      const status = declined ? 'declined' : waiting ? 'pending' : st.status || 'pending';
      const out = st.status === 'error' ? st.error : st.output;
      const label = status === 'completed'
        ? `${duration(st.time)}${icon('check')}<span class="sr-only">Done</span>`
        : esc(statusLabel(status));
      const head = `${icon(toolIcon(p.tool))}<span class="tool-name">${esc(toolLabel(p.tool, status))}</span>
        <span class="tool-what" title="${esc(what)}">${esc(inFolder(what))}</span><span class="tool-status">${label}</span>`;
      const detail = [what, out].filter(Boolean).map((value) => {
        const text = String(value);
        return text.length > 8000 ? text.slice(0, 8000) + '\n… (truncated)' : text;
      }).join('\n\n');
      if (!detail) return `<div class="tool ${esc(status)}"><div class="tool-head">${head}</div></div>`;
      return `<details class="tool ${esc(status)}" data-key="tool-${esc(p.id)}">
        <summary class="tool-head">${head}${icon('chevron')}</summary>
        <div class="tool-out"><pre tabindex="0">${esc(detail)}</pre></div>
      </details>`;
    }
    return '';
  }

  /** A picture or video the media tools made: shown in the conversation, with Save and Open (main/media-ipc.js). */
  const MEDIA_MARK = 'exyle-media:';
  const MEDIA_NAME = /^(img|vid)-[\w-]{6,80}\.(png|jpe?g|webp|mp4)$/;
  function mediaHtml(p) {
    const st = p.state || {};
    const video = p.tool === 'media_make_video';
    if (st.status === 'error') return `<div class="media-card failed"><span class="media-note">${esc(String(st.error || 'That did not work.').slice(0, 400))}</span></div>`;
    if (st.status !== 'completed') {
      return `<div class="media-card waiting"><span class="spinner" aria-hidden="true"></span><span class="media-note">${video ? 'Making the video… this takes a few minutes.' : 'Making the picture…'}</span></div>`;
    }
    const names = String(st.output || '').split('\n').map((l) => l.trim()).filter((l) => l.startsWith(MEDIA_MARK)).map((l) => l.slice(MEDIA_MARK.length).trim()).filter((n) => MEDIA_NAME.test(n));
    if (!names.length) return `<div class="media-card failed"><span class="media-note">${esc(String(st.output || '').slice(0, 400))}</span></div>`;
    return names.map((n) => mediaFigure(n, st.input && st.input.prompt)).join('');
  }
  /** One picture or video in the conversation, with Save, Open and Show in folder. */
  function mediaFigure(n, alt) {
    const src = `exyle-media://file/${encodeURIComponent(n)}`;
    const media = n.endsWith('.mp4') ? `<video src="${src}" controls loop playsinline preload="metadata"></video>` : `<img src="${src}" alt="${esc(alt || 'Picture made by exyle')}" loading="lazy" />`;
    return `<figure class="media-card" data-media="${esc(n)}">${media}<figcaption><span class="dim small">${n.endsWith('.mp4') ? 'Video' : 'Picture'} made by exyle</span><span class="grow"></span><button type="button" class="btn ghost small" data-media-do="save">Save…</button><button type="button" class="btn ghost small" data-media-do="open">Open</button><button type="button" class="btn ghost small" data-media-do="show">Show in folder</button></figcaption></figure>`;
  }

  const BROWSER_LABELS = {
    navigate: 'Opened page', navigate_back: 'Went back', snapshot: 'Read the page', find: 'Searched the page', take_screenshot: 'Took a screenshot',
    click: 'Clicked', type: 'Typed', fill_form: 'Filled in a form', select_option: 'Picked an option', press_key: 'Pressed a key', hover: 'Hovered',
    drag: 'Dragged', drop: 'Dropped files', file_upload: 'Uploaded files', handle_dialog: 'Answered a dialog', evaluate: 'Ran a page script',
    tabs: 'Tabs', wait_for: 'Waited', close: 'Closed the browser', resize: 'Resized the browser', console_messages: 'Read console', network_requests: 'Read network log', network_request: 'Read a request', emulate_media: 'Changed page display',
  };
  const browserTool = (t) => (String(t || '').match(/^web_browser_(.+)$/) || [])[1];
  const computerTool = (t) => (String(t || '').match(/^computer_(.+)$/) || [])[1];
  const COMPUTER_LABELS = {
    snapshot: 'Read the desktop', list_windows: 'Listed app windows', click: 'Clicked an app', type_text: 'Typed into an app',
    press_key: 'Pressed keys in an app', scroll: 'Scrolled an app', launch: 'Opened an app',
  };
  const toolLabel = (t, status = 'completed') => {
    const b = browserTool(t);
    const c = computerTool(t);
    if (status !== 'completed') {
      // Not yet done, or turned down: never say it happened.
      if (b) return `Browser: ${b.replace(/_/g, ' ')}`;
      if (c) return `Computer: ${c.replace(/_/g, ' ')}`;
      return { write: 'Write file', edit: 'Edit file', read: 'Read file', bash: 'Run command', glob: 'Find files', grep: 'Search', webfetch: 'Fetch page', search_web: 'Search the web', websearch: 'Search the web', todowrite: 'Update plan', task: 'Helper agent', question: 'Question' }[t] || t;
    }
    if (b) return `Browser: ${BROWSER_LABELS[b] || b.replace(/_/g, ' ')}`;
    if (c) return `Computer: ${COMPUTER_LABELS[c] || c.replace(/_/g, ' ')}`;
    return { write: 'Wrote file', edit: 'Edited file', read: 'Read', bash: 'Ran command', glob: 'Looked for files', grep: 'Searched', webfetch: 'Fetched page', search_web: 'Searched the web', websearch: 'Searched the web', todowrite: 'Updated plan', task: 'Helper agent', question: 'Asked you' }[t] || t;
  };

  /** The input of the tool call a permission request is about (browser requests carry no details of their own). */
  function callInput(p) {
    const call = p.tool && p.tool.callID;
    if (!call) return {};
    for (const m of msgsFor(p.sessionID).values()) for (const part of m.parts.values()) if (part.callID === call) return (part.state && part.state.input) || {};
    return {};
  }

  function browserAsk(b, input) {
    const q = (x) => `“${String(x || 'something').slice(0, 120)}”`;
    const lines = [];
    let title;
    switch (b) {
      case 'navigate': title = 'Exyle wants to open a web page'; lines.push(input.url); break;
      case 'click': title = `Exyle wants to click ${q(input.element)}`; break;
      case 'type': title = `Exyle wants to type into ${q(input.element)}`; lines.push(input.text); if (input.submit) lines.push('(and press Enter)'); break;
      case 'fill_form': title = 'Exyle wants to fill in a form'; for (const f of input.fields || []) lines.push(`${f.name}: ${f.value}`); break;
      case 'select_option': title = `Exyle wants to pick an option in ${q(input.element)}`; lines.push([].concat(input.values || []).join(', ')); break;
      case 'press_key': title = `Exyle wants to press ${q(input.key)}`; break;
      case 'file_upload': title = 'Exyle wants to upload files to the page'; for (const f of input.paths || []) lines.push(f); break;
      case 'drop': title = 'Exyle wants to drop files onto the page'; for (const f of input.paths || []) lines.push(f); break;
      case 'drag': title = `Exyle wants to drag ${q(input.startElement)} to ${q(input.endElement)}`; break;
      case 'handle_dialog': title = `Exyle wants to ${input.accept ? 'accept' : 'dismiss'} a page dialog`; if (input.promptText) lines.push(input.promptText); break;
      case 'evaluate': title = 'Exyle wants to run a script on the page'; lines.push(input.function); break;
      default: title = `Exyle wants to use the browser (${b.replace(/_/g, ' ')})`;
    }
    return { title, detail: lines.filter(Boolean).join('\n') };
  }
  function computerAsk(action, input) {
    const titles = {
      click: input.twice ? 'Exyle wants to double-click an app' : input.right ? 'Exyle wants to right-click an app' : 'Exyle wants to click an app',
      type_text: 'Exyle wants to type into an app', press_key: 'Exyle wants to press keys in an app',
      scroll: 'Exyle wants to scroll an app', launch: 'Exyle wants to open an application',
    };
    const lines = [];
    if (action === 'click' || action === 'scroll') lines.push(`Screen coordinates: ${input.x}, ${input.y}`);
    if (action === 'type_text') lines.push(input.text);
    if (action === 'press_key') lines.push(input.keys);
    if (action === 'launch') lines.push([input.path, input.arguments].filter(Boolean).join(' '));
    return { title: titles[action] || `Exyle wants to use computer control (${action.replace(/_/g, ' ')})`, detail: lines.filter(Boolean).join('\n') };
  }
  const statusLabel = (s) => ({ pending: 'Waiting', running: 'Running', declined: 'Declined', error: 'Failed' }[s] || s);

  function permissionHtml(p) {
    const m = p.metadata || {};
    const kind = p.permission;
    const TITLES = {
      bash: 'Exyle wants to run a command',
      webfetch: 'Exyle wants to open a web page',
      websearch: 'Exyle wants to search the web',
      search_web: 'Exyle wants to search the web',
      external_directory: 'Exyle wants to work outside your working folder',
      doom_loop: 'Exyle keeps repeating the same step. Let it keep going?',
    };
    const b = browserTool(kind);
    const c = computerTool(kind);
    const ask = b ? browserAsk(b, callInput(p)) : c ? computerAsk(c, callInput(p)) : null;
    const title = kind === 'edit' ? `Exyle wants to change ${inFolder(m.filepath || p.patterns?.[0]) || 'a file'}` : ask?.title || TITLES[kind] || `Exyle is asking to use "${kind}"`;
    const who = m.who ? title.replace(/^Exyle/, m.who) : title;
    const warn = kind === 'external_directory' ? '<p class="perm-warn">This is outside the folder you picked. Only allow it if you expected this.</p>' : '';
    const command = ask ? ask.detail : m.command || (p.patterns || []).join('\n');
    const detail = m.diff ? `<pre class="diff">${diffHtml(m.diff)}</pre>` : command ? `<pre class="cmd">${esc(command)}</pre>` : '';
    const disabled = p.replying ? ' disabled' : '';
    const scope = `<button class="btn ghost" data-reply="always" type="button"${disabled}>Allow similar…</button>`;
    return `<div class="perm" data-id="${esc(p.id)}" aria-busy="${Boolean(p.replying)}">
      <div class="perm-title"><svg aria-hidden="true"><use href="#i-shield"/></svg>${esc(who)}</div>${warn}${detail}
      ${p.replyError ? `<div class="error" role="alert">${esc(p.replyError)}</div>` : ''}
      <div class="row end">${p.replying ? '<span class="dim small" role="status">Sending decision…</span>' : ''}<button class="btn ghost" data-reply="reject" type="button"${disabled}>Don't allow</button>${scope}<button class="btn primary" data-reply="once" type="button"${disabled}>Allow once</button></div>
    </div>`;
  }

  function finishApproval(id) {
    answeredDuringRead?.add(id);
    const request = state.permissions.get(id);
    if (!request) return;
    state.permissions.delete(id);
    loopNext(request.sessionID);
    renderTasks();
    if (request.sessionID === state.current) renderThread();
  }

  async function replyToApproval(id, reply) {
    const request = state.permissions.get(id);
    if (!request || request.replying || request.sessionID !== state.current) return;
    if (reply === 'always') {
      const matches = Array.isArray(request.always) ? request.always.join(', ') : '';
      const applies = id.startsWith('per_lk') ? 'The linked agent can repeat this type of action in this task without asking.' :
        'The agent can approve future requests matching this rule automatically. This can include other commands or files.';
      const yes = await confirmBox({
        title: 'Allow similar requests automatically?',
        text: matches ? `${applies}\n\nRule: ${matches}` : applies,
        yes: 'Allow similar',
        danger: true,
      });
      if (!yes || state.permissions.get(id) !== request || request.sessionID !== state.current) return;
    }
    request.replying = true;
    request.replyError = '';
    renderThread();
    try {
      const ok = await engine('POST', `/permission/${id}/reply`, { reply }, request.where || whereOf(request.sessionID));
      if (ok === false) throw new Error('The agent did not accept the decision.');
      if (state.permissions.get(id) === request) finishApproval(id);
    } catch (error) {
      if (state.permissions.get(id) !== request) return;
      request.replying = false;
      request.replyError = `Couldn’t send your decision. ${ipcError(error)} Try again.`;
      if (request.sessionID === state.current) renderThread();
    }
  }

  function diffHtml(diff) {
    return String(diff)
      .split('\n')
      .filter((l) => !/^(Index:|====|--- |\+\+\+ )/.test(l))
      .slice(0, 200)
      .map((l) => `<span class="${l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : l.startsWith('@@') ? 'hunk' : ''}">${esc(l)}</span>`)
      .join('\n');
  }

  // The clock and the moving trace live in the run line above the message box, outside the streaming thread.
  let clockStart = 0;
  let clockTimer;
  function updateClock() {
    const seconds = Math.max(0, Math.floor((Date.now() - clockStart) / 1000));
    const two = (n) => String(n).padStart(2, '0');
    $('elapsed').textContent = `${two(Math.floor(seconds / 60))}:${two(seconds % 60)}`;
  }

  /** The run line: Working (or Retrying) with how long the turn has run, and about how many tokens the task used. */
  function renderRunLine(phase, start = 0, spent = 0) {
    $('run-line').hidden = !phase && !spent;
    $('phase').parentElement.hidden = $('trace').hidden = !phase;
    if ($('phase').textContent !== phase) $('phase').textContent = phase;
    $('task-cost').hidden = !spent;
    $('spent').textContent = spent ? `≈ ${tokens.short(spent)} tokens` : '';
    const since = phase && Number.isFinite(start) ? start : 0;
    if (since !== clockStart) {
      clearInterval(clockTimer);
      clockStart = since;
      $('elapsed').hidden = !since;
      if (since) {
        updateClock();
        clockTimer = setInterval(updateClock, 1000);
      }
    }
  }

  // Steps next to each other (often separate assistant messages) share one Activity disclosure, which keeps its place
  // as more steps stream in. Text, pictures and video, and errors end a group.
  // While the answer runs (`live`) a group is open and counts its actions. Once it is done the group folds into one
  // line, "Thought 8 s · Searched 2 sites · Read 3 pages" (activity-fold.js), that opens to the full list. The folded
  // group has a key of its own, so being open while it ran does not keep it open (renderThread keeps each key's open
  // state); only a group the person opened, or opened a step of, while it ran stays open (keptOpen, wire()).
  const keptOpen = new Set(); // ids of groups (their first part) the person opened by hand
  function agentHtml(messages, live) {
    const fragments = [];
    const steps = [];
    let actions = 0;
    const flush = () => {
      if (!steps.length) return;
      const rows = steps.map((s) => partHtml(s)).join('');
      const id = esc(steps[0].id);
      if (actions && live) {
        fragments.push(`<details class="activity" open data-key="group-${id}" data-group="${id}">
          <summary>${icon('pulse')}Activity<span>${actions} ${actions === 1 ? 'action' : 'actions'}</span>${icon('chevron')}</summary>
          ${rows}</details>`);
      } else if (actions) {
        fragments.push(`<details class="activity done" data-key="group-${id}-done" data-group="${id}"${keptOpen.has(steps[0].id) ? ' open' : ''}>
          <summary><span class="fold-line">${esc(window.exyleFold ? window.exyleFold.summary(steps) : 'Activity')}</span>${icon('chevron')}</summary>
          <div class="activity-list">${rows}</div></details>`);
      } else fragments.push(rows);
      steps.length = actions = 0;
    };
    for (const m of messages) {
      for (const part of m.parts.values()) {
        if ((part.type === 'tool' && !isMedia(part)) || part.type === 'reasoning') {
          if (part.type === 'tool') actions++;
          steps.push(part);
        } else {
          const html = partHtml(part);
          if (html) {
            flush();
            fragments.push(html);
          }
        }
      }
      if (m.info.error) {
        flush();
        fragments.push(`<div class="error">${esc(errorText(m.info.error))}</div>`);
      }
    }
    flush();
    return fragments.join('');
  }

  // ---------- the conversation is patched, not rebuilt ----------
  // Rebuilding the whole conversation for every streamed step made the older messages flicker, loaded pictures and
  // videos again, and dropped any text being selected, so nothing could be copied until the answer ended. The new
  // HTML is parsed aside and only what differs is changed: untouched messages, pictures and selections stay as they are.
  const scratchHtml = document.createElement('template');
  function parseHtml(html) {
    scratchHtml.innerHTML = html;
    return scratchHtml.content;
  }
  const KEY_ATTRS = ['data-key', 'data-stream', 'data-media', 'data-id', 'data-undo'];
  /** The same thing in the conversation: same kind of node, same key, and (without a key) the same first two classes. */
  function sameNode(a, b) {
    if (a.nodeType !== b.nodeType || a.nodeName !== b.nodeName) return false;
    if (a.nodeType !== 1) return true;
    for (const k of KEY_ATTRS) if (a.getAttribute(k) !== b.getAttribute(k)) return false;
    if (a.hasAttribute('data-key')) return true;
    return a.classList[0] === b.classList[0] && a.classList[1] === b.classList[1];
  }
  function syncAttributes(from, to) {
    // Whether a step is open is the person's choice (every disclosure has a data-key); the HTML only sets the start.
    const keepOpen = from.nodeName === 'DETAILS' && from.hasAttribute('data-key');
    for (const a of [...from.attributes]) {
      if (keepOpen && a.name === 'open') continue;
      if (!to.hasAttributeNS(a.namespaceURI, a.localName)) from.removeAttributeNS(a.namespaceURI, a.localName);
    }
    for (const a of [...to.attributes]) {
      if (keepOpen && a.name === 'open') continue;
      if (from.getAttributeNS(a.namespaceURI, a.localName) !== a.value) from.setAttributeNS(a.namespaceURI, a.name, a.value);
    }
  }
  function patchNode(a, b) {
    if (a.nodeType === 1) {
      syncAttributes(a, b);
      // An element marked data-own is filled by another part of the window (the swarm's card in its slot): its
      // attributes follow the HTML, its children are left alone.
      if (!a.hasAttribute('data-own')) patchChildren(a, b);
    } else if (a.nodeValue !== b.nodeValue) {
      // Growing text keeps what is there, and a selection in it: only the new end is added.
      if (b.nodeValue.startsWith(a.nodeValue)) a.appendData(b.nodeValue.slice(a.nodeValue.length));
      else a.nodeValue = b.nodeValue;
    }
  }
  /** Make `from`'s children match `to`'s (`to` is used up). One added or removed node is found by looking one ahead. */
  function patchChildren(from, to) {
    let a = from.firstChild;
    let b = to.firstChild;
    while (b) {
      const nextB = b.nextSibling;
      if (!a) {
        from.appendChild(b);
      } else if (sameNode(a, b)) {
        patchNode(a, b);
        a = a.nextSibling;
      } else if (a.nextSibling && sameNode(a.nextSibling, b) && !(nextB && sameNode(a, nextB))) {
        const gone = a;
        a = a.nextSibling;
        from.removeChild(gone);
        continue; // the same b against the next a
      } else if (nextB && sameNode(a, nextB)) {
        from.insertBefore(b, a);
      } else {
        const nextA = a.nextSibling;
        from.replaceChild(b, a);
        a = nextA;
      }
      b = nextB;
    }
    while (a) {
      const nextA = a.nextSibling;
      from.removeChild(a);
      a = nextA;
    }
  }
  // While the person drags to select text in the conversation nothing in it changes; it catches up when they let go
  // (at the latest after 10 seconds, in case the release was never seen).
  let pressedAt = 0;
  let heldRender = false;
  const pressing = () => pressedAt && Date.now() - pressedAt < 10_000;
  function letGo() {
    if (!pressedAt) return;
    pressedAt = 0;
    if (heldRender) {
      heldRender = false;
      scheduleRender(); // the next frame: after the click that may follow this release
    }
  }

  function renderThread() {
    renderControl();
    const thread = $('thread');
    const sid = state.current;
    const showEmpty = !sid && ready();
    $('empty').hidden = !showEmpty;
    $('starters').hidden = !showEmpty;
    const busy = Boolean(sid && busySession(sid));
    // While a swarm works in the task, the task waits for it: nothing is sent until it ends or is stopped.
    const swarm = swarmLive(sid);
    const held = swarmHolds(sid);
    $('input').placeholder = placeholderNow();
    thread.hidden = !sid;
    $('main').classList.toggle('is-empty', showEmpty);
    // Stop stays while the task's swarm works: it stops the swarm, after a second press (swarmStopPressed).
    if (swarmStopArmed && (!swarm || swarm.id !== swarmStopArmed)) disarmSwarmStop();
    const armed = Boolean(swarm && swarmStopArmed === swarm.id);
    const loop = loops.get(sid);
    $('stop').hidden = !busy && !swarm && !loop && !hasPendingPermission(sid);
    $('stop').title = swarm ? (armed ? 'Press again to stop the swarm' : 'Stop the swarm') : loop ? 'Stop loop' : 'Stop task';
    $('stop').setAttribute('aria-label', $('stop').title);
    $('stop').classList.toggle('armed', armed);
    // Send stays while it works: a message then steers the task (send()).
    $('send').disabled = !ready() || state.creating || state.changingControl || held;
    $('send').title = held ? SWARM_HOLD : busy ? 'Send now: Exyle reads it at its next step (Enter)' : 'Send (Enter)';
    renderSwarmChip();
    renderSwarmButton();
    if (!sid) {
      renderRunLine('');
      thread.replaceChildren();
      delete thread.dataset.session;
      return;
    }
    const nearBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80;
    const sameTask = thread.dataset.session === sid;
    const active = document.activeElement;
    // Open disclosures, scrolled output and focus survive the redraw (each disclosure has a data-key).
    const previous = new Map();
    if (sameTask) for (const item of thread.querySelectorAll('details[data-key]')) {
      const output = item.open && item.querySelector(':scope > .tool-out pre');
      previous.set(item.dataset.key, {
        open: item.open, top: output?.scrollTop, focusHead: active === item.firstElementChild, focusOutput: active === output,
      });
    }
    const approval = sameTask && active.closest('.perm');
    const list = [...msgsFor(sid).values()].sort((a, b) => (a.info.time.created || 0) - (b.info.time.created || 0));
    const sess = state.sessions.find((x) => x.id === sid);
    const revertAt = sess && sess.revert && sess.revert.messageID;
    const users = list.filter((m) => m.info.role === 'user').map((m) => m.info.id);
    // A task on a linked account is answered by that account, named instead of Exyle.
    const who = sess && sess.linked ? ` data-who="${esc(sess.linked.label)}"` : '';
    const html = [];
    const replies = [];
    let turn = null; // { id, created, files:Set }
    const changed = state.turnFiles.get(sid) || {};
    let undone = false;
    const placed = new Set(); // swarms whose card has its place in the conversation
    const flush = (live = false) => {
      if (replies.length) {
        const content = agentHtml(replies, live);
        if (content) html.push(`<div class="msg agent${undone ? ' undone' : ''}"${who}><svg class="mark" aria-hidden="true"><use href="#i-exyle"/></svg>${content}</div>`);
        replies.length = 0;
      }
      if (!turn || turn.shown || !turn.files.size || undone || busy) return;
      turn.shown = true; // flushed again after a call (below): one row is enough
      const last = turn.id === users[users.length - 1];
      const names = [...turn.files].map((f) => f.split(/[\\/]/).pop());
      html.push(`<div class="undo-row"><span class="dim small">Changed ${names.length === 1 ? esc(names[0]) : `${names.length} files`}</span><button class="link small" type="button" data-undo="${esc(turn.id)}">${last ? 'Undo' : 'Undo from here'}</button></div>`);
    };
    let cost = 0; // what the agent engine reckons the task cost, in credits at the chat's list price
    // A message sent while the task works (steering) comes before the rest of the answer it cut into: while that
    // answer, the newest one, is not over, its steps stay open. Not an answer that never ended (the app closed while
    // it ran) to the message before the one the person sent last from here: that run is long gone.
    const lastSent = state.sentAfter.get(sid); // the person's newest message when they sent the next (send())
    const newest = list.findLast((m) => m.info.role !== 'user');
    const askedBy = newest && list.slice(0, list.indexOf(newest)).findLast((m) => m.info.role === 'user');
    const cutInto = busy && newest && !answerOver(newest) && !(askedBy && askedBy.info.id === lastSent) ? newest : null;
    // What was said in the chat's voice calls goes in among the messages, by time (voice-thread.js). A call's turns
    // that cut into a running answer leave its steps open, as a message sent while it runs does.
    const voice = window.exyleVoiceThread;
    const said = [];
    const flushSaid = () => {
      if (!said.length) return;
      flush(Boolean(cutInto) && replies.includes(cutInto));
      html.push(voice.html(said, { esc, figure: (n) => mediaFigure(n, 'Picture made during the call'), icon: icon('mic') }));
      said.length = 0;
    };
    for (const item of voice.timeline(list, state.voice.get(sid))) {
      if (item.t) {
        said.push(item.t);
        continue;
      }
      flushSaid();
      const m = item.m;
      if (m.info.role === 'user') {
        flush(Boolean(cutInto) && replies.includes(cutInto));
        turn = { id: m.info.id, created: m.info.time.created, files: new Set(changed[m.info.id] || []) };
        if (revertAt && m.info.id === revertAt) {
          undone = true;
          html.push('<div class="undone-banner"><span>Changes from here on were undone.</span><button class="link small" type="button" data-redo="1">Redo</button></div>');
        }
        const parts = [...m.parts.values()].map(partHtml).join('');
        if (parts) html.push(`<div class="msg user${undone ? ' undone' : ''}"><div class="bubble">${parts}</div></div>`);
        const started = swarmOfMessage(m);
        if (started && !placed.has(started)) {
          placed.add(started);
          html.push(swarmSlot(started));
        }
      } else {
        replies.push(m);
        if (typeof m.info.cost === 'number') cost += m.info.cost * 1000;
      }
    }
    flushSaid();
    // The last answer is still running while its task is: its steps stay open, also between two of its steps. Not the
    // answer to the person's previous message: send() marks the task busy before the engine has sent the new message
    // back, and that answer would open again for a moment.
    flush(busy && lastSent !== (users[users.length - 1] || ''));
    if (swarm && !placed.has(swarm.id)) html.push(swarmSlot(swarm.id));
    for (const p of state.permissions.values()) if (p.sessionID === sid) html.push(permissionHtml(p));
    if (state.errors.get(sid)) html.push(`<div class="error">${esc(state.errors.get(sid))}</div>`);
    // A swarm at work shows on the run line too, unless it waits for the person (its card and viewer say so).
    const swarmWorks = swarm && swarm.phase !== 'review' && !swarm.waiting;
    const waiting = hasPendingPermission(sid);
    const phase = waiting ? 'Waiting for approval' : busy ? (state.status.get(sid) === 'retry' ? 'Retrying' : loop ? `Loop · Round ${loop.round}` : 'Working') : loop ? `Loop paused · Round ${loop.round + 1} starts soon` : swarmWorks ? 'Swarm working' : '';
    renderRunLine(phase, busy ? state.runStart.get(sid) ?? turn?.created : swarmWorks ? swarm.startedAt : 0, tokens.used(cost, state.me));
    $('run-line').classList.toggle('paused', waiting || Boolean(loop && !busy));
    if (waiting || (loop && !busy)) $('trace').hidden = true;
    if (sameTask && pressing()) {
      heldRender = true; // a selection is being dragged: catch up when the mouse is let go (letGo)
      return;
    }
    thread.dataset.session = sid;
    if (sameTask) patchChildren(thread, parseHtml(html.join('')));
    else thread.replaceChildren(parseHtml(html.join('')));
    fillSwarmSlots(thread);
    if (previous.size) for (const item of thread.querySelectorAll('details[data-key]')) {
      const old = previous.get(item.dataset.key);
      if (!old) {
        // A group that has just folded (agentHtml) keeps the focus it had while running, not its open state.
        const running = item.dataset.key.endsWith('-done') && previous.get(item.dataset.key.slice(0, -5));
        if (running && running.focusHead) item.firstElementChild.focus({ preventScroll: true });
        continue;
      }
      item.open = old.open;
      if (old.focusHead) item.firstElementChild.focus({ preventScroll: true });
      if (old.top || old.focusOutput) {
        const pre = item.querySelector('.tool-out pre');
        if (pre && old.top) pre.scrollTop = old.top;
        if (old.focusOutput) pre?.focus({ preventScroll: true });
      }
      // A step in an Activity that has just folded is hidden and cannot keep the focus: the folded line takes it.
      if ((old.focusHead || old.focusOutput) && !item.contains(document.activeElement)) {
        item.parentElement.closest('details:not([open])')?.firstElementChild.focus({ preventScroll: true });
      }
    }
    if (approval && active.dataset.reply) {
      thread.querySelector(`[data-id="${CSS.escape(approval.dataset.id)}"] [data-reply="${CSS.escape(active.dataset.reply)}"]`)?.focus({ preventScroll: true });
    }
    if (!sameTask || nearBottom) thread.scrollTop = thread.scrollHeight;
  }

  const hasPendingPermission = (sid) => [...state.permissions.values()].some((p) => p.sessionID === sid);

  // ---------- voice calls in the conversation (voice-panel.js makes the turns, main/voice-log.js keeps them) ----------
  /** A chat's calls, read once from the voice log and joined with any turns this window already holds. */
  async function loadVoice(sid) {
    if (!sid || state.voiceRead.has(sid)) return;
    state.voiceRead.add(sid);
    let saved;
    try {
      saved = (await api.voiceLog(sid)) || [];
    } catch {
      state.voiceRead.delete(sid);
      return;
    }
    if (!saved.length) return;
    state.voice.set(sid, window.exyleVoiceThread.merge(saved, state.voice.get(sid)));
    if (sid === state.current) renderThread();
  }

  /** One turn of a call: shown in its chat at once, and kept with the chat once it is said (not while live). */
  function voiceTurn(sid, turn) {
    if (!sid || !turn || !turn.id) return;
    state.voice.set(sid, window.exyleVoiceThread.upsert(state.voice.get(sid), turn));
    if (!turn.live && !turn.remove) {
      const { live: _live, video: _video, ...kept } = turn;
      api.voiceLogPut(sid, kept).catch(() => {});
    }
    // Partial lines can share a frame. Commit final speech and media like completed
    // text messages, even when an occluded window has no animation frames.
    if (sid === state.current) {
      if (turn.live) scheduleRender();
      else renderThread();
    }
  }

  /**
   * The chat a call is kept in: the open one, or (fresh, for a call started with no chat open) a new chat, "Call with
   * Exa" until the person says something (voiceTitle). It is shown unless the person opened another chat meanwhile.
   * -> { sid, made }. Throws when no chat can be made.
   */
  async function voiceChat({ fresh = false } = {}) {
    if (state.current && !fresh) return { sid: state.current, made: false };
    if (!ready()) throw new Error('The agent is still starting. Try again in a moment.');
    const where = state.where === 'project' && hasProject() ? 'project' : 'chat';
    let made;
    try {
      made = await engine('POST', '/session', { title: 'Call with Exa', linked: false }, where);
    } catch (e) {
      throw new Error(`No chat could be made for this call. ${errorText(e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`.trim());
    }
    const s = { ...made, _where: where };
    // The engine may already have sent session.created.
    const had = state.sessions.find((entry) => entry.id === s.id);
    if (had) had._where = where;
    else state.sessions.unshift(s);
    if (!state.current) {
      state.current = s.id;
      $('title').textContent = s.title;
      renderPlace();
      renderThread();
    }
    renderTasks();
    return { sid: s.id, made: true };
  }

  /** A chat a call made is named by the person's first words, as a typed first message names one. */
  async function voiceTitle(sid, words) {
    const title = String(words || '').trim().slice(0, 60);
    if (!sid || !title) return;
    try {
      await engine('PATCH', `/session/${sid}`, { title });
    } catch {}
  }

  function errorText(e) {
    // What the main process said, without the "Error invoking remote method 'name': Error: " Electron puts before it.
    const msg = String((e && e.data && e.data.message) || (e && e.message) || e || '').replace(/^Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?/, '');
    if (/out_of_credits|out of credits/i.test(msg)) return 'You have used up your allowance. Your account page on exyle.ai shows when it refills.';
    if (/monthly_cap|spend cap/i.test(msg)) return 'You reached the monthly spend cap you set.';
    if (/content_blocked|was blocked/i.test(msg)) return 'Exyle blocked this request under its hard rules.';
    if (/401|invalid_api_key/i.test(msg)) return 'exyle did not accept this sign-in. Sign out and sign in again.';
    return msg.slice(0, 400);
  }

  // ---------- sending ----------
  const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;
  const IMAGE_MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
  /**
   * A pasted picture in a form exyle passes on (PNG, JPEG or WebP; the gateway takes up to 10 a request): a small one
   * as it is, a bigger one or a GIF scaled to at most 1600 px and saved as JPEG, so a chat holds several.
   */
  async function fitPicture(blob) {
    if (/^image\/(png|jpeg|webp)$/.test(blob.type) && blob.size <= 900 * 1024) return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: blob.type };
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(bmp.width * scale));
    c.height = Math.max(1, Math.round(bmp.height * scale));
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; // JPEG has no transparency
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(bmp, 0, 0, c.width, c.height);
    const out = await new Promise((resolve) => c.toBlob(resolve, 'image/jpeg', 0.88));
    return { bytes: new Uint8Array(await out.arrayBuffer()), mime: 'image/jpeg' };
  }
  /** Pictures pasted into the message box (a screenshot, an image copied from a page) are attached like files. */
  async function pastePictures(e) {
    const items = [...(e.clipboardData?.items || [])];
    const pics = items.filter((i) => i.kind === 'file' && /^image\/(png|jpeg|gif|webp)$/.test(i.type));
    if (!pics.length) return;
    // Text copied with a picture beside it (part of a web page) is pasted as text, as before.
    if (items.some((i) => i.kind === 'string' && i.type === 'text/plain')) return;
    e.preventDefault();
    for (const item of pics) {
      const blob = item.getAsFile();
      if (!blob) continue;
      try {
        const fit = await fitPicture(blob);
        const f = await api.pasteImage(fit.bytes, fit.mime);
        state.attachments.push(f);
      } catch (err) {
        showError('composer-error', errorText(err));
      }
    }
    renderAttachments();
  }
  const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|yaml|yml|toml|ini|cfg|conf|log|xml|html?|css|scss|less|js|mjs|cjs|jsx|ts|tsx|py|rb|go|rs|java|kt|cs|cpp|cc|c|h|hpp|php|sh|ps1|bat|sql|r|swift|lua|dart|vue|svelte|env\.example)$/i;

  /** Text files go in whole; anything else is passed as a path the agent can open with its tools. */
  function attachmentParts(text) {
    const parts = [];
    const paths = [];
    // The chosen model reads pictures (the Model menu); "exyle" does when a model that reads them is on offer, because
    // the gateway hands a message with pictures to that model.
    const pictures = catalogNow() ? Boolean(catalogNow().images) : modelNow() === 'exyle' && catalog().some((m) => m.images);
    for (const a of state.attachments) {
      // The gateway takes PNG, JPEG and WebP up to 5 MB; anything else goes as a path, as any other file.
      if (pictures && /\.(png|jpe?g|webp)$/i.test(a.name) && a.size <= 3 * 1024 * 1024) parts.push({ type: 'file', mime: IMAGE_MIME[a.name.split('.').pop().toLowerCase()], filename: a.name, url: `file:///${a.path.replace(/\\/g, '/')}` });
      else if (a.textPath) parts.push({ type: 'file', mime: 'text/plain', filename: `${a.name}.txt`, url: `file:///${a.textPath.replace(/\\/g, '/')}` }); // a document's text (doc-files.js)
      else if (TEXT_EXT.test(a.name) && a.size < 400_000) parts.push({ type: 'file', mime: 'text/plain', filename: a.name, url: `file:///${a.path.replace(/\\/g, '/')}` });
      else paths.push(a.path);
    }
    const note = paths.length ? `\n\nAttached files (open them with your tools):\n${paths.map((p) => `- ${p}`).join('\n')}` : '';
    return [{ type: 'text', text: text + note }, ...parts];
  }

  function renderAttachments() {
    const box = $('attachments');
    box.hidden = !state.attachments.length;
    box.innerHTML = state.attachments.map((a, i) => `<span class="att" title="${esc(a.path)}"><span>${esc(a.name)}</span><button type="button" data-unattach="${i}" aria-label="Remove ${esc(a.name)}">×</button></span>`).join('');
    syncEmpty();
  }
  /** .composer.empty: nothing typed and no file, so the round button offers a voice chat instead of Send. */
  function syncEmpty() {
    const composer = $('composer');
    if (composer) composer.classList.toggle('empty', !$('input').value.trim() && !state.attachments.length);
  }

  // Stop can arrive while the main process is taking a checkpoint, before the agent
  // receives the prompt. No session.idle event will follow a cancelled submission.
  const submissions = new Map();
  async function submitTurn(sid, action, body) {
    const token = Symbol();
    submissions.set(sid, token);
    try {
      const reply = await engine('POST', `/session/${sid}/${action}`, body);
      if (!reply?.cancelled) return true;
      if (submissions.get(sid) === token) {
        stopLoop(sid);
        stopped.delete(sid);
        state.runStart.delete(sid);
        state.sentAfter.delete(sid);
        state.status.set(sid, 'idle');
        renderTasks();
        if (sid === state.current) renderThread();
      }
      return false;
    } finally {
      if (submissions.get(sid) === token) submissions.delete(sid);
    }
  }

  async function send(text) {
    // A message sent while the task is working steers it: the engine reads it at the task's next step.
    if (!ready() || !text.trim() || state.creating || state.changingControl) return;
    showError('composer-error', '');
    let sid = state.current;
    if (swarmHolds(sid)) return showError('composer-error', `${SWARM_HOLD}.`);
    const parts = attachmentParts(text);
    const model = { providerID: 'exyle', modelID: modelNow() };
    const onLinked = modelNow().startsWith('linked:');
    const sess = sid && state.sessions.find((x) => x.id === sid);
    if (otherPC() && (onLinked || state.attachments.length)) {
      showError('composer-error', onLinked ? `Coding agents work on this computer only. Pick an exyle model to work on ${otherPC().name}.` : `Files on this computer cannot be sent to ${otherPC().name} yet. Remove them, or switch to This computer.`);
      return;
    }
    if (sess && onLinked && !sess.linked) {
      showError('composer-error', 'This task runs on exyle. Start a new task to use a coding agent.');
      return;
    }
    // As in OpenCode: "/name arguments" runs that command, and the chosen mode's agent does the work.
    const slash = /^\/([\w.:-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    const command = slash && state.commands.includes(slash[1]) ? { command: slash[1], arguments: (slash[2] || '').trim() } : null;
    const agent = modeNow();
    // Swarm on (and allowed here): the message starts a swarm in the task instead of a normal turn.
    const useSwarm = !command && !(sid && busySession(sid)) && swarmWanted(sid) && !swarmBlock();
    // Swarm's agents open files only inside the task's folder (main/swarm.js refuses the rest), so a file attached from
    // anywhere else would be named to them and never read: the message waits, with its files, until they go.
    const unreadable = useSwarm ? swarmUnreadable(sid) : '';
    if (unreadable) return showError('composer-error', unreadable);
    if (!sid) {
      state.creating = true;
      renderControl();
      $('send').disabled = true;
      $('send').setAttribute('aria-busy', 'true');
      try {
        const where = state.where === 'project' && hasProject() ? 'project' : 'chat';
        const s = { ...(await engine('POST', '/session', { title: text.trim().slice(0, 60), ...(onLinked ? { linked: modelNow() } : { linked: false }) }, where)), _where: where };
        if (!ready()) return;
        // The engine may already have sent session.created.
        const had = state.sessions.find((entry) => entry.id === s.id);
        if (had) had._where = where;
        else state.sessions.unshift(s);
        sid = s.id;
        state.current = sid;
        $('title').textContent = s.title;
        // The Swarm chip chosen for the new task stays with it.
        if (swarmNew) setSwarmWanted(sid, true);
        swarmNew = false;
      } catch (e) {
        showError('composer-error', errorText(e));
        return;
      } finally {
        state.creating = false;
        renderControl();
        $('send').removeAttribute('aria-busy');
        $('send').disabled = !ready();
      }
    }
    const files = state.attachments;
    state.attachments = [];
    renderAttachments();
    if ($('input').value === text) {
      $('input').value = '';
      $('input').style.removeProperty('height');
    }
    state.errors.delete(sid);
    // Register before dispatch. A quick idle event or Stop can arrive before prompt_async acknowledges the turn.
    stopLoop(sid);
    stopped.delete(sid);
    if (useSwarm) return startSwarm(sid, text, files);
    if (agent === 'loop' && !command) loops.set(sid, { round: 1, model });
    // A message that steers a running task does not restart the run line's clock.
    if (!busySession(sid)) {
      state.runStart.set(sid, Date.now());
      // Until the engine sends this message back, the answer before it is not this run's (renderThread).
      const mine = [...msgsFor(sid).values()].filter((m) => m.info.role === 'user').sort((a, b) => (a.info.time.created || 0) - (b.info.time.created || 0));
      state.sentAfter.set(sid, mine.length ? mine[mine.length - 1].info.id : '');
    }
    state.status.set(sid, 'busy');
    renderTasks();
    renderThread();
    $('thread').scrollTop = $('thread').scrollHeight;
    try {
      if (command) await submitTurn(sid, 'command', { ...command, agent, model: `${model.providerID}/${model.modelID}`, parts: parts.filter((x) => x.type === 'file') });
      else await submitTurn(sid, 'prompt_async', { model, parts, agent, ...(MODE_SYSTEM[agent] ? { system: MODE_SYSTEM[agent] } : {}) });
    } catch (e) {
      stopLoop(sid);
      state.status.set(sid, 'idle');
      state.runStart.delete(sid);
      state.errors.set(sid, errorText(e));
      if (sid === state.current && !$('input').value && !state.attachments.length) {
        $('input').value = text;
        $('input').dispatchEvent(new Event('input'));
        state.attachments = files;
        renderAttachments();
      }
      renderTasks();
      renderThread();
    }
  }

  // ---------- Loop mode ----------
  /** sid -> { round, model, timer }: the tasks in Loop mode that go on by themselves when a round ends. */
  const loops = new Map();
  const stopped = new Set();
  const LOOP_PAUSE_MS = 3000;
  function clearLoops() {
    for (const id of loops.keys()) stopLoop(id);
    stopped.clear();
    submissions.clear();
  }
  function stopLoop(sid) {
    const l = loops.get(sid);
    if (l && l.timer) clearTimeout(l.timer);
    loops.delete(sid);
  }
  async function stopTask(sid) {
    // The pause has no active engine request to abort. Cancel the timer and redraw immediately in either case.
    stopLoop(sid);
    const running = busySession(sid) || hasPendingPermission(sid);
    if (running) stopped.add(sid);
    renderTasks();
    if (sid === state.current) renderThread();
    if (!running) return;
    try {
      await engine('POST', `/session/${sid}/abort`, {});
    } catch (error) {
      stopped.delete(sid);
      throw error;
    }
  }
  function roundEnded(sid) {
    if (stopped.delete(sid)) return;
    if (loops.has(sid)) loopNext(sid);
    else if (!state.errors.has(sid) && !hasPendingPermission(sid)) notice('done', sid);
  }
  /** A round ended without an error: the next one starts after a short pause, unless the loop was stopped meanwhile. */
  function loopNext(sid) {
    const l = loops.get(sid);
    if (!l || l.timer || state.errors.has(sid) || busySession(sid) || hasPendingPermission(sid)) return;
    l.timer = setTimeout(async () => {
      l.timer = null;
      if (loops.get(sid) !== l || !ready() || busySession(sid) || state.errors.has(sid)) return;
      if ([...state.permissions.values()].some((x) => x.sessionID === sid)) return; // waiting for the person's OK
      l.round += 1;
      state.status.set(sid, 'busy');
      state.runStart.set(sid, Date.now());
      renderTasks();
      if (sid === state.current) renderThread();
      try {
        await submitTurn(sid, 'prompt_async', { model: l.model, agent: 'loop', system: MODE_SYSTEM.loop, parts: [{ type: 'text', text: `Next round (${l.round}). Go on with the task.` }] });
      } catch (e) {
        if (loops.get(sid) !== l) return;
        stopLoop(sid);
        state.status.set(sid, 'idle');
        state.runStart.delete(sid);
        state.errors.set(sid, errorText(e));
        renderTasks();
        if (sid === state.current) renderThread();
      }
    }, LOOP_PAUSE_MS);
  }

  // ---------- events ----------
  function onEvent(ev) {
    const p = ev.properties || {};
    switch (ev.type) {
      case 'exyle.control':
        if (otherPC() && Object.hasOwn(CONTROL_HELP, p.control)) {
          otherPC().control = p.control;
          renderControl();
        }
        break;
      case 'exyle.stop':
        stopLoop(p.sessionID);
        if (busySession(p.sessionID)) stopped.add(p.sessionID);
        renderTasks();
        if (p.sessionID === state.current) renderThread();
        break;
      case 'session.created':
      case 'session.updated': {
        const info = p.info && { ...p.info, _where: ev.where === 'chat' ? 'chat' : 'project' };
        if (!info || info.parentID) break;
        const i = state.sessions.findIndex((s) => s.id === info.id);
        if (i >= 0) state.sessions[i] = { ...info, _where: state.sessions[i]._where || info._where };
        else state.sessions.unshift(info);
        state.sessions.sort((a, b) => b.time.updated - a.time.updated);
        if (info.id === state.current) $('title').textContent = info.title || 'Task';
        if (info._where === 'project') keepProjectTasks();
        renderTasks();
        break;
      }
      case 'session.deleted':
        submissions.delete(p.info?.id);
        stopLoop(p.info?.id);
        stopped.delete(p.info?.id);
        state.status.delete(p.info?.id);
        for (const [id, request] of state.permissions) if (request.sessionID === p.info?.id) state.permissions.delete(id);
        state.sessions = state.sessions.filter((s) => s.id !== (p.info && p.info.id));
        if (ev.where !== 'chat') keepProjectTasks();
        renderTasks();
        break;
      case 'session.status': {
        const was = busySession(p.sessionID);
        state.status.set(p.sessionID, (p.status && p.status.type) || 'idle');
        if (!busySession(p.sessionID)) state.runStart.delete(p.sessionID);
        if (was && !busySession(p.sessionID)) roundEnded(p.sessionID);
        renderTasks();
        if (p.sessionID === state.current) renderThread();
        break;
      }
      case 'session.idle': {
        const was = busySession(p.sessionID);
        state.runStart.delete(p.sessionID);
        state.status.set(p.sessionID, 'idle');
        if (was) roundEnded(p.sessionID);
        renderTasks();
        if (p.sessionID === state.current) renderThread();
        loadTurnFiles(p.sessionID);
        refreshMe();
        break;
      }
      case 'session.error':
        if (p.sessionID) {
          stopLoop(p.sessionID);
          if (!stopped.delete(p.sessionID) && busySession(p.sessionID)) notice('error', p.sessionID, errorText(p.error));
          state.runStart.delete(p.sessionID);
          state.status.set(p.sessionID, 'idle');
          state.errors.set(p.sessionID, errorText(p.error));
          renderTasks();
          if (p.sessionID === state.current) renderThread();
        }
        break;
      case 'message.updated':
        if (p.info) {
          upsertMessage(p.info.sessionID, p.info);
          if (p.info.sessionID === state.current) scheduleRender();
        }
        break;
      case 'message.part.updated':
        if (p.part) {
          upsertPart(p.part);
          if (p.part.sessionID === state.current) scheduleRender(p.part);
        }
        break;
      case 'message.part.delta': {
        const m = msgsFor(p.sessionID).get(p.messageID);
        let part = m && m.parts.get(p.partID);
        if (!part) {
          part = { id: p.partID, messageID: p.messageID, sessionID: p.sessionID, type: p.field === 'text' ? 'text' : 'reasoning', text: '' };
          upsertPart(part);
        }
        part[p.field] = (part[p.field] || '') + (p.delta || '');
        if (p.sessionID === state.current) scheduleRender(part);
        break;
      }
      case 'permission.asked':
        // The engine owns the mode. An explicit request always needs a decision, including on a remote computer.
        if (state.permissions.has(p.id)) break;
        state.permissions.set(p.id, { ...p, where: ev.where === 'chat' ? 'chat' : 'project' });
        notice('ask', p.sessionID, toolLabel(String(p.permission || p.type || ''), 'pending'));
        renderTasks();
        if (p.sessionID === state.current) renderThread();
        break;
      case 'permission.replied':
        finishApproval(p.requestID);
        break;
      default:
        break;
    }
  }

  // A stream usually grows one text block. Redrawing the whole thread for every token would parse old command output
  // again and lose a selection, so that block alone is redrawn; new blocks, tools and anything else redraw it all.
  let pendingFrame = false;
  let streamingPart;
  function scheduleRender(part) {
    if (pendingFrame) {
      streamingPart = streamingPart?.id === part?.id ? part : null;
      return;
    }
    streamingPart = part;
    pendingFrame = true;
    requestAnimationFrame(() => {
      pendingFrame = false;
      const update = streamingPart;
      streamingPart = null;
      const thread = $('thread');
      if (update?.id && update.sessionID === state.current && !update.synthetic && ['text', 'reasoning'].includes(update.type)) {
        const target = thread.querySelector(`[data-stream="${update.type}-${CSS.escape(update.id)}"]`);
        const text = update.type === 'reasoning' ? (update.text || '').trim() : update.text;
        if (target && text) {
          if (pressing()) {
            heldRender = true;
            return;
          }
          const follow = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80;
          patchChildren(target, parseHtml(window.renderMarkdown(text, mdOptions(update))));
          if (follow) thread.scrollTop = thread.scrollHeight;
          return;
        }
      }
      renderThread();
    });
  }

  // ---------- model and mode: the composer's two menus ----------
  /** The models exyle lists by name (settings.catalog, read from the gateway at each engine start). */
  const catalog = () => (state.settings && state.settings.catalog) || [];
  /** The menu's first choice where exyle lists it (settings.js DEFAULT_MODEL), else exyle's own pick. */
  const DEFAULT_MODEL = 'deepseek-v4.1-flash-abliterated';
  /** What a task is sent with: the saved choice while it is on offer, else the first choice. The saved one is kept. */
  /** Linked accounts (linked-accounts.js): "linked:<profile id>" in the Model menu runs on the person's own CLI. */
  const linkedProfiles = () => (window.exyleLinked && window.exyleLinked.profiles) || [];
  const linkedNow = () => linkedProfiles().find((p) => `linked:${p.id}` === modelNow()) || null;
  function modelNow() {
    const m = state.model;
    if (String(m).startsWith('linked:') && linkedProfiles().some((p) => `linked:${p.id}` === m)) return m;
    // Only real models are offered. A saved "exyle" or
    // "exyle-open", or a model this account cannot use, falls back to DeepSeek. "exyle" is left only for when the
    // list has not been read yet (not signed in).
    if (catalog().some((c) => c.id === m && usable(c))) return m;
    if (catalog().some((c) => c.id === DEFAULT_MODEL && usable(c))) return DEFAULT_MODEL;
    const first = catalog().find(usable);
    return first ? first.id : 'exyle';
  }
  const catalogNow = () => catalog().find((m) => m.id === modelNow()) || null;
  /**
   * Chat talks only, Code (the engine's build agent) works on the computer, Debug finds a bug's cause and fixes it,
   * Plan reads and plans, Loop keeps working round after round until the person stops it. Debug and Loop have Code's tools
   * (engine-config.js); what sets them apart is the instruction sent with each message (MODE_SYSTEM).
   */
  const MODES = ['chat', 'build', 'debug', 'plan', 'loop'];
  const MODE_SYSTEM = {
    debug: 'Debug mode. The person has a bug. Work like this: 1) reproduce it, or find the exact place it happens; 2) find the cause, not just the symptom, and say in one or two plain sentences what it is; 3) make the smallest fix that removes the cause; 4) run the code or the tests again to show the fix works. Do not change unrelated code. If you cannot reproduce it, say what you tried and what you would need.',
    loop: 'Loop mode. You keep working on the person\'s task round after round; after each answer of yours the app sends "Next round" and you go on. Each round: pick the most useful next step toward the task (or the next check, if the task is to watch something), do it, then say in two or three lines what you did, what you found, and what you will do next. Never repeat work already done; when the task is met, keep improving, checking or watching it. The person stops the loop with Stop.',
  };
  // Remote requests cannot carry a custom system instruction (remote-parts.js). Offer only supported modes.
  const modeAvailable = (mode) => MODES.includes(mode) && !(otherPC() && MODE_SYSTEM[mode]);
  const modeNow = () => (placeNow() === 'chat' ? 'chat' : modeAvailable(state.settings.agent) ? state.settings.agent : 'build');
  // What each plan may pick (gateway catalog.js): free models on every account, "plus" ones from Plus (and Starter)
  // up, the rest with Pro or Max or an unlimited account. A list from an older gateway has no plan: needsPlan = Pro.
  const tierNow = () => {
    const me = state.me;
    if (!me || me.unlimited || ['pro', 'max'].includes(me.plan)) return 3;
    return ['plus', 'starter'].includes(me.plan) ? 2 : 1;
  };
  const RANK = { free: 1, plus: 2, pro: 3 };
  const usable = (c) => (RANK[c.plan || (c.needsPlan ? 'pro' : 'free')] || 3) <= tierNow();
  const brain = (m) => (Number.isFinite(m.score) ? ' \u{1F9E0} ' + m.score : '');
  function renderModel() {
    // Only what this account may use is listed.
    const opts = catalog().filter(usable).map((m) => ({ id: m.id, name: m.name + brain(m) }));
    if (!opts.length) opts.push({ id: 'exyle', name: 'Exyle' }); // the list is read once signed in
    const sel = $('model');
    const lk = linkedProfiles();
    sel.innerHTML = '<button type="button"><selectedcontent></selectedcontent></button>' + opts.map((o) => {
      const model = catalog().find(c => c.id === o.id);
      const reads = model ? (model.images ? ' · Reads images' : ' · Text only') : '';
      return `<option value="${esc(o.id)}">${esc(o.name)}<small>Exyle allowance${reads}</small></option>`;
    }).join('') +
      (lk.length ? `<optgroup label="Coding agents">${lk.map((p) => `<option value="linked:${esc(p.id)}">${esc(p.label)}<small>Your linked account · Local CLI</small></option>`).join('')}</optgroup>` : '');
    sel.value = modelNow();
    const m = catalogNow();
    const l = linkedNow();
    $('model-chip').title = l
      ? `${l.label}: runs on your own account through ${l.cli} on this computer. exyle does not see or bill it.`
      : m
      ? `${m.name}: answers every message itself${m.images ? ' and reads pictures' : ', text only'}. Uses your exyle allowance.`
      : 'exyle picks a model for each message. Uses your exyle allowance.';
    renderSwarmChip();
  }
  function renderMode() {
    for (const option of $('mode').options) option.disabled = !modeAvailable(option.value);
    $('mode').value = modeNow();
  }
  /** The engine's slash commands (a folder's own, skills), for "/name arguments". */
  async function loadCommands() {
    if (!ready()) {
      state.commands = [];
      state.commandList = [];
      return;
    }
    try {
      state.commandList = ((await engine('GET', '/command')) || []).map((c) => ({ name: c.name, description: c.description || '', source: c.source || 'command' }));
      state.commands = state.commandList.map((c) => c.name);
    } catch {
      state.commands = [];
      state.commandList = [];
    }
  }

  // ---------- account + system panel ----------
  let refreshFeedback;
  async function refreshMe(event) {
    const box = $('account');
    const refresh = $('refresh-me');
    if (state.engine.status === 'needs-key') {
      box.innerHTML = '<span class="dim small">Not connected.</span>';
      renderPlanSummary();
      return;
    }
    // A click on Refresh says what happened; the regular refresh is quiet.
    const manual = event?.type === 'click';
    const feedback = refresh.querySelector('span');
    if (manual) {
      clearTimeout(refreshFeedback);
      refresh.disabled = true;
      refresh.setAttribute('aria-busy', 'true');
      feedback.textContent = 'Refreshing…';
    }
    try {
      const me = await api.me();
      if (state.engine.status === 'needs-key') return;
      state.me = me;
      renderAllowance();
      renderOpenChoice();
      renderPlanSummary();
      if (!$('settings').open) $('allow-open').checked = !!me.allow_open;
      // The same balance buys fewer tokens here than in the website's chat where the app pays more per token.
      const low = !me.unlimited && tokens.low(me.credits, me);
      box.innerHTML = `
        <dl>
          <dt>Tokens left</dt><dd class="balance${low ? ' low' : ''}">${me.unlimited ? 'Unlimited' : tokens.short(tokens.left(me.credits, me))}</dd>
          <dt>Plan</dt><dd>${esc(me.plan_name || me.plan || '–')}</dd>
          <dt>Monthly cap</dt><dd>${me.monthly_cap == null ? 'None' : `${tokens.short(tokens.left(me.monthly_cap, me))} tokens`}</dd>
          ${openOffered() ? `<dt>Open model</dt><dd>${me.allow_open ? 'On' : 'Off'}</dd>` : ''}
        </dl>
        ${tokens.countsMore(me) && !me.unlimited ? '<p class="dim small">Desktop tasks use API rates, so your plan covers fewer tokens here than in web chat.</p>' : ''}`;
      if (manual) feedback.textContent = 'Updated';
    } catch (e) {
      box.innerHTML = `<p class="error small" role="alert">${esc(errorText(e))}</p>`;
      if (manual) feedback.textContent = 'Retry';
    } finally {
      if (manual) {
        refresh.disabled = false;
        refresh.removeAttribute('aria-busy');
        refreshFeedback = setTimeout(() => { feedback.textContent = 'Refresh'; }, 1600);
      }
    }
  }

  function renderAllowance() {
    const chip = $('tokens-chip');
    const show = state.me && state.engine.status !== 'needs-key';
    chip.hidden = !show;
    if (show) {
      $('balance').textContent = state.me.unlimited ? 'Unlimited' : `${tokens.short(tokens.left(state.me.credits, state.me))} tokens`;
      chip.classList.toggle('low', !state.me.unlimited && tokens.low(state.me.credits, state.me));
    }
  }

  /** Settings, Account: the plan and what is left on it, when the account has been read. */
  function renderPlanSummary() {
    const box = $('settings-plan');
    const me = state.engine.status !== 'needs-key' && state.me;
    box.hidden = !me;
    if (!me) return;
    box.innerHTML = `<dt>Plan</dt><dd>${esc(me.plan_name || me.plan || '–')}</dd>
      <dt>Tokens left</dt><dd>${me.unlimited ? 'Unlimited' : tokens.short(tokens.left(me.credits, me))}</dd>`;
  }

  /** The open model is a choice only on a site that has one (the server says so in open_model). */
  const openOffered = () => Boolean(state.me && state.me.open_model === true);
  function renderOpenChoice() {
    const offered = openOffered();
    $('allow-open-row').hidden = !offered;
    // Known not to be offered, and the open model was the saved choice: go back to the standard one.
    renderModel();
  }

  // ---------- the side panel: account and system monitor ----------
  // It starts closed until opened by the user. The monitor reads the system every 2 s while visible.
  const MONITOR = 'exyle.monitor';
  const SYSTEM_EVERY_MS = 2000;
  const monitorShown = () => state.panelOpen && !document.hidden && !$('app').classList.contains('connecting');
  /** Opens or closes the side panel. Only the person's own choice is remembered for the next start. */
  function setPanel(open, remember) {
    state.panelOpen = open;
    $('app').classList.toggle('no-panel', !open);
    $('toggle-panel').setAttribute('aria-pressed', String(open));
    $('tokens-chip').setAttribute('aria-expanded', String(open));
    if (remember) {
      try {
        localStorage.setItem(MONITOR, open ? 'open' : 'closed');
      } catch {}
    }
    syncSidebar();
    syncMonitor();
  }
  let systemTimer = 0;
  function syncMonitor() {
    if (!monitorShown()) {
      clearTimeout(systemTimer);
      systemTimer = 0;
    } else if (!systemTimer && !readingSystem) refreshSys();
  }

  // Each graph keeps one minute of readings. A gap of more than 10 s (the monitor was closed, or the window hidden)
  // starts it again, so it never draws a line across time it did not see.
  const traces = { cpu: [], memory: [], gpu: [] };
  function traceSvg(name, at, value, label) {
    const samples = traces[name];
    const previous = samples.at(-1);
    if (previous && (at <= previous.at || at - previous.at > 10000)) samples.length = 0;
    if (!Number.isFinite(value) || !Number.isFinite(at)) return '<div class="sys-trace dim small">Reading…</div>';
    samples.push({ at, value: Math.max(0, Math.min(100, value)) });
    while (samples[0].at < at - 60000) samples.shift();
    // Four units are left at each edge for the dot on the latest reading.
    const x = (time) => (248 - (at - time) * 244 / 60000).toFixed(1);
    const y = (pct) => (54 - pct / 2).toFixed(1);
    const points = samples.map((s) => `${x(s.at)},${y(s.value)}`).join(' ');
    return `<div class="sys-trace" data-trace="${name}" data-readings="${samples.length}">
      <svg viewBox="0 0 252 58" preserveAspectRatio="none" role="img" aria-label="${label} over the last minute, from 0 to 100 percent">
        <polygon points="${x(samples[0].at)},54 ${points} 248,54"/>
        <polyline points="${points}"/>
        <path d="M248 ${y(samples.at(-1).value)}h0"/>
      </svg>
    </div>`;
  }
  function graphMetric(label, name, at, value, detail, what) {
    return `<div class="sys-metric">
      <div class="sys-row">${label} <span class="dim small">Last 60 s</span><strong>${Number.isFinite(value) ? `${Math.round(value)}%` : '–'}</strong></div>
      ${traceSvg(name, at, value, what)}
      <div class="sys-sub dim small">${detail}</div>
    </div>`;
  }

  function memoryMeter(label, used, total, detail) {
    const pct = Math.max(0, Math.min(100, Math.round(used * 100 / total) || 0));
    return `<div class="sys-metric">
      <div class="sys-row">${label}<strong>${pct}%</strong></div>
      <div class="bar" aria-hidden="true"><span data-pct="${pct}"></span></div>
      <div class="sys-sub dim small">${detail}</div>
    </div>`;
  }
  const fmtDisk = (b) => (b >= 1024 ** 4 ? `${(b / 1024 ** 4).toFixed(2)} TB` : fmtBytes(b));
  const DISK_LEVELS = new Set(['ok', 'warn', 'low']);
  // Space on the disk with the user's folder: free space in the row, a bar that fills as the disk does,
  // amber when it is getting full and red when very little is left (levels set in main/disk.js).
  function diskMeter(d) {
    if (!d || !(d.total > 0)) return '';
    const level = DISK_LEVELS.has(d.level) ? d.level : 'ok';
    const pct = Math.max(0, Math.min(100, Math.round((d.used * 100) / d.total) || 0));
    const note = level === 'low' ? 'Very low on space · ' : level === 'warn' ? 'Getting full · ' : '';
    return `<div class="sys-metric disk ${level}">
      <div class="sys-row">Disk${d.label ? ` (${esc(d.label)})` : ''}<strong>${fmtDisk(d.free)} free</strong></div>
      <div class="bar" aria-hidden="true"><span data-pct="${pct}"></span></div>
      <div class="sys-sub dim small">${note}${fmtDisk(d.used)} used of ${fmtDisk(d.total)}</div>
    </div>`;
  }

  let readingSystem = false;
  async function refreshSys() {
    clearTimeout(systemTimer);
    systemTimer = 0;
    if (!monitorShown() || readingSystem) return;
    readingSystem = true;
    try {
      const s = await api.sysinfo();
      const mem = s.memory;
      const ex = s.exyle;
      const exTotal = (ex.appBytes || 0) + (ex.engineBytes || 0);
      const gpu = (s.gpus || [])[0];
      // Graphics card use comes from nvidia-smi (sysinfo.js); without it only the card's memory is shown.
      const gpuUse = gpu && gpu.load != null && Number.isFinite(Number(gpu.load)) ? Number(gpu.load) : null;
      $('system').innerHTML = `
        ${graphMetric('Processor', 'cpu', s.at, s.cpu.load == null ? NaN : Number(s.cpu.load), esc(s.cpu.name), 'Processor load')}
        ${graphMetric('RAM', 'memory', s.at, mem.total ? (mem.used * 100) / mem.total : NaN, `${fmtBytes(mem.used)} of ${fmtBytes(mem.total)} in use`, 'RAM in use')}
        ${diskMeter(s.disk)}
        ${gpu && gpuUse != null ? graphMetric('Graphics card', 'gpu', s.at, gpuUse, esc(gpu.name), 'Graphics card use') : ''}
        ${gpu ? memoryMeter('Graphics memory', gpu.usedMb, gpu.totalMb, `${fmtNum(gpu.usedMb)} of ${fmtNum(gpu.totalMb)} MB${gpuUse == null ? `<br>${esc(gpu.name)}` : ''}`) : ''}
        <div class="sys-metric exyle-memory">
          <div class="sys-row" title="Resident memory across app and agent processes. Shared pages can count more than once.">Exyle memory<strong>${fmtBytes(exTotal)}</strong></div>
          <dl>
            <dt>App</dt><dd>${fmtBytes(ex.appBytes)}</dd>
            <dt>Agent${ex.engineProcesses ? ` (${fmtNum(ex.engineProcesses)} ${ex.engineProcesses === 1 ? 'process' : 'processes'})` : ''}</dt><dd>${fmtBytes(ex.engineBytes)}</dd>
          </dl>
        </div>`;
      for (const b of $('system').querySelectorAll('[data-pct]')) b.style.width = `${Math.min(100, Number(b.dataset.pct) || 0)}%`;
      $('sys-at').textContent = new Date(s.at).toLocaleTimeString();
    } catch {
      $('sys-at').textContent = '';
      $('system').innerHTML = '<p class="dim small">System data unavailable. Trying again…</p>';
    } finally {
      readingSystem = false;
      if (monitorShown() && !systemTimer) systemTimer = setTimeout(refreshSys, SYSTEM_EVERY_MS);
    }
  }

  // ---------- settings ----------
  const CONTROL_HELP = {
    off: 'Exyle can read files but cannot change them or run commands.',
    ask: 'Exyle shows you each change or command and waits for approval.',
    always: 'Exyle changes files and runs commands without asking. Only use this in a folder you can afford to lose.',
  };
  function selectRadio(buttons, value) {
    for (const button of buttons) {
      const checked = (button.dataset.control || button.dataset.model) === value;
      button.tabIndex = checked ? 0 : -1;
      button.setAttribute('aria-checked', String(checked));
    }
  }
  let pendingControl = 'ask';
  function setControlButtons(c) {
    const reason = controlLockReason();
    pendingControl = reason ? controlNow() : c;
    const buttons = document.querySelectorAll('#control .seg-btn');
    for (const button of buttons) button.disabled = Boolean(reason);
    selectRadio(buttons, pendingControl);
    $('control-help').textContent = [CONTROL_HELP[pendingControl], reason].filter(Boolean).join(' ');
    $('control-help').dataset.control = pendingControl;
  }

  // A live link to the relay makes this computer available. Only a device actually watching counts as connected.
  function renderRemoteChip() {
    const r = state.remote || {};
    const on = Boolean(state.settings?.remote);
    const watching = r.linked ? r.phones || 0 : 0;
    const again = remoteNeedsSignIn(r);
    const status = watching ? (watching === 1 ? '1 device connected now.' : `${watching} devices connected now.`) :
      !on ? 'Currently off.' : state.engine.status === 'needs-key' ? 'Sign in to enable remote control.' :
      again ? 'Sign out in Account, then sign in again to enable remote control.' :
      !r.linked ? (r.error ? 'Remote control is unavailable. Retrying…' : 'Connecting to exyle.ai…') :
      'Available. No devices connected.';
    $('remote-help').textContent = status;
    $('remote-help').title = r.error || '';
    $('remote-help').classList.toggle('watching', watching > 0);
    // Watching another computer must never conceal an incoming controller here.
    $('remote-mark').hidden = !watching && (!on || !!otherPC() || state.engine.status === 'needs-key');
    $('remote-mark').classList.toggle('live', watching > 0);
    $('remote-mark').classList.toggle('warn', again);
    $('remote-mark-text').textContent = again ? 'Sign in again' : !r.linked ? 'Connecting' : watching ? 'Connected' : 'Remote ready';
    $('remote-mark').title = `Remote control of this computer. ${status} Open settings.`;
    $('remote-mark').setAttribute('aria-label', $('remote-mark').title);
    $('remote-count').textContent = watching ? String(watching) : '';
    $('remote-count').hidden = !watching;
  }

  /** True when exyle.ai answered that remote control needs a fresh sign-in by the app (remote.js app_key_only). */
  const remoteNeedsSignIn = (r) => Boolean(r && r.on && !r.linked && /sign in again/i.test(r.error || ''));

  /** Remote control: the title bar says when a phone is connected; Settings says how the link is doing. */
  function renderRemote(r) {
    r = r || {};
    state.remote = r;
    renderRemoteChip();
    $('remote-chip').hidden = !(r.linked && r.phones > 0);
  }

  function openSettings() {
    if ($('settings').open) return;
    showError('settings-error', '');
    $('allow-open').checked = Boolean(state.me?.allow_open);
    $('allow-open').disabled = !openOffered();
    $('signout').hidden = state.engine.status === 'needs-key';
    $('show-browser').checked = !!state.settings.showBrowser;
    $('show-browser').disabled = Boolean(otherPC());
    $('remote-on').checked = !!state.settings.remote;
    renderRemoteChip();
    $('error-counts').checked = !!state.settings.errorCounts;
    $('notify-done').checked = state.settings.notifyDone !== false;
    $('notify-ask').checked = state.settings.notifyAsk !== false;
    if (window.exyleNotify) window.exyleNotify.setChoice(state.settings.chime || 'default');
    $('quick-ask').value = state.settings.quickAsk || '';
    showError('quick-ask-error', '');
    renderQuickKey();
    const loginItem = state.platform === 'win32' || state.platform === 'darwin';
    $('start-at-login-row').hidden = !loginItem;
    $('start-at-login-head').hidden = !loginItem;
    $('start-at-login').checked = state.settings.startAtLogin !== false;
    $('set-folder').value = state.settings.workspace || '';
    $('set-folder-open').disabled = Boolean(otherPC()) || !state.settings.workspace;
    $('set-folder-pick').disabled = Boolean(otherPC());
    setControlButtons(controlNow());
    renderPlanSummary();
    window.exyleAppearance.begin(async (action) => {
      if (otherPC()) throw new Error('Switch to this computer before restarting its agent.');
      if (anySwarmLive()) throw new Error('Finish or stop the active swarm before restarting the agent.');
      if (state.creating || state.permissions.size) throw new Error('Wait for tasks to start and answer pending requests before restarting the agent.');
      return okToRestartAgent(action);
    });
    $('settings').showModal();
  }

  /** Shortcuts tab: the Quick Ask key in effect. */
  function renderQuickKey(key = state.settings && state.settings.quickAsk) {
    $('shortcut-quick-key').textContent = key ? `${key.replace('Control', 'Ctrl').replace(/\+/g, ' + ')}: new chat from anywhere` : 'Off (turn it on in General)';
  }

  async function saveSettings() {
    const dialog = $('settings');
    window.exyleAppearance.saving(true);
    showError('settings-error', '');
    showError('quick-ask-error', '');
    try {
      const changingControl = !controlLockReason() && pendingControl !== controlNow();
      const changingBrowser = $('show-browser').checked !== !!state.settings.showBrowser;
      if ((changingControl || changingBrowser) && !(await window.exyleAppearance.beforeRestart('Changing these settings'))) return;
      state.settings = await api.setSettings({
        ...(changingControl && { control: pendingControl }),
        ...(changingBrowser && { showBrowser: $('show-browser').checked }),
        remote: $('remote-on').checked, errorCounts: $('error-counts').checked,
        notifyDone: $('notify-done').checked, notifyAsk: $('notify-ask').checked, chime: window.exyleNotify ? window.exyleNotify.choice() : 'default', quickAsk: $('quick-ask').value,
        startAtLogin: $('start-at-login').checked,
      });
      renderQuickKey();
      renderFolder();
      renderModel();
      renderRemoteChip();
      if (!$('allow-open').disabled && $('allow-open').checked !== !!state.me?.allow_open) await api.setOpen($('allow-open').checked);
      // The theme and motion choices previewed in Appearance are kept (appearance.js).
      window.exyleAppearance.save();
      dialog.close();
      refreshMe();
    } catch (e) {
      const message = errorText(e);
      if (message.startsWith('Quick Ask: ')) {
        showError('quick-ask-error', message.slice(11));
        $('general-tab').click();
        $('quick-ask').setAttribute('aria-invalid', 'true');
      } else showError('settings-error', message);
    } finally {
      window.exyleAppearance.saving(false);
      if (!$('quick-ask-error').hidden) $('quick-ask').focus();
    }
  }

  // A change restarts this computer's entire engine. Never show a pending choice as an active policy.
  const controlNow = () => otherPC() ? otherPC().control || 'remote' : state.settings.control || 'always';
  function controlLockReason() {
    if (otherPC()) return `Change permissions on ${otherPC().name}.`;
    if (state.changingControl) return 'Applying permissions…';
    if (state.permissions.size) return 'Answer pending requests to change permissions.';
    if (state.creating || loops.size || anySwarmLive() || [...state.status.keys()].some(busySession)) return 'Finish or stop all tasks to change permissions.';
    if (state.engine.status === 'starting') return 'Wait for the agent to start.';
    return '';
  }
  function renderControl() {
    const select = $('control-quick');
    const reason = controlLockReason();
    const label = `Permissions for all tasks on ${otherPC()?.name || 'this computer'}`;
    select.value = controlNow();
    select.disabled = Boolean(reason);
    select.setAttribute('aria-label', label);
    select.setAttribute('aria-description', reason || CONTROL_HELP[controlNow()] || '');
    $('control-chip').title = [label, reason || CONTROL_HELP[controlNow()]].filter(Boolean).join('. ');
    $('tool-note').textContent = reason || (controlNow() === 'off' ? 'Read only also disables web search and media tools.' : '');
    $('tool-note').hidden = !$('tool-note').textContent;
    for (const starter of document.querySelectorAll('button[data-place="chat"][data-prompt]')) {
      const blocked = controlNow() === 'off';
      starter.setAttribute('aria-disabled', String(blocked));
      starter.title = blocked ? 'Read only disables this tool. Open Task options to change permissions.' : 'Review the prompt before sending';
    }
    if ($('settings').open) setControlButtons(pendingControl);
  }

  function setModel(m) {
    state.model = m;
    renderModel();
    api.setSettings({ model: state.model });
  }
  async function setMode(a) {
    state.settings = await api.setSettings({ agent: a });
    renderMode();
    renderPlace();
    renderThread();
  }

  function renderFolder() {
    const parts = String(state.settings.workspace || '').split(/[\\/]/).filter(Boolean);
    $('folder-path').textContent = parts[parts.length - 1] || 'Choose folder';
    renderControl();
    $('folder').title = `${state.settings.workspace}\nClick to change.`;
  }

  /** Opening another folder restarts the agent, which stops every task still working there or in a chat: ask first. */
  async function okToRestartAgent(doing) {
    const working = state.sessions.filter((s) => (busySession(s.id) || loops.has(s.id)) && !s.linked).length;
    if (!working) return true;
    return confirmBox({
      title: working === 1 ? 'Stop the task that is working?' : `Stop the ${working} tasks that are working?`,
      text: `${doing} restarts the agent, which stops ${working === 1 ? 'the task that is still working' : `the ${working} tasks still working`}. You can open ${working === 1 ? 'it' : 'them'} again afterwards and carry on.`,
      yes: working === 1 ? 'Stop it and go on' : 'Stop them and go on',
    });
  }

  async function pickFolder() {
    const errorBox = $('settings').open ? 'settings-error' : 'composer-error';
    try {
      if (!(await okToRestartAgent('Opening another folder'))) return;
      const path = await api.pickWorkspace();
      if (!path || state.settings.workspace === path) return;
      $('set-folder').value = state.settings.workspace = path;
      renderFolder();
      // Changing folders restarts the agent. Keep each task's draft with that task.
      state.messages.clear();
      state.permissions.clear();
      state.status.clear();
      state.runStart.clear();
      state.sessions = [];
      state.settings = (await api.state()).settings;
      newTask('project');
      await loadSessions();
    } catch (e) {
      showError(errorBox, errorText(e));
    }
  }

  /** Open a project from the sidebar's list, or close the open one (dir ''). The agent restarts in it. */
  async function switchProject(dir) {
    if (!(await okToRestartAgent(dir ? `Opening the folder ${folderName(dir)}` : 'Closing the folder'))) return;
    try {
      await api.switchProject(dir);
      state.settings = (await api.state()).settings;
      $('set-folder').value = state.settings.workspace || '';
      renderFolder();
      state.messages.clear();
      state.permissions.clear();
      state.status.clear();
      state.runStart.clear();
      state.sessions = [];
      newTask(dir ? 'project' : 'chat');
      await loadSessions();
    } catch (e) {
      showError('composer-error', errorText(e));
      // A folder that is gone has been taken off the list of projects: the sidebar follows.
      try {
        state.settings = (await api.state()).settings;
      } catch {}
      renderTasks();
    }
  }

  // ---------- Swarm: one task split across several agents (main/swarm.js; the viewer, card and button: swarm-view.js) ----------
  const view = window.exyleSwarmView || null;
  const SWARM_LIVE = new Set(['planning', 'review', 'running', 'replanning', 'checking', 'summarizing']);
  const SWARM_HOLD = 'Swarm is working: wait or stop it';
  const SWARM_ID = /^swm_[\w-]{4,80}$/;
  const SWARM_KEY = 'exyle.swarm.on';
  /** Whether Swarm is on, per task (remembered in this window's storage); swarmNew is the chip of a task not made yet. */
  const swarmChips = (() => {
    try {
      const v = JSON.parse(localStorage.getItem(SWARM_KEY) || '{}');
      return v && typeof v === 'object' ? v : {};
    } catch {
      return {};
    }
  })();
  let swarmNew = false;
  const swarmStarting = new Set(); // tasks whose swarm:start has not answered yet
  const swarmAsked = new Set(); // swarms asked of main once for a card (an older one, after a restart)
  let swarmButton = null; // the title bar button of the open task's working swarm

  const swarmWanted = (sid) => (sid ? swarmChips[sid] === true : swarmNew);
  function setSwarmWanted(sid, on) {
    if (!sid) {
      swarmNew = Boolean(on);
      return;
    }
    if (on) swarmChips[sid] = true;
    else delete swarmChips[sid];
    const keys = Object.keys(swarmChips);
    for (const k of keys.slice(0, Math.max(0, keys.length - 300))) delete swarmChips[k];
    try {
      localStorage.setItem(SWARM_KEY, JSON.stringify(swarmChips));
    } catch {}
  }
  /** A plan that is on (as main/swarm-ipc.js tierOf reads /v1/me), or an unlimited account; unknown until read. */
  function swarmPaid() {
    const me = state.me;
    if (!me) return true;
    if (me.unlimited === true) return true;
    return String(me.plan || 'free') !== 'free' && !['canceled', 'incomplete_expired'].includes(String(me.plan_status || ''));
  }
  /** Whether a swarm started now only reads, as main/swarm.js start() decides it: Read only, Plan, or Chat picked in a folder. */
  const swarmReads = () => controlNow() === 'off' || modeNow() === 'plan' || (modeNow() === 'chat' && placeNow() !== 'chat');
  /** Why Swarm cannot be used here and now, or '' when it can. */
  function swarmBlock() {
    if (!api.swarm || otherPC()) return 'Swarm runs on this computer only';
    const sess = state.current && state.sessions.find((x) => x.id === state.current);
    if (modelNow().startsWith('linked:') || (sess && sess.linked)) return 'Swarm works with Exyle models only';
    if (!swarmPaid()) return 'Swarm needs a paid plan';
    return '';
  }
  /** The task's swarm that is still at work (the newest), or null. */
  function swarmLive(sid) {
    if (!sid) return null;
    let best = null;
    for (const s of state.swarms.values()) if (s.sessionId === sid && SWARM_LIVE.has(s.phase) && (!best || s.startedAt > best.startedAt)) best = s;
    return best;
  }
  /**
   * Why the attached files keep a swarm from starting, or '' when they do not: its agents can open only files inside
   * the task's folder (a chat has none of its own), so anything attached from elsewhere must go first.
   */
  function swarmUnreadable(sid) {
    if (!state.attachments.length) return '';
    const where = sid ? whereOf(sid) : state.where === 'project' && hasProject() ? 'project' : 'chat';
    if (where !== 'project' || !hasProject()) return 'Swarm cannot open attached files in a chat. Remove them, or turn Swarm off.';
    const inside = (a) => {
      const p = String((a && a.path) || '');
      return Boolean(p) && window.exylePaths.inFolder(p, state.settings.workspace) !== p;
    };
    return state.attachments.every(inside) ? '' : 'Swarm opens only files inside the project folder. Remove the files from elsewhere, or turn Swarm off.';
  }
  const swarmHolds = (sid) => Boolean(sid) && (swarmStarting.has(sid) || Boolean(swarmLive(sid)));
  const anySwarmLive = () => swarmStarting.size > 0 || [...state.swarms.values()].some((s) => SWARM_LIVE.has(s.phase));
  /** The swarm a message started (main tags the person's message, and the summary's hidden one, with its id). */
  function swarmOfMessage(m) {
    for (const p of m.parts.values()) {
      const id = p && p.metadata && p.metadata.swarm;
      if (typeof id === 'string' && SWARM_ID.test(id)) return id;
    }
    return '';
  }
  // The card's place in the conversation: renderThread makes the empty slot, fillSwarmSlots puts the card in, and the
  // patch leaves what is inside alone (data-own), so streaming never wipes it.
  const swarmSlot = (id) => `<div class="swarm-slot" data-key="swarm-${esc(id)}" data-swarm="${esc(id)}" data-own="swarm"></div>`;
  function fillSwarmSlots(thread) {
    if (!view) return;
    for (const slot of thread.querySelectorAll('.swarm-slot[data-swarm]')) {
      if (slot.firstElementChild) continue;
      const id = slot.dataset.swarm;
      const snap = state.swarms.get(id);
      if (snap) slot.append(view.card(snap));
      else if (api.swarm && !swarmAsked.has(id)) {
        swarmAsked.add(id);
        api.swarm.get(id).then((s) => s && swarmUpdate(s)).catch(() => {});
      }
    }
  }

  function renderSwarmChip() {
    const chip = $('swarm-chip');
    if (!chip) return;
    const block = swarmBlock();
    const on = !block && swarmWanted(state.current);
    chip.hidden = !api.swarm || Boolean(otherPC());
    chip.setAttribute('aria-pressed', String(on));
    $('task-options').classList.toggle('swarm-on', on);
    $('swarm-note').textContent = !on ? '' : swarmReads() ? 'Agents only look things up here: the mode or approval setting is read only.' : 'Several agents will use your Exyle allowance.';
    chip.setAttribute('aria-disabled', String(Boolean(block)));
    chip.title = block ? `${block}.` : on ? 'Swarm is on: your next message is split across several agents that work at once. Click to turn it off.' : 'Swarm: several agents do a big task at once, with files, commands, the web, the browser, your apps and pictures. They follow your approval setting.';
  }
  /** "Swarm 3/8" in the title bar while a swarm works in the open task (next to the update pill); it opens the viewer. */
  function renderSwarmButton() {
    const snap = view && swarmLive(state.current);
    if (swarmButton && (!snap || swarmButton.dataset.swarm !== snap.id)) {
      swarmButton.remove();
      swarmButton = null;
    }
    if (!snap || swarmButton) return;
    swarmButton = view.titleButton(snap);
    const bar = document.querySelector('.titlebar .tb-actions');
    const pill = bar && bar.querySelector('.update-pill');
    if (pill) pill.after(swarmButton);
    else if (bar) bar.prepend(swarmButton);
  }

  /** A snapshot from main (swarm:update, or an answer to a call): the viewer, card and button, then the window. */
  function swarmUpdate(snap) {
    if (!snap || typeof snap !== 'object' || typeof snap.id !== 'string' || !snap.id) return;
    const was = state.swarms.get(snap.id);
    state.swarms.set(snap.id, snap);
    if (view) view.update(snap);
    if (was && was.phase === snap.phase && (was.waiting || 0) === (snap.waiting || 0)) return;
    renderTasks();
    if (snap.sessionId === state.current) renderThread();
  }
  /** The swarms main knows (this run's and earlier ones), so their cards show in their tasks. */
  async function loadSwarms() {
    if (!api.swarm || otherPC()) return;
    try {
      for (const s of (await api.swarm.list('')) || []) if (!state.swarms.has(s.id)) swarmUpdate(s);
    } catch {}
  }
  const ipcError = (e) => errorText({ message: String((e && e.message) || e || '').replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, '') });

  /** The message starts a swarm in the task: main puts it in the task as the person's message and plans the parts. */
  async function startSwarm(sid, text, files) {
    const note = files.length ? `\n\nAttached files (open them with your tools):\n${files.map((f) => `- ${f.path}`).join('\n')}` : '';
    swarmStarting.add(sid);
    renderTasks();
    renderThread();
    try {
      swarmUpdate(await api.swarm.start({ sessionId: sid, text: text + note, where: whereOf(sid), agent: modeNow(), model: modelNow(), approval: controlNow(), limits: {} }));
    } catch (e) {
      state.errors.set(sid, ipcError(e));
      if (sid === state.current && !$('input').value && !state.attachments.length) {
        $('input').value = text;
        $('input').dispatchEvent(new Event('input'));
        state.attachments = files;
        renderAttachments();
      }
    } finally {
      swarmStarting.delete(sid);
    }
    renderTasks();
    renderThread();
    $('thread').scrollTop = $('thread').scrollHeight;
  }

  // The composer's Stop for a swarm: one press asks, a second within 3 seconds stops every agent (as the viewer's Stop).
  // The first press is for that swarm only: in another task, or once it has ended, the next press asks again.
  const SWARM_STOP_ASK = 'Press Stop again to stop the swarm.';
  let swarmStopArmed = ''; // the id of the swarm the first press was for
  let swarmStopTimer = 0;
  function disarmSwarmStop() {
    if (!swarmStopArmed) return;
    swarmStopArmed = '';
    clearTimeout(swarmStopTimer);
    if ($('composer-error').textContent === SWARM_STOP_ASK) showError('composer-error', '');
  }
  async function swarmStopPressed(swarm) {
    clearTimeout(swarmStopTimer);
    if (swarmStopArmed !== swarm.id) {
      swarmStopArmed = swarm.id;
      showError('composer-error', SWARM_STOP_ASK);
      swarmStopTimer = setTimeout(() => {
        disarmSwarmStop();
        renderThread();
      }, 3000);
      renderThread();
      return;
    }
    swarmStopArmed = '';
    showError('composer-error', '');
    try {
      swarmUpdate(await api.swarm.cancel(swarm.id));
    } catch (e) {
      showError('composer-error', ipcError(e));
    }
    renderThread();
  }

  /** The viewer shows the open task's swarm: opening another task (or computer) closes it, so that task shows. */
  function closeSwarmView() {
    if (view && view.isOpen()) view.close();
  }
  /** The viewer over the main column; its buttons, the card's and the title button's call main through these. */
  function mountSwarmView() {
    if (!view) return;
    const call = async (p) => {
      try {
        swarmUpdate(await p);
      } catch (e) {
        showError('composer-error', ipcError(e));
        throw e; // the viewer gives its buttons back
      }
    };
    view.mount($('main'), {
      onApprove: (id) => call(api.swarm.approve(id)),
      onCancel: (id) => call(api.swarm.cancel(id)),
      onStop: (id) => call(api.swarm.stop(id)),
      onResume: (id) => call(api.swarm.resume(id)),
      // A row opened in an agent's list: what that step did. The viewer shows a refusal in the row itself.
      onDetail: (id, agentId, item) => api.swarm.detail(id, agentId, item),
      onStopAgent: (id, agentId) => call(api.swarm.stopAgent(id, agentId)),
      // A message to one agent, or ('') to the whole swarm; and a part that did not finish, once more.
      onTell: (id, agentId, text) => call(api.swarm.tell(id, agentId, text)),
      onRetry: (id, agentId) => call(api.swarm.retry(id, agentId)),
      // A yes this once or a no: the window never answers an agent's request for good ("Always allow").
      onAnswer: (id, _agentId, permissionId, reply) => call(api.swarm.answer(id, permissionId, reply === 'once' ? 'once' : 'reject')),
      onAllowCommands: (id) => call(api.swarm.allowCommands(id, true)),
      // The viewer keeps only the last 24 swarms it was given; the window has them all, and hands it the one it opens
      // (loadSwarms gives it up to 50 earlier ones, so the newest would otherwise open as "Waiting for the swarm").
      onOpen: (id) => {
        const snap = state.swarms.get(id);
        if (snap) view.update(snap);
      },
      onClose: () => {},
    });
  }

  // ---------- copying ----------
  async function copyText(text) {
    try {
      await api.copyText(text);
      return true;
    } catch {
      return false;
    }
  }

  // ---------- wiring ----------
  function wire() {
    // The theme button and its menu are appearance.js's.
    compactWindow.addEventListener('change', syncSidebar);
    $('tokens-chip').addEventListener('click', () => $('toggle-panel').click());
    $('toggle-side').addEventListener('click', () => showSidebar($('app').classList.contains('no-side')));
    $('quick-settings').addEventListener('click', openSettings);
    $('input').addEventListener('paste', pastePictures);
    $('model').addEventListener('change', () => setModel($('model').value));
    $('task-options').addEventListener('click', () => showTaskTools($('task-tools').hidden));
    $('mode').addEventListener('change', () => setMode($('mode').value));
    $('restart').addEventListener('click', async () => {
      $('restart').disabled = true;
      try { await api.restartEngine(); } catch (e) { $('engine-message').textContent = errorText(e); }
      finally { $('restart').disabled = false; }
    });
    document.addEventListener('keydown', (e) => {
      const radio = e.target.closest('[role="radio"]');
      if (radio && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
        e.preventDefault();
        const buttons = [...radio.parentNode.querySelectorAll('[role="radio"]')];
        const step = ['ArrowRight', 'ArrowDown'].includes(e.key) ? 1 : -1;
        const next = buttons[(buttons.indexOf(radio) + step + buttons.length) % buttons.length];
        next.focus();
        next.click();
        return;
      }
      if ($('settings').open || $('theme-picker').matches(':popover-open') || e.isComposing) return;
      // Escape closes the side panel, and that is remembered for the next start, so not when the key was meant for
      // something in front of it: a dialog (the voice notice, an update), a menu or an open list of choices.
      if (e.key === 'Escape' && !e.defaultPrevented && state.panelOpen && !$('app').classList.contains('connecting') && !document.querySelector('dialog:modal, :popover-open, select:open')) {
        // The focus moves to the panel's button only from the panel itself (hidden now), its grip, or nowhere: a
        // message being typed, or a call's Mute and End, keep it (the monitor is open by default in a wide window).
        const from = document.activeElement;
        const lost = !from || from === document.body || $('panel').contains(from) || from === $('panel-grip');
        $('toggle-panel').click();
        if (lost) $('toggle-panel').focus();
      }
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.repeat) return;
      const key = e.key.toLowerCase();
      if (key === ',') openSettings();
      else if (!ready()) return;
      else if (key === 'b') $('toggle-side').click();
      else if (key === 'n') {
        pendingTask = null;
        newTask('chat');
      }
      else if (key === 'k') {
        showSidebar(true);
        $('search').focus();
        $('search').select();
      } else return;
      e.preventDefault();
    });
    $('new-task').addEventListener('click', () => {
      pendingTask = null;
      newTask('chat');
    });
    $('open-folder').addEventListener('click', pickFolder);
    $('composer').addEventListener('submit', (e) => {
      e.preventDefault();
      if (!$('input').value.trim()) return $('input').focus();
      send($('input').value);
    });
    const autosize = () => {
      const el = $('input');
      el.style.height = 'auto';
      if (el.value) el.style.height = `${Math.min(220, el.scrollHeight)}px`;
      $('starters').inert = Boolean(el.value.trim());
    };
    $('input').addEventListener('input', autosize);
    // The round button follows the message box: empty, it starts a voice chat; with text or a file, it sends
    // (styles.css, .composer.empty). The text is also set by code in many places (drafts, skills, a resumed task),
    // so the box's own value setter keeps the class up to date too.
    const box = $('input');
    const value = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
    Object.defineProperty(box, 'value', {
      configurable: true,
      get() {
        return value.get.call(this);
      },
      set(v) {
        value.set.call(this, v);
        syncEmpty();
      },
    });
    box.addEventListener('input', syncEmpty);
    syncEmpty();
    $('input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        $('composer').requestSubmit();
      }
    });
    // Dictation: the microphone button records, and the words go into the box (dictation-ui.js, main/dictation.js).
    // The round voice-chat button beside it is a conversation; this one only writes.
    if (window.ExyleDictation && api.dictation) {
      window.ExyleDictation.attach({
        composer: $('composer'), input: $('input'), button: $('dictate'),
        adapter: window.ExyleDictation.desktopAdapter(api.dictation), worklet: 'voice-worklet.js',
      });
    } else {
      $('dictate').hidden = true;
    }
    $('stop').addEventListener('click', async () => {
      if (!state.current) return;
      const swarm = swarmLive(state.current);
      if (swarm) return swarmStopPressed(swarm);
      try {
        await stopTask(state.current);
      } catch (e) {
        showError('composer-error', errorText(e));
      }
    });
    // Pictures and videos in the conversation: Save, Open, Show in folder (main/media-ipc.js).
    // A drag to select text holds the conversation still until the mouse is let go (renderThread, scheduleRender).
    $('thread').addEventListener('pointerdown', (e) => {
      if (e.button === 0 && e.pointerType === 'mouse') pressedAt = Date.now();
    });
    for (const type of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(type, letGo);
    $('thread').addEventListener('click', (e) => {
      const b = e.target.closest('[data-media-do]');
      const fig = b && b.closest('[data-media]');
      if (!fig) return;
      const name = fig.dataset.media;
      const run = { save: api.mediaSave, open: api.mediaOpen, show: api.mediaShow }[b.dataset.mediaDo];
      if (run) run(name).catch((err) => showError('composer-error', errorText(err)));
    });
    document.querySelectorAll('button.starter').forEach((b) => b.addEventListener('click', () => {
      if (b.dataset.voice) return $('talk').click();
      if (b.getAttribute('aria-disabled') === 'true') {
        showTaskTools(true);
        $('task-options').focus();
        return;
      }
      $('input').value = b.dataset.prompt;
      autosize();
      $('input').focus();
    }));
    // An Activity group the person opens, or opens a step of, stays open once its answer is done; one they close
    // folds (agentHtml). A click on a summary toggles its disclosure right after this, so `open` is still the old state.
    $('thread').addEventListener('click', (e) => {
      const head = e.target.closest('summary');
      const group = head && head.closest('details.activity[data-group]');
      if (!group) return;
      const opening = !head.parentElement.open;
      if (opening) keptOpen.add(group.dataset.group);
      else if (head.parentElement === group) keptOpen.delete(group.dataset.group);
    });
    $('thread').addEventListener('click', async (e) => {
      // A step opened near the bottom scrolls into view.
      const disclosure = e.target.closest('.tool > summary, .thinking > summary')?.parentElement;
      if (disclosure && !disclosure.open) requestAnimationFrame(() => {
        if (disclosure.isConnected && disclosure.open) disclosure.scrollIntoView({ block: 'nearest' });
      });
      const copy = e.target.closest('button[data-copy-code]');
      if (copy) {
        const code = copy.closest('.codeblock').querySelector('pre code');
        copy.disabled = true;
        const ok = await copyText(code ? code.textContent : '');
        copy.textContent = ok ? 'Copied' : 'Copy failed';
        copy.disabled = false;
        setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
        return;
      }
      const restore = e.target.closest('button[data-undo], button[data-redo]');
      if (restore && state.current) {
        const sid = state.current;
        restore.disabled = true;
        try {
          await restoreTurn(sid, restore.dataset.undo ?? null);
        } catch (err) {
          if (state.current === sid) showError('composer-error', errorText(err));
        } finally {
          restore.disabled = false;
        }
        return;
      }
      const btn = e.target.closest('button[data-reply]');
      if (!btn) return;
      const card = btn.closest('.perm');
      if (card) await replyToApproval(card.dataset.id, btn.dataset.reply);
    });
    $('folder').addEventListener('click', pickFolder);
    $('trust-other').addEventListener('click', pickFolder);
    $('trust-yes').addEventListener('click', async () => {
      $('trust-yes').disabled = true;
      try {
        await api.trustFolder();
      } catch (e) {
        showError('trust-error', errorText(e));
      } finally {
        $('trust-yes').disabled = false;
      }
    });
    $('open-settings').addEventListener('click', openSettings);
    document.querySelectorAll('#control .seg-btn').forEach((b) => b.addEventListener('click', () => setControlButtons(b.dataset.control)));
    $('settings-save').addEventListener('click', saveSettings);
    $('set-folder-pick').addEventListener('click', pickFolder);
    $('set-folder-open').addEventListener('click', () => api.openWorkspace());
    $('toggle-panel').addEventListener('click', () => setPanel(!state.panelOpen, true));
    // A minimized or hidden window reads nothing.
    document.addEventListener('visibilitychange', syncMonitor);
    $('refresh-me').addEventListener('click', refreshMe);

    // Tasks: clicks, search
    $('active-filter').addEventListener('click', () => {
      activeOnly = !activeOnly;
      $('search').value = state.search = '';
      renderTasks();
    });
    $('search').addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Escape' && $('search').value) {
        e.preventDefault();
        $('search').value = state.search = '';
        renderTasks();
      } else if (e.key === 'ArrowDown' || (e.key === 'Enter' && state.search.trim())) {
        e.preventDefault();
        const first = $('tasks').querySelector('.task-btn, button[data-project]');
        if (e.key === 'Enter') first?.click();
        else first?.focus();
      }
    });
    $('tasks').addEventListener('click', (e) => {
      const result = e.target.closest('.result');
      if (result) {
        const { action, setting, command } = result.dataset;
        $('search').value = state.search = '';
        renderTasks();
        if (setting) {
          openSettings();
          $(setting).click();
          $(setting).focus();
        } else if (command) {
          const input = $('input');
          input.value = '/' + command + ' ' + input.value;
          input.dispatchEvent(new Event('input'));
          input.focus();
        } else if (action) $(action).click();
        return;
      }
      const fold = e.target.closest('button[data-fold]');
      if (fold) {
        setFolded(fold.dataset.fold, fold.getAttribute('aria-expanded') === 'true');
        return renderTasks();
      }
      if (e.target.closest('[data-rename-input]')) return;
      const rename = e.target.closest('[data-rename]');
      if (rename) return startRename(rename.dataset.rename);
      const close = e.target.closest('[data-archive]');
      if (close) return archiveTask(close.dataset.archive);
      const closeKept = e.target.closest('[data-archive-kept]');
      if (closeKept) return archiveKept(closeKept.dataset.archiveKept, closeKept.dataset.archiveDir);
      if (e.target.closest('[data-show-archived]')) {
        localStorage.setItem(SHOW_ARCHIVED, localStorage.getItem(SHOW_ARCHIVED) === '1' ? '0' : '1');
        return renderTasks();
      }
      const back = e.target.closest('[data-unarchive]');
      if (back) return unarchive(back.dataset.unarchive, true);
      const bin = e.target.closest('[data-delete]');
      if (bin) return deleteTask(bin.dataset.delete);
      const kept = e.target.closest('[data-kept-session]');
      if (kept) return openProjectTask(kept.dataset.keptProject, kept.dataset.keptSession);
      if (e.target.closest('button')) pendingTask = null;
      const b = e.target.closest('[data-session]');
      if (b) return openSession(b.dataset.session);
      const proj = e.target.closest('[data-project]');
      if (proj) return switchProject(proj.dataset.project);
      if (e.target.closest('[data-close-project]')) return switchProject('');
      if (e.target.closest('[data-new-in]')) {
        setFolded(foldKey(state.settings.workspace), false); // the new task shows under its folder
        return newTask('project');
      }
    });
    // Renaming in a row: Enter saves, Esc cancels, leaving the field saves. F2 or a double-click on a task starts it;
    // Delete on a task closes it (Undo in the note below the list).
    $('tasks').addEventListener('input', (e) => {
      if (renaming && e.target.matches('[data-rename-input]')) renaming.draft = e.target.value;
    });
    $('tasks').addEventListener('focusout', (e) => {
      if (redrawingTasks || !renaming || !e.target.matches('[data-rename-input]') || !e.target.isConnected) return;
      // After the click that moved the focus has landed (on another task, say), so it is not lost in the redraw.
      const sid = renaming.sid;
      setTimeout(() => {
        if (renaming && renaming.sid === sid) finishRename(true);
      }, 0);
    });
    $('tasks').addEventListener('dblclick', (e) => {
      const row = e.target.closest('.task-btn[data-session]');
      if (row) startRename(row.dataset.session);
    });
    $('tasks').addEventListener('keydown', (e) => {
      if (e.target.matches('[data-rename-input]')) {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          finishRename(true, true);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          finishRename(false, true);
        }
        return;
      }
      const row = e.target.closest('.task-btn[data-session]');
      if (!row || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === 'F2') {
        e.preventDefault();
        startRename(row.dataset.session);
      } else if (e.key === 'Delete') {
        e.preventDefault();
        archiveTask(row.dataset.session);
      }
    });
    $('side-note-undo').addEventListener('click', () => {
      const undo = sideNoteUndo;
      sideNoteUndo = null;
      clearTimeout(sideNoteTimer);
      $('side-note').hidden = true;
      if (undo) undo();
    });
    // On a chevron, Left folds and Right unfolds (as in a tree); Enter and Space toggle, as on any button.
    $('tasks').addEventListener('keydown', (e) => {
      const fold = e.target.closest && e.target.closest('button[data-fold]');
      if (!fold || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') || e.altKey || e.ctrlKey || e.metaKey) return;
      const shut = e.key === 'ArrowLeft';
      e.preventDefault();
      if ((fold.getAttribute('aria-expanded') === 'false') === shut) return;
      setFolded(fold.dataset.fold, shut);
      renderTasks();
    });
    $('search').addEventListener('input', () => {
      state.search = $('search').value;
      renderTasks();
    });

    // Attachments
    $('attach').addEventListener('click', async () => {
      const files = await api.pickFiles();
      // A document that could not be read says why, and is not attached.
      const problems = (files || []).filter((f) => f.problem).map((f) => f.problem);
      for (const f of files || []) if (!f.problem && !state.attachments.some((a) => a.path === f.path)) state.attachments.push(f);
      showError('composer-error', problems.join(' '));
      renderAttachments();
      $('input').focus();
    });
    $('attachments').addEventListener('click', (e) => {
      const b = e.target.closest('[data-unattach]');
      if (!b) return;
      state.attachments.splice(Number(b.dataset.unattach), 1);
      renderAttachments();
    });

    // Applying a global policy never answers an individual approval.
    $('control-quick').addEventListener('change', async () => {
      const value = $('control-quick').value;
      if (controlLockReason() || value === controlNow() || !Object.hasOwn(CONTROL_HELP, value)) return renderControl();
      showError('composer-error', '');
      state.changingControl = true;
      renderThread();
      try {
        state.settings = await api.setSettings({ control: value });
      } catch (e) {
        showError('composer-error', errorText(e));
      } finally {
        state.changingControl = false;
        renderThread();
      }
    });

    // Sign in through the browser
    const showConnectError = (msg) => showError('connect-error', msg);
    $('signin').addEventListener('click', async () => {
      showConnectError('');
      $('signin').disabled = true;
      try {
        const r = await api.signIn();
        $('signin-host').textContent = r.host;
        $('signin-copy').textContent = 'Copy the sign-in link';
        $('connect-start').hidden = true;
        $('connect-wait').hidden = false;
        state.signIn = r;
      } catch (e) {
        showConnectError(String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
      } finally {
        $('signin').disabled = false;
      }
    });
    $('signin-cancel').addEventListener('click', async () => {
      await api.cancelSignIn();
      $('connect-wait').hidden = true;
      $('connect-start').hidden = false;
      state.signIn = null;
    });
    $('signin-copy').addEventListener('click', async () => {
      if (!state.signIn) return;
      const ok = await copyText(state.signIn.url);
      $('signin-copy').textContent = ok ? 'Link copied' : 'Could not copy the link';
    });
    api.onSignedIn((r) => {
      $('connect-wait').hidden = true;
      $('connect-start').hidden = false;
      state.signIn = null;
      if (!r.ok) showConnectError(r.error || 'Sign-in did not finish.');
    });
    $('signout').addEventListener('click', async () => {
      $('settings').close();
      await api.signOut();
      const s = await api.state();
      state.settings = s.settings;
      state.engine = s.engine;
      renderEngine();
    });

    $('swarm-chip').addEventListener('click', () => {
      const block = swarmBlock();
      if (block) return showError('composer-error', `${block}.`);
      showError('composer-error', '');
      setSwarmWanted(state.current, !swarmWanted(state.current));
      renderThread();
      $('input').focus();
    });
    if (api.swarm) {
      api.swarm.onUpdate((u) => swarmUpdate(u && u.snapshot));
      mountSwarmView();
    }
    api.onEvent(onEvent);
    // A notice was clicked (main brought the window up): open its task.
    api.onNotifyOpen((sid) => {
      if (ready() && state.sessions.some((x) => x.id === sid)) openSession(sid);
    });
    // Quick Ask (main/desk-extras.js): a new chat with the message box ready.
    api.onQuickAsk(() => {
      if (!ready() || $('settings').open) return;
      pendingTask = null;
      newTask('chat');
      $('input').focus();
    });
    api.onRemote(renderRemote);
    api.remoteState().then(renderRemote).catch(() => {});
    api.onStatus(async (s) => {
      state.engine = s;
      if (s.status !== 'ready') {
        clearLoops();
        answeredDuringRead = null;
        // A new engine has no outstanding requests from its predecessor. Linked CLIs run independently.
        for (const sid of state.status.keys()) if (!sid.startsWith('ses_lk')) state.status.delete(sid);
        for (const id of state.permissions.keys()) if (!id.startsWith('per_lk')) state.permissions.delete(id);
      }
      renderEngine();
      if (s.status === 'ready') {
        // The main process read the model list again before this start.
        state.settings = (await api.state()).settings;
        await afterReady();
      }
    });
    // The other computer went away (or Settings came back here): this computer again, with the reason.
    api.onRemoteTarget(async (t) => {
      if (t && t.target) return;
      if (otherPC()) {
        clearView();
        const s = await api.state();
        state.settings = s.settings;
        state.engine = s.engine;
        state.where = hasProject() ? 'project' : 'chat';
        afterSwitch();
        if (ready()) await afterReady();
      }
      if (t && t.notice) showError('composer-error', t.notice);
      refreshComputers();
    });
    $('computer').addEventListener('change', () => switchComputer($('computer').value));
    window.addEventListener('focus', () => refreshComputers());
    $('remote-mark').addEventListener('click', () => {
      openSettings();
      $('remote-on').focus();
    });
  }

  // ---------- an update restart: the open task, unsent text and running tasks come back ----------
  // A task that was running when an update restarted the app goes on when the app opens again.
  // While the app runs, the window tells main what it shows (main/updater.js remember); just before an update restarts
  // the app, main writes that down with the engine's running tasks (keepForRestart). The next start reads it once
  // (api.update.resume), opens that task again, puts unsent text back and tells each running task to go on.
  let resumeSaved = null;
  let lastSnapshot = '';
  function updateSnapshot() {
    const drafts = [...state.drafts.entries()].filter(([, d]) => d && (d.text || (d.files && d.files.length)));
    const input = $('input');
    if (input.value || state.attachments.length) drafts.push([state.current || null, { text: input.value, files: state.attachments }]);
    const busy = state.sessions.filter((s) => busySession(s.id)).map((s) => s.id);
    return { computer: otherPC() ? otherPC().id : '', current: state.current || '', busy, drafts };
  }
  function rememberForUpdate(force) {
    if (!api.update || !api.update.remember) return Promise.resolve();
    const snap = updateSnapshot();
    const key = JSON.stringify(snap);
    if (!force && key === lastSnapshot) return Promise.resolve();
    lastSnapshot = key;
    return api.update.remember(snap).catch(() => {});
  }
  // updater-ui.js calls this before a click that may restart the app, so main has the work as it is at that moment.
  window.exyleBeforeUpdate = () => rememberForUpdate(true);

  /** The model and mode a task last ran with (its newest message from the person), to tell it to go on. */
  function lastRunOf(sid) {
    const at = (m) => (m.info.time && m.info.time.created) || 0;
    const mine = [...msgsFor(sid).values()].filter((m) => m.info.role === 'user').sort((a, b) => at(a) - at(b));
    const info = mine.length ? mine[mine.length - 1].info : null;
    const used = info && info.model && typeof info.model.modelID === 'string' ? info.model.modelID : '';
    const now = modelNow();
    const modelID = used && catalog().some((c) => c.id === used) ? used : now.startsWith('linked:') ? (catalog().some((c) => c.id === DEFAULT_MODEL) ? DEFAULT_MODEL : 'exyle') : now;
    const agent = info && MODES.includes(info.agent) ? info.agent : modeNow();
    return { model: { providerID: 'exyle', modelID }, agent, last: info ? info.id : '' };
  }

  const RESUME_TEXT = 'Exyle restarted to install an update while you were working on this. Go on from where you stopped.';
  /** Tells a task the update restart stopped to go on, as a message from the person would (send). */
  async function continueTask(sid) {
    if (!msgsFor(sid).size) {
      try {
        const list = await engine('GET', `/session/${sid}/message`);
        for (const m of list || []) {
          const entry = upsertMessage(sid, m.info);
          for (const p of m.parts || []) entry.parts.set(p.id, p);
        }
      } catch {}
    }
    if (!ready() || busySession(sid)) return false;
    const { model, agent, last } = lastRunOf(sid);
    state.runStart.set(sid, Date.now());
    state.sentAfter.set(sid, last);
    state.errors.delete(sid);
    state.status.set(sid, 'busy');
    renderTasks();
    if (sid === state.current) renderThread();
    try {
      return await submitTurn(sid, 'prompt_async', { model, parts: [{ type: 'text', text: RESUME_TEXT }], agent });
    } catch (e) {
      state.status.set(sid, 'idle');
      state.runStart.delete(sid);
      state.errors.set(sid, errorText(e));
      renderTasks();
      if (sid === state.current) renderThread();
      return false;
    }
  }

  /** Once, when the tasks are first read after an update restart (loadSessions). */
  async function resumeAfterUpdate() {
    const saved = resumeSaved;
    if (!saved || !ready() || typeof window.exyleResumePlan !== 'function') return;
    resumeSaved = null;
    await loadSwarms().catch(() => {});
    // A task that ran a swarm is opened again but not told to go on: its work was the swarm's agents'.
    const swarmed = (id) => swarmHolds(id) || [...state.swarms.values()].some((w) => w.sessionId === id && Date.now() - (w.startedAt || 0) < 24 * 3600 * 1000);
    const plan = window.exyleResumePlan(saved, { present: (id) => state.sessions.some((s) => s.id === id), runningNow: busySession, skip: swarmed, computer: otherPC() ? otherPC().id : '' });
    // Unsent text goes back to its task; null is the new task's message box (it waits in drafts while a task is open).
    for (const [id, d] of plan.drafts) if ((id === null || id !== state.current) && !state.drafts.has(id)) state.drafts.set(id, { text: String(d.text || ''), files: d.files || [] });
    if (plan.open && !state.current) await openSession(plan.open);
    else if (!state.current && state.drafts.has(null) && !$('input').value && !state.attachments.length) {
      const d = state.drafts.get(null);
      state.drafts.delete(null);
      $('input').value = d.text;
      state.attachments = d.files;
      $('input').dispatchEvent(new Event('input'));
      renderAttachments();
    }
    let went = 0;
    for (const id of plan.cont) if (await continueTask(id)) went++;
    if (went) sideNote(went === 1 ? 'Exyle updated. The task that was running goes on.' : `Exyle updated. The ${went} tasks that were running go on.`);
  }

  async function init() {
    wire();
    const s = await api.state();
    state.settings = s.settings;
    state.engine = s.engine;
    // What the last update restart left, if it was one (read before the tasks are, which bring it back).
    try {
      resumeSaved = api.update && api.update.resume ? await api.update.resume() : null;
    } catch {
      resumeSaved = null;
    }
    // The title bar leaves room for the system's window buttons, which sit in a different place on each system.
    state.platform = s.platform || '';
    $('set-folder-open').textContent = state.platform === 'darwin' ? 'Show in Finder' : state.platform === 'linux' ? 'Show in Files' : 'Show in Explorer';
    document.documentElement.dataset.platform = state.platform;
    if (state.platform === 'darwin') for (const k of document.querySelectorAll('kbd')) k.textContent = k.textContent.replace(/^Ctrl /, '\u2318');
    renderFolder();
    state.model = s.settings.model || DEFAULT_MODEL;
    // A folder left open last time is where work goes on; with none, the app opens on a new chat.
    state.where = hasProject() ? 'project' : 'chat';
    $('title').textContent = state.where === 'chat' ? 'New chat' : 'New task';
    renderModel();
    renderMode();
    renderPlace();
    renderEngine();
    // Diagnostics are opt-in. Remember an explicitly open panel when there is room.
    let monitor = null;
    try {
      monitor = localStorage.getItem(MONITOR);
    } catch {}
    if (monitor === 'open' && !compactWindow.matches) setPanel(true, false);
    if (ready()) await afterReady();
    renderRemoteChip();
    refreshComputers();
    setInterval(refreshComputers, 20000);
    setInterval(() => ready() && refreshMe(), 60000);
    setInterval(() => renderTasks(), 30000);
    // Main keeps the window's work for an update restart; sent only when it changed.
    setInterval(() => rememberForUpdate(false), 2000);
  }

  window.__exyle = { state, switchComputer, refreshComputers, send, openSession, newTask, onEvent, renderAttachments, refreshSession, switchProject, renderPlace, renderModel, renderEngine, loadCommands, ready: () => ready(), renderThread, swarmUpdate, swarmBlock, swarmWanted, voiceChat, voiceTurn, voiceTitle, updateSnapshot };
  init();
})();
