'use strict';
/**
 * The update window, the quiet note and the "Check for updates" line in Settings (src/main/updater.js does the work).
 * Self-contained: builds its own elements and loads updater.css, so app.js and index.html need nothing but this file.
 */
/**
 * What the version pill in the title bar says and does, from the updater's state:
 * the version, "Update now" when there is one, progress while it downloads, "Restarting" while it installs,
 * and "Updated X" for the first run after an update. `previous` is the version the last run had.
 * Returns { label, version, kind, action, title, disabled }; kind is quiet | update | busy | done | error.
 */
window.exyleUpdatePill = function pillFor(s, previous) {
  const v = (x) => String(x || '').replace(/^v/i, '');
  const cur = v(s && s.current);
  const next = v(s && s.version);
  const base = { label: '', version: cur, kind: 'quiet', action: 'check', title: '', disabled: false };
  if (!s) return { ...base, label: '', disabled: true };
  const manual = s.mode === 'manual';
  // The restart stops running tasks for a moment; the next start tells them to go on (app.js resumeAfterUpdate).
  const goOn = s.busy ? '. Tasks that are running now go on after the restart' : '';
  switch (s.status) {
    case 'available':
      return manual
        ? { ...base, kind: 'update', label: 'Download', version: next, action: 'download', title: `Exyle ${next} is out: download it from exyle.ai` }
        : { ...base, kind: 'update', label: 'Update Exyle now', version: next, action: 'download', title: `Exyle ${next} is out: click to install it and restart${goOn}` };
    case 'downloading':
      // Fetched in the background as soon as it is found: still one click away. Only after that click is it busy.
      if (!s.asked) return { ...base, kind: 'update', label: 'Update Exyle now', version: next, action: 'download', title: `Exyle ${next} is out: click to install it and restart${goOn}` };
      return { ...base, kind: 'busy', label: `Updating ${s.percent || 0}%`, version: next, action: 'none', title: `Downloading Exyle ${next}`, disabled: true };
    case 'ready':
      // Nothing restarts by itself: the person clicks (quitting installs it too).
      return { ...base, kind: 'update', label: 'Update Exyle now', version: next, action: 'install', title: `Exyle ${next} is downloaded: click to install it and restart${goOn}` };
    case 'installing':
      return { ...base, kind: 'busy', label: 'Restarting', version: next, action: 'none', title: 'Installing: Exyle closes and opens again by itself', disabled: true };
    case 'checking':
      return { ...base, label: 'Checking', title: 'Checking for updates', disabled: true };
    case 'error':
      return s.quiet
        ? { ...base, title: `Version ${cur}. Click to check for updates` }
        : { ...base, kind: 'error', label: 'Update failed', action: 'check', title: `${s.error || 'The update failed'}. Click to try again` };
    case 'off':
      return { ...base, title: `Version ${cur}. Updates are checked only in the installed app`, action: 'none' };
    default: {
      const prev = v(previous);
      if (prev && cur && prev !== cur) return { ...base, kind: 'done', label: 'Updated', title: `Updated from ${prev} to ${cur}. Click to check for updates` };
      return { ...base, title: s.status === 'none' ? `Version ${cur}: you have the latest. Click to check again` : `Version ${cur}. Click to check for updates` };
    }
  }
};

/**
 * Whether the update window is busy (Update now greyed out, Later hidden): only once the person pressed Update now
 * (`asked`) and the update downloads or is about to install, or while it installs. An update fetched in the
 * background, finished or not, is still one click away. 0.1.2 and 0.1.3 greyed out Update now and hid Later for a
 * background download that had finished, so only Escape or quitting got past the window.
 */
window.exyleUpdateWindowBusy = function windowBusy(s) {
  if (!s) return true;
  if (s.status === 'installing') return true;
  return Boolean(s.asked) && (s.status === 'downloading' || s.status === 'ready');
};

/**
 * What comes back after Exyle restarted to install an update (app.js resumeAfterUpdate). `saved` is what
 * main/updater.js kept just before the restart: { busy: the engine's running tasks, snapshot: { computer, current,
 * busy, drafts } } from the window. `present(id)`: the task is in the list now. `runningNow(id)`: it already runs
 * again. `skip(id)`: it may not be told to go on (a swarm's task: its agents are the swarm's). `computer`: the
 * other computer the window shows now, '' for this one.
 * Returns { open: the task to open or '', cont: the tasks to tell to go on, drafts: [[task id or null, draft]] }.
 * Tasks on another computer did not stop when this app restarted, so they are never told to go on.
 */
window.exyleResumePlan = function resumePlan(saved, { present = () => false, runningNow = () => false, skip = () => false, computer = '' } = {}) {
  const none = { open: '', cont: [], drafts: [] };
  if (!saved || typeof saved !== 'object') return none;
  const snap = saved.snapshot && typeof saved.snapshot === 'object' ? saved.snapshot : {};
  const ok = (id) => typeof id === 'string' && id !== '' && present(id);
  // The window's part counts only when it shows the same computer as before the restart.
  const sameView = (snap.computer || '') === (computer || '');
  const open = sameView && ok(snap.current) ? snap.current : '';
  const drafts = sameView ? (Array.isArray(snap.drafts) ? snap.drafts : []).filter((d) => Array.isArray(d) && d[1] && (d[0] === null || ok(d[0]))) : [];
  if (computer) return { open, cont: [], drafts };
  // This computer: the tasks its engine ran (main), and those the window showed running (linked accounts too).
  const ids = new Set([...(Array.isArray(saved.busy) ? saved.busy : []), ...(sameView && Array.isArray(snap.busy) ? snap.busy : [])]);
  const cont = [...ids].filter((id) => ok(id) && !runningNow(id) && !skip(id));
  return { open, cont, drafts };
};

(() => {
  const api = window.exyle && window.exyle.update;
  if (!api) return;

  const css = document.createElement('link');
  css.rel = 'stylesheet';
  css.href = 'updater.css';
  document.head.appendChild(css);

  const el = (tag, attrs = {}, text = '') => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (text) n.textContent = text;
    return n;
  };

  // ---------- the window ----------
  const dlg = el('dialog', { id: 'update-dialog', class: 'modal update-modal', 'aria-labelledby': 'update-heading' });
  const body = el('div', { class: 'modal-body' });
  const heading = el('h2', { id: 'update-heading' });
  const text = el('p', { id: 'update-text', class: 'dim' });
  const busy = el('p', { id: 'update-busy', class: 'update-busy', hidden: '' }, 'A task is running. It stops for the restart and then goes on by itself.');
  const progressRow = el('div', { id: 'update-progress', class: 'update-progress', hidden: '' });
  const bar = el('progress', { max: '100', value: '0', 'aria-label': 'Download progress' });
  const pct = el('span', { class: 'dim small' });
  progressRow.append(bar, pct);
  const err = el('p', { id: 'update-error', class: 'error', role: 'alert', hidden: '' });
  const actions = el('div', { class: 'row modal-actions' });
  const later = el('button', { id: 'update-later', class: 'btn ghost', type: 'button' }, 'Later');
  const now = el('button', { id: 'update-now', class: 'btn primary', type: 'button' }, 'Update now');
  actions.append(el('span', { class: 'grow' }), later, now);
  body.append(heading, text, busy, progressRow, err, actions);
  dlg.append(body);
  document.body.appendChild(dlg);

  // ---------- the quiet note ----------
  const note = el('div', { id: 'update-note', class: 'update-note', role: 'status', hidden: '' });
  const noteText = el('span');
  const noteClose = el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close' }, '×');
  note.append(noteText, noteClose);
  document.body.appendChild(note);

  // ---------- the line in Settings ----------
  const row = el('div', { id: 'update-row', class: 'field update-row' });
  const version = el('span', { id: 'update-version' });
  const status = el('span', { id: 'update-status', class: 'dim small grow', 'aria-live': 'polite' });
  const checkBtn = el('button', { id: 'update-check', class: 'btn', type: 'button' }, 'Check for updates');
  row.append(version, status, checkBtn);
  // In Settings, Account, above Sign out; an older window without that tab has it above the buttons.
  const accountActions = document.getElementById('account-actions');
  const settingsActions = document.querySelector('#settings .modal-actions');
  if (accountActions) accountActions.before(row);
  else if (settingsActions) settingsActions.before(row);

  // ---------- the version pill in the title bar ----------
  const pill = el('button', { id: 'update-pill', class: 'update-pill', type: 'button', 'data-kind': 'quiet' });
  const pillIcon = el('span', { class: 'update-pill-icon', 'aria-hidden': 'true' });
  const pillLabel = el('span', { class: 'update-pill-label' });
  const pillVersion = el('span', { class: 'update-pill-version' });
  pill.append(pillIcon, pillLabel, pillVersion);
  const tbActions = document.querySelector('.titlebar .tb-actions');
  if (tbActions) tbActions.prepend(pill);
  // The version the last run had, so the first run after an update says "Updated". Kept until the next start.
  const SEEN_KEY = 'exyle.update.seenVersion';
  let previous = '';
  let seenSaved = false;
  try {
    previous = localStorage.getItem(SEEN_KEY) || '';
  } catch {}
  let pillAction = 'none';
  function renderPill(s) {
    const p = window.exyleUpdatePill(s, previous);
    pillAction = p.action;
    pill.dataset.kind = p.kind;
    pill.title = p.title;
    pill.setAttribute('aria-label', [p.label, p.version && `version ${p.version}`].filter(Boolean).join(', ') || 'Version');
    pill.disabled = p.disabled;
    pillLabel.textContent = p.label;
    pillLabel.hidden = !p.label;
    pillVersion.textContent = p.version;
    pillVersion.hidden = !p.version;
    if (s && s.current && !seenSaved) {
      seenSaved = true;
      try {
        localStorage.setItem(SEEN_KEY, String(s.current));
      } catch {}
    }
  }
  // Before a click that may restart the app, the window's work is handed to main as it is this moment (app.js).
  const keepWork = () => Promise.resolve(typeof window.exyleBeforeUpdate === 'function' ? window.exyleBeforeUpdate() : null).catch(() => {});
  pill.addEventListener('click', async () => {
    if (pillAction === 'download' || pillAction === 'install') await keepWork();
    if (pillAction === 'download') return render(await api.download());
    if (pillAction === 'install') return render(await api.install());
    if (pillAction === 'check') {
      previous = ''; // "Updated" has been seen
      shownFor = '';
      render(await api.check());
    }
  });

  let state = null;
  let shownFor = '';

  function statusLine(s) {
    switch (s.status) {
      case 'off': return 'Updates are checked only in the installed app.';
      case 'checking': return 'Checking…';
      case 'none': return 'You have the latest version.';
      case 'available': return `Exyle ${s.version} is available.`;
      case 'downloading': return `Downloading ${s.version}: ${s.percent}%`;
      case 'ready': return `Exyle ${s.version} is downloaded.`;
      case 'installing': return 'Installing: Exyle will restart.';
      case 'error': return s.error;
      default: return '';
    }
  }

  function render(s) {
    state = s;
    renderPill(s);
    version.textContent = `Version ${s.current}`;
    status.textContent = statusLine(s);
    checkBtn.disabled = ['checking', 'downloading', 'installing', 'off'].includes(s.status);
    if (s.status === 'available' && !s.prompt && dlg.open) dlg.close();

    // The window: shown when the updater asks for it, kept open while it downloads and installs.
    const manual = s.mode === 'manual';
    const working = window.exyleUpdateWindowBusy(s);
    heading.textContent = manual ? `Exyle ${s.version} is out` : `Exyle ${s.version} is ready to install`;
    text.textContent = manual
      ? `You have ${s.current}. Download the new version from exyle.ai and install it over this one; your tasks and settings stay.`
      : s.status === 'installing'
        ? 'Installing. Exyle closes and opens again by itself in a few seconds.'
        : `You have ${s.current}. Exyle downloads the update, installs it and opens again by itself, with the task you have open. Your tasks and settings stay.`;
    busy.hidden = manual || !s.busy || s.status === 'installing';
    progressRow.hidden = !(s.status === 'downloading' || s.status === 'ready' || s.status === 'installing');
    bar.value = s.status === 'downloading' ? s.percent : 100;
    pct.textContent = s.status === 'downloading' ? `Downloading… ${s.percent}%` : s.status === 'installing' ? 'Installing…' : '';
    err.hidden = !(s.status === 'error' && dlg.open);
    err.textContent = s.status === 'error' ? s.error : '';
    now.textContent = manual ? 'Download' : s.status === 'error' ? 'Try again' : 'Update now';
    now.disabled = working;
    later.hidden = working;
    later.textContent = s.status === 'error' ? 'Close' : 'Later';

    const want = s.prompt && ['available', 'downloading', 'ready', 'installing'].includes(s.status);
    if (want && !dlg.open && shownFor !== `${s.version}:${s.status === 'available' ? 'ask' : 'go'}`) {
      shownFor = `${s.version}:${s.status === 'available' ? 'ask' : 'go'}`;
      try {
        dlg.showModal();
      } catch {}
    }

    // The note: an error the person was waiting on, when the window is not open.
    const loud = s.status === 'error' && !s.quiet && !dlg.open;
    note.hidden = !loud;
    noteText.textContent = loud ? s.error : '';
  }

  now.addEventListener('click', async () => {
    if (state && state.status === 'error') {
      render(await api.check());
      return;
    }
    await keepWork();
    render(await api.download());
  });
  later.addEventListener('click', async () => {
    dlg.close();
    shownFor = '';
    render(await (state && state.status === 'error' ? api.dismiss() : api.later()));
  });
  // Escape is "Later", except while installing.
  dlg.addEventListener('cancel', (e) => {
    if (state && state.status === 'installing') return e.preventDefault();
    if (state && state.status === 'downloading') return; // the download goes on; the note shows if it fails
    api.later().then(render);
  });
  noteClose.addEventListener('click', async () => render(await api.dismiss()));
  checkBtn.addEventListener('click', async () => {
    shownFor = '';
    status.textContent = 'Checking…';
    render(await api.check());
  });

  api.onState(render);
  api.get().then(render);
})();
