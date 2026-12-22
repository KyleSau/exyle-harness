// Runs inside the exyle window (EXYLE_SELFTEST) for run-layout-selftest.js, which opens the window twice on one temp
// data folder with two project folders on the list, alpha (open) and beta.
// First start (EXYLE_TEST_SCRIPT=first): the system monitor starts closed and its graphs move on demand. Escape meant for a
// dialog leaves it open; a narrow window with the tasks list at its widest keeps the title bar's buttons clear of the
// window's own buttons (shot followup-7b); tasks in alpha, beta
// and a chat; the sidebar by folder (headers, the tasks kept from the folder that is not open, search across the
// groups, a kept task opening its folder and then itself); the grips (drag, clamps, room for the main column, keys, a
// closed list or panel reopening at its width); in a narrower window the chosen widths give way; the monitor reads
// nothing while closed.
// Second start (=again): the widths and the closed monitor were kept, the other folder's tasks are still listed, a kept
// task that is gone only opens its folder, and a double-click puts back the standard widths.
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms, what) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await sleep(200);
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  const $ = (id) => document.getElementById(id);
  const x = window.__exyle;
  const api = window.exyle;
  const steps = {};
  const failed = [];
  const check = (name, ok, detail) => {
    steps[name] = { ok: Boolean(ok), ...(detail || {}) };
    if (!ok) failed.push(name);
  };
  const violations = [];
  document.addEventListener('securitypolicyviolation', (e) => violations.push(`${e.violatedDirective} ${e.blockedURI}`));
  const dirKey = (p) => String(p || '').replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
  const same = (a, b) => Boolean(a && b) && dirKey(a) === dirKey(b);
  const near = (a, b, by = 1.01) => Math.abs(a - b) <= by;

  // ---------- what the window shows ----------
  const width = (id) => Math.round($(id).getBoundingClientRect().width * 10) / 10;
  const layout = () => ({
    inner: innerWidth,
    side: width('sidebar'),
    main: width('main'),
    panel: width('panel'),
    sideNow: Number($('side-grip').getAttribute('aria-valuenow')),
    sideMost: Number($('side-grip').getAttribute('aria-valuemax')),
    panelNow: Number($('panel-grip').getAttribute('aria-valuenow')),
    panelMost: Number($('panel-grip').getAttribute('aria-valuemax')),
    saved: { side: localStorage.getItem('exyle.sideWidth'), panel: localStorage.getItem('exyle.panelWidth') },
    // Anything sticking out of the window gives the page scroll bars of its own: both must stay 0.
    spill: [document.documentElement.scrollWidth - document.documentElement.clientWidth, document.documentElement.scrollHeight - document.documentElement.clientHeight],
  });
  const fits = (l) => l.spill[0] === 0 && l.spill[1] === 0;
  // Each grip sits on the inner edge it moves.
  const onEdges = () => {
    const mid = (id) => { const r = $(id).getBoundingClientRect(); return r.left + r.width / 2; };
    return { side: Math.round(mid('side-grip') - $('sidebar').getBoundingClientRect().right), panel: Math.round(mid('panel-grip') - $('panel').getBoundingClientRect().left) };
  };
  const standardSide = () => Math.min(288, Math.max(224, innerWidth * 0.196));
  const titles = (root, sel) => [...root.querySelectorAll(`${sel} .task-title`)].map((e) => e.textContent);
  const sidebar = () => ({
    sections: [...document.querySelectorAll('#tasks .side-section')].map((e) => e.textContent.trim()),
    groups: [...document.querySelectorAll('#tasks .proj')].map((g) => ({
      name: g.querySelector('.proj-name').textContent,
      open: g.classList.contains('open'),
      header: g.querySelector('.proj-head').tagName.toLowerCase(),
      live: titles(g, '[data-session]'),
      kept: titles(g, '[data-kept-session]'),
      keptStatus: g.querySelectorAll('[data-kept-session] :is(.spinner, .task-meta, .sr-only)').length,
      note: ((g.querySelector('.pad') || {}).textContent || '').trim(),
    })),
    days: [...document.querySelectorAll('#tasks > .side-label:not(.side-section)')].map((e) => e.textContent),
    chats: titles(document, '#tasks > .task-list [data-session]'),
    note: [...document.querySelectorAll('#tasks > .pad')].map((e) => e.textContent).join(' '),
  });
  const group = (s, name) => s.groups.find((g) => g.name === name) || null;
  const search = (q) => {
    $('search').value = q;
    $('search').dispatchEvent(new Event('input'));
    return sidebar();
  };
  const readings = () => Object.fromEntries(['cpu', 'memory', 'gpu'].map((k) => {
    const t = document.querySelector(`#system [data-trace="${k}"]`);
    return [k, t ? Number(t.dataset.readings) : 0];
  }));
  const theme = (choice) => document.querySelector(`#theme-picker [data-choice="${choice}"]`).click();
  const kept = () => JSON.parse(localStorage.getItem('exyle.projectTasks') || '{}');
  const keptFor = (dir) => {
    const all = kept();
    const k = Object.keys(all).find((p) => same(p, dir));
    return k ? all[k] : null;
  };

  // ---------- the grips, as a person would use them ----------
  async function drag(id, dx) {
    const grip = $(id);
    const r = grip.getBoundingClientRect();
    const x0 = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const at = (clientX, buttons) => ({ bubbles: true, cancelable: true, composed: true, pointerId: 41, pointerType: 'mouse', isPrimary: true, button: 0, buttons, clientX, clientY: y });
    const down = new PointerEvent('pointerdown', at(x0, 1));
    grip.dispatchEvent(down);
    const during = {
      prevented: down.defaultPrevented,
      dragging: grip.classList.contains('dragging'),
      cursor: getComputedStyle($('thread')).cursor,
      select: getComputedStyle($('thread')).getPropertyValue('user-select'),
    };
    for (let i = 1; i <= 6; i++) {
      grip.dispatchEvent(new PointerEvent('pointermove', at(x0 + (dx * i) / 6, 1)));
      await sleep(16);
    }
    grip.dispatchEvent(new PointerEvent('pointerup', at(x0 + dx, 0)));
    await sleep(60);
    during.cleared = !grip.classList.contains('dragging') && !document.documentElement.classList.contains('col-resizing');
    return during;
  }
  const press = async (id, key, shiftKey = false) => {
    $(id).dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }));
    await sleep(30);
  };
  const doubleClick = async (id) => {
    $(id).dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 }));
    await sleep(60);
  };
  /** Drags a grip until its list or panel is `px` wide. */
  const dragTo = async (k, px) => {
    const box = k === 'side' ? 'sidebar' : 'panel';
    await drag(`${k}-grip`, (px - $(box).getBoundingClientRect().width) * (k === 'side' ? 1 : -1));
  };

  // ---------- tasks ----------
  async function runTask(where, text) {
    x.newTask(where);
    await x.send(text);
    const sid = x.state.current;
    if (!sid) throw new Error(`no task was made for "${text}"`);
    await until(() => {
      const msgs = x.state.messages.get(sid);
      const answered = msgs && [...msgs.values()].some((m) => m.info.role === 'assistant' && [...m.parts.values()].some((p) => p.type === 'text' && p.text));
      return answered && !['busy', 'retry'].includes(x.state.status.get(sid));
    }, 60000, `the answer to "${text}"`);
    return sid;
  }
  const openFolderNamed = (dir) => [...document.querySelectorAll('#tasks [data-project]')].find((b) => same(b.dataset.project, dir));
  const keptButton = (dir, sid) => [...document.querySelectorAll('#tasks [data-kept-session]')].find((b) => same(b.dataset.keptProject, dir) && b.dataset.keptSession === sid);
  const openIn = (dir) => same(x.state.settings.workspace, dir) && x.state.engine.status === 'ready' && !x.state.creating;

  window.__layoutTest = { layout, sidebar, search, readings, theme, drag, dragTo, keptFor, sleep };

  const st = await api.state();
  const phase = (st.test && st.test.script) === 'again' ? 'again' : 'first';
  const projects = st.settings.projects || [];
  const alpha = projects.find((p) => /[\\/]alpha$/.test(p));
  const beta = projects.find((p) => /[\\/]beta$/.test(p));
  const shared = { phase, visibility: document.visibilityState, inner: innerWidth, failed };
  try {
    if (!alpha || !beta) throw new Error(`the two folders are not on the list of projects: ${JSON.stringify(projects)}`);
    await until(() => x.state.engine.status === 'ready', 90000, 'the engine');
    await sleep(800);

    if (phase === 'first') {
      check('diagnostics start closed even in a wide window', !x.state.panelOpen && width('panel') === 0 && localStorage.getItem('exyle.monitor') === null);
      $('toggle-panel').click();
      check('monitor opens on demand', x.state.panelOpen && $('toggle-panel').getAttribute('aria-pressed') === 'true' && width('panel') > 200 && localStorage.getItem('exyle.monitor') === 'open', {
        inner: innerWidth, title: $('toggle-panel').title, label: $('toggle-panel').getAttribute('aria-label'), icon: $('toggle-panel').querySelector('use').getAttribute('href'),
        heading: [...$('panel').querySelectorAll('h2')].map((h) => h.textContent.trim()),
      });
      await until(() => readings().memory >= 2 && readings().cpu >= 1, 20000, 'the first readings');
      const r0 = readings();
      const at0 = $('sys-at').textContent;
      await sleep(5000);
      const r1 = readings();
      check('graphs move every 2 s while the monitor is open', r1.cpu >= r0.cpu + 2 && r1.memory >= r0.memory + 2 && (!r1.gpu || r1.gpu >= r0.gpu + 2) && $('sys-at').textContent !== at0, {
        before: r0, after: r1, at: [at0, $('sys-at').textContent],
        graphs: [...document.querySelectorAll('#system .sys-trace svg')].map((s) => s.getAttribute('aria-label')),
        rows: [...document.querySelectorAll('#system .sys-row')].map((e) => e.textContent.replace(/\s+/g, ' ').trim()),
        points: [...document.querySelectorAll('#system .sys-trace polyline')].map((p) => p.getAttribute('points').split(' ').length),
      });
      check('memory has its own graph beside the processor', Boolean(document.querySelector('#system [data-trace="cpu"]') && document.querySelector('#system [data-trace="memory"]')));

      // ---------- Escape meant for a dialog in front of the window leaves the monitor open ----------
      // (The voice notice asks nothing of the microphone; it only opens because this data folder never said yes.)
      $('talk').click();
      await until(() => $('voice-consent').open, 10000, 'the voice notice');
      $('voice-consent').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await sleep(100);
      const escaped = { panelOpen: x.state.panelOpen, monitor: localStorage.getItem('exyle.monitor') };
      $('voice-consent').close();
      check('Escape meant for a dialog leaves the monitor open', escaped.panelOpen && escaped.monitor === 'open', escaped);

      // ---------- Escape while typing closes the monitor, and the message box keeps the focus ----------
      $('input').focus();
      $('input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await sleep(100);
      const typing = { panelOpen: x.state.panelOpen, focus: document.activeElement && (document.activeElement.id || document.activeElement.tagName), monitor: localStorage.getItem('exyle.monitor') };
      check('Escape while typing closes the monitor, and the message box keeps the focus', !typing.panelOpen && typing.focus === 'input' && typing.monitor === 'closed', typing);
      // Escape from inside the monitor closes it and puts the focus on its button, so the focus is never in a hidden panel.
      $('toggle-panel').click();
      await until(() => x.state.panelOpen, 3000, 'the monitor to open again');
      // The first thing in the panel that takes the focus (or the panel itself).
      let inside = null;
      for (const el of $('panel').querySelectorAll('button, [href], input, select, textarea, [tabindex]')) {
        el.focus();
        if (document.activeElement === el) {
          inside = el;
          break;
        }
      }
      if (!inside) {
        inside = $('panel');
        inside.tabIndex = -1;
        inside.focus();
      }
      inside.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await sleep(100);
      const fromPanel = { panelOpen: x.state.panelOpen, focus: document.activeElement && (document.activeElement.id || document.activeElement.tagName), from: inside.id || inside.tagName };
      check('Escape inside the monitor closes it and the focus goes to its button', !fromPanel.panelOpen && fromPanel.focus === 'toggle-panel', fromPanel);
      // As it was for the checks after this: open, and nothing remembered.
      $('toggle-panel').click();
      await until(() => x.state.panelOpen, 3000, 'the monitor to open again');
      if (inside === $('panel')) $('panel').removeAttribute('tabindex');
      localStorage.removeItem('exyle.monitor');

      // ---------- tasks in alpha and a chat ----------
      const alphaTasks = [await runTask('project', 'Write the release notes for version 2.0'), await runTask('project', 'Fix the error message on the login page')];
      const chat = await runTask('chat', 'Ideas for a weekend near the coast');
      await until(() => { const list = keptFor(alpha); return list && alphaTasks.every((id) => list.some((t) => t.id === id)); }, 15000, 'alpha tasks kept');
      const a0 = sidebar();
      check('the open folder lists its tasks under its name', a0.groups[0] && a0.groups[0].name === 'alpha' && a0.groups[0].open && a0.groups[0].live.length === 2 && Boolean(document.querySelector('#tasks .proj.open [data-new-in]') && document.querySelector('#tasks .proj.open [data-close-project]')), { sidebar: a0 });
      check('a folder never opened shows only its header', group(a0, 'beta') && group(a0, 'beta').header === 'button' && !group(a0, 'beta').kept.length && !group(a0, 'beta').live.length);

      // ---------- beta, opened from its header ----------
      openFolderNamed(beta).click();
      await until(() => openIn(beta) && document.querySelector('#tasks .proj.open .pad') && x.state.sessions.some((s) => s.id === chat), 90000, 'beta open');
      const b0 = sidebar();
      check('the folder opened comes first; the other keeps its tasks as last seen', b0.groups[0].name === 'beta' && b0.groups[0].open && /No tasks/.test(b0.groups[0].note)
        && group(b0, 'alpha') && !group(b0, 'alpha').open && group(b0, 'alpha').header === 'button' && group(b0, 'alpha').kept.length === 2 && !group(b0, 'alpha').live.length && !group(b0, 'alpha').keptStatus, { sidebar: b0 });
      check('chats come last, by day', b0.sections.join('|') === 'Projects|Chats' && b0.chats.includes('Ideas for a weekend near the coast') && b0.days[0] === 'Today', { sections: b0.sections, days: b0.days });
      const betaTasks = [await runTask('project', 'Write a release checklist for the app'), await runTask('project', 'Sort the photo folder by month')];
      await sleep(400);
      const b1 = sidebar();
      check('both folders with tasks', group(b1, 'beta').live.length === 2 && group(b1, 'alpha').kept.length === 2, { sidebar: b1 });
      await api.testShot('followup-1-two-folders-matrix');
      theme('light');
      await sleep(250);
      await api.testShot('followup-2-two-folders-daylight');
      theme('matrix');

      // ---------- search through every group ----------
      const q1 = search('release');
      check('search looks through every folder', q1.groups.length === 2 && group(q1, 'beta').live.join() === 'Write a release checklist for the app' && group(q1, 'alpha').kept.join() === 'Write the release notes for version 2.0' && !q1.chats.length && q1.sections.join() === 'Projects', { result: q1 });
      await sleep(150);
      await api.testShot('followup-3-search-release-matrix');
      const q2 = search('alpha');
      check('a folder\'s name finds all its tasks', q2.groups.length === 1 && q2.groups[0].name === 'alpha' && q2.groups[0].kept.length === 2 && !q2.chats.length, { result: q2 });
      const q3 = search('weekend');
      check('a search that only finds a chat hides the folder headers', !q3.groups.length && !q3.sections.length && q3.chats.join() === 'Ideas for a weekend near the coast', { result: q3 });
      const q4 = search('zebra');
      check('a search with no match says so', !q4.groups.length && !q4.chats.length && /No matches/.test(q4.note), { result: q4 });
      search('');

      // ---------- keyboard focus survives a redraw ----------
      keptButton(alpha, alphaTasks[0]).focus();
      search('');
      check('focus stays on the same kept task across a redraw', document.activeElement && document.activeElement.dataset.keptSession === alphaTasks[0]);
      openFolderNamed(alpha).focus();
      search('');
      check('focus stays on a folder header across a redraw', document.activeElement && same(document.activeElement.dataset.project, alpha));

      // ---------- folding: a folder's tasks, and Chats ----------
      const groupEl = (name) => [...document.querySelectorAll('#tasks .proj')].find((g) => g.querySelector('.proj-name').textContent === name);
      const foldBtn = (name) => groupEl(name) && groupEl(name).querySelector('button.fold-btn');
      const countOf = (name) => { const c = groupEl(name) && groupEl(name).querySelector('.fold-count'); return c ? c.textContent.replace(/\D+/g, '') : null; };
      const chatsHead = () => document.querySelector('#tasks button.fold-head[data-fold="chats"]');
      const folds = () => JSON.parse(localStorage.getItem('exyle.foldedGroups') || '[]');
      const key = (el, k) => el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
      const fold0 = { beta: foldBtn('beta'), alpha: foldBtn('alpha'), chats: chatsHead() };
      check('every group has a chevron, open to start', Object.values(fold0).every((b) => b && b.getAttribute('aria-expanded') === 'true' && /^(Hide)/.test(b.title)) && !folds().length, { labels: Object.values(fold0).map((b) => b && b.getAttribute('aria-label')) });
      foldBtn('beta').focus();
      foldBtn('beta').click();
      const f1 = sidebar();
      check('a folded open folder hides its tasks, shows how many, keeps its buttons', group(f1, 'beta').open && !group(f1, 'beta').live.length && !group(f1, 'beta').note && countOf('beta') === '2' && foldBtn('beta').getAttribute('aria-expanded') === 'false' && /^Show/.test(foldBtn('beta').title)
        && document.activeElement === foldBtn('beta') && Boolean(document.querySelector('#tasks .proj.open [data-new-in]')), { sidebar: f1, folds: folds() });
      foldBtn('alpha').focus();
      key(foldBtn('alpha'), 'ArrowLeft');
      const f2 = sidebar();
      check('Left on a chevron folds a folder that is not open, and focus stays on it', !group(f2, 'alpha').kept.length && countOf('alpha') === '2' && document.activeElement === foldBtn('alpha') && foldBtn('alpha').getAttribute('aria-expanded') === 'false', { sidebar: f2 });
      key(foldBtn('alpha'), 'ArrowLeft');
      check('Left again changes nothing', foldBtn('alpha').getAttribute('aria-expanded') === 'false' && folds().length === 2, { folds: folds() });
      chatsHead().click();
      const f3 = sidebar();
      check('Chats fold too, with their count', !f3.chats.length && !f3.days.length && /^Chats\s*1/.test(f3.sections[1] || '') && chatsHead().getAttribute('aria-expanded') === 'false', { sidebar: f3 });
      check('the window remembers what is folded', folds().length === 3 && folds().includes('chats') && folds().every((k) => k === 'chats' || /^folder:/.test(k)), { folds: folds() });
      await sleep(150);
      await api.testShot('followup-3b-folded-matrix');
      const fq = search('release');
      check('a search shows matches inside folded groups, with no chevrons', group(fq, 'beta').live.length === 1 && group(fq, 'alpha').kept.length === 1 && !document.querySelector('#tasks button[data-fold]'), { result: fq });
      const fq2 = search('');
      check('folded again once the search is cleared', !group(fq2, 'beta').live.length && !group(fq2, 'alpha').kept.length && !fq2.chats.length, { sidebar: fq2 });
      foldBtn('alpha').focus();
      key(foldBtn('alpha'), 'ArrowRight');
      foldBtn('beta').click();
      const f4 = sidebar();
      check('unfolded, the folders list their tasks again', group(f4, 'beta').live.length === 2 && group(f4, 'alpha').kept.length === 2 && JSON.stringify(folds()) === '["chats"]', { sidebar: f4, folds: folds() });
      foldBtn('beta').click();
      document.querySelector('#tasks .proj.open [data-new-in]').click();
      await sleep(100);
      check('New task in a folded folder unfolds it', foldBtn('beta').getAttribute('aria-expanded') === 'true' && JSON.stringify(folds()) === '["chats"]', { folds: folds() });
      // Chats stay folded for the second start, which checks they still are.

      // ---------- rename, close (to Archived), put back, delete ----------
      const untilAsync = async (fn, ms, what) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          if (await fn()) return true;
          await sleep(200);
        }
        throw new Error(`timed out waiting for ${what}`);
      };
      const rowOf = (sid) => document.querySelector(`#tasks .task-btn[data-session="${sid}"]`);
      const nameIn = (sid) => (rowOf(sid) ? rowOf(sid).querySelector('.task-title').textContent : null);
      const field = (sid) => document.querySelector(`#tasks [data-rename-input="${sid}"]`);
      const typeIn = (el, text) => { el.value = text; el.dispatchEvent(new Event('input', { bubbles: true })); };
      const archivedNow = () => JSON.parse(localStorage.getItem('exyle.archivedTasks') || '{}');
      const engineTitle = async (sid) => ((await api.engine('GET', `/session/${sid}`, undefined, 'project').catch(() => null)) || {}).title;
      const photo = betaTasks[1];
      document.querySelector(`#tasks [data-rename="${photo}"]`).click();
      check('Rename opens a field in the row, with the name selected', field(photo) && document.activeElement === field(photo) && field(photo).value === 'Sort the photo folder by month' && field(photo).selectionStart === 0 && field(photo).selectionEnd === field(photo).value.length, { value: field(photo) && field(photo).value });
      typeIn(field(photo), 'Sort the photos by month');
      search('');
      check('a redraw keeps the name being typed, and the focus', field(photo) && field(photo).value === 'Sort the photos by month' && document.activeElement === field(photo));
      await api.testShot('followup-3c-rename-matrix');
      key(field(photo), 'Enter');
      await until(() => nameIn(photo) === 'Sort the photos by month', 5000, 'the new name in the row');
      await untilAsync(async () => (await engineTitle(photo)) === 'Sort the photos by month', 10000, 'the new name in the engine');
      check('Enter saves the name, in the engine too, and the row keeps the focus', document.activeElement === rowOf(photo) && x.state.sessions.find((t) => t.id === photo).title === 'Sort the photos by month');
      key(rowOf(photo), 'F2');
      typeIn(field(photo), 'Something else entirely');
      key(field(photo), 'Escape');
      check('F2 renames from the keyboard; Esc leaves the name as it was', !field(photo) && nameIn(photo) === 'Sort the photos by month' && document.activeElement === rowOf(photo));
      rowOf(photo).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      typeIn(field(photo), 'Sort the photo folder by month');
      $('search').focus();
      // The off-screen test window never has the focus, so the browser sends no focus events: the focusout a person
      // causes by clicking elsewhere is sent by hand.
      field(photo).dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: $('search') }));
      await untilAsync(async () => (await engineTitle(photo)) === 'Sort the photo folder by month', 10000, 'the old name back in the engine');
      check('a double-click renames too; leaving the field saves and leaves the focus where it went', nameIn(photo) === 'Sort the photo folder by month' && document.activeElement === $('search') && !field(photo));

      const tmp = await runTask('project', 'Draft a note to throw away');
      const head = () => document.querySelector('#tasks [data-show-archived]');
      check('a third task in beta, open', x.state.current === tmp && Boolean(rowOf(tmp)));
      document.querySelector(`#tasks [data-archive="${tmp}"]`).click();
      await sleep(80);
      check('Close takes the open task out of the list to Archived, with an Undo', !rowOf(tmp) && x.state.current === null && head() && /Archived\s*1/.test(head().textContent) && head().getAttribute('aria-expanded') === 'false'
        && !$('side-note').hidden && !$('side-note-undo').hidden && /Closed/.test($('side-note-text').textContent) && archivedNow()[tmp] && archivedNow()[tmp].where === 'project', { note: $('side-note-text').textContent, archived: archivedNow() });
      await api.testShot('followup-3d-closed-matrix');
      $('side-note-undo').click();
      await until(() => rowOf(tmp) && x.state.current === tmp, 10000, 'the task back and open');
      check('Undo puts it back and opens it again', !archivedNow()[tmp] && $('side-note').hidden && !head());
      rowOf(tmp).focus();
      key(rowOf(tmp), 'Delete');
      await sleep(80);
      check('Delete on a row closes it too', !rowOf(tmp) && Boolean(archivedNow()[tmp]));
      head().click();
      const back = () => document.querySelector(`#tasks [data-unarchive="${tmp}"]`);
      const bin = () => document.querySelector(`#tasks [data-delete="${tmp}"]`);
      check('Archived opens to list it, with a bin', back() && bin() && !bin().disabled && localStorage.getItem('exyle.showArchived') === '1' && head().getAttribute('aria-expanded') === 'true');
      theme('light');
      await sleep(250);
      await api.testShot('followup-3e-archived-daylight');
      theme('matrix');
      back().click();
      await until(() => rowOf(tmp) && x.state.current === tmp, 10000, 'put back from Archived');
      check('a click under Archived puts it back and opens it', !archivedNow()[tmp] && !head());
      document.querySelector(`#tasks [data-archive="${tmp}"]`).click();
      await sleep(80);
      bin().click();
      check('the bin asks first, with Cancel focused', $('confirm-box').open && /for good/.test($('confirm-title').textContent) && document.activeElement === $('confirm-no') && $('confirm-yes').classList.contains('danger'), { title: $('confirm-title').textContent });
      await sleep(400); // the dialog fades in
      await api.testShot('followup-3f-delete-question-matrix');
      $('confirm-no').click();
      await sleep(80);
      check('Cancel keeps it', !$('confirm-box').open && Boolean(archivedNow()[tmp]) && Boolean(bin()));
      bin().click();
      $('confirm-yes').click();
      await until(() => !archivedNow()[tmp] && !x.state.sessions.some((t) => t.id === tmp), 10000, 'the task deleted');
      const listed = (await api.engine('GET', '/session', undefined, 'project')) || [];
      check('Delete removes it for good, in the engine too', !listed.some((t) => t.id === tmp) && !head() && /Deleted/.test($('side-note-text').textContent), { left: listed.map((t) => t.title) });

      x.state.status.set(betaTasks[0], 'busy');
      document.querySelector(`#tasks [data-archive="${betaTasks[0]}"]`).click();
      check('closing a task that is working asks first', $('confirm-box').open && /Stop this task/.test($('confirm-title').textContent), { title: $('confirm-title').textContent });
      $('confirm-no').click();
      await sleep(80);
      x.state.status.set(betaTasks[0], 'idle');
      check('Cancel leaves it listed', Boolean(rowOf(betaTasks[0])) && !archivedNow()[betaTasks[0]]);
      x.state.status.set(betaTasks[0], 'busy');
      openFolderNamed(alpha).click();
      await sleep(80);
      check('opening another folder while a task works asks first', $('confirm-box').open && /Stop the task that is working/.test($('confirm-title').textContent) && /Opening the folder alpha restarts the agent/.test($('confirm-text').textContent), { title: $('confirm-title').textContent, text: $('confirm-text').textContent });
      $('confirm-no').click();
      await sleep(300);
      check('Cancel stays in the folder, the task untouched', openIn(beta) && !$('confirm-box').open && x.state.status.get(betaTasks[0]) === 'busy');
      x.state.status.set(betaTasks[0], 'idle');

      const fix = alphaTasks[1];
      document.querySelector(`#tasks [data-archive-kept="${fix}"]`).click();
      await sleep(80);
      const fixBin = document.querySelector(`#tasks [data-delete="${fix}"]`);
      check('Close on a task of a folder that is not open: to Archived, and its bin waits for that folder', !keptButton(alpha, fix) && archivedNow()[fix] && same(archivedNow()[fix].dir, alpha) && fixBin && fixBin.disabled && /Open the folder alpha/.test(fixBin.title), { archived: archivedNow(), bin: fixBin && fixBin.title });
      document.querySelector(`#tasks [data-unarchive="${fix}"]`).click();
      await sleep(80);
      check('put back, it is listed under its folder again', Boolean(keptButton(alpha, fix)) && !archivedNow()[fix] && !head());

      // ---------- a kept task opens its folder, then itself ----------
      keptButton(alpha, alphaTasks[0]).click();
      await until(() => openIn(alpha) && x.state.current === alphaTasks[0] && document.querySelector(`#tasks .proj.open .task.active [data-session="${alphaTasks[0]}"]`), 90000, 'the kept alpha task, open');
      await until(() => $('thread').textContent.includes('first draft of the release notes'), 15000, 'its messages');
      const a1 = sidebar();
      check('a kept task opens its folder, then itself', $('title').textContent === 'Write the release notes for version 2.0', { title: $('title').textContent, sidebar: a1 });
      check('the folder left keeps its tasks as last seen', group(a1, 'beta') && group(a1, 'beta').kept.length === 2 && betaTasks.every((id) => keptButton(beta, id)), { beta: group(a1, 'beta') });
      theme('light');
      await sleep(250);
      await api.testShot('followup-4-kept-task-opened-daylight');
      theme('matrix');

      // ---------- the grips ----------
      const g0 = layout();
      check('standard widths before any drag', fits(g0) && g0.saved.side === null && g0.saved.panel === null && near(g0.side, standardSide(), 1.5) && near(g0.panel, 292) && near(g0.sideNow, g0.side, 1.5) && near(g0.panelNow, g0.panel), { layout: g0 });
      const edges = onEdges();
      check('the grips are separators on the inner edges, with a resize cursor', Math.abs(edges.side) <= 2 && Math.abs(edges.panel) <= 4 && ['side-grip', 'panel-grip'].every((id) => $(id).getAttribute('role') === 'separator' && $(id).getAttribute('aria-orientation') === 'vertical' && $(id).tabIndex === 0 && getComputedStyle($(id)).cursor === 'col-resize' && $(id).getAttribute('aria-valuemin')), {
        edges,
        labels: ['side-grip', 'panel-grip'].map((id) => $(id).getAttribute('aria-label')),
        rects: ['side-grip', 'panel-grip'].map((id) => { const r = $(id).getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]; }),
      });
      const d1 = await drag('side-grip', 1000);
      const g1 = layout();
      const sideMost1 = Math.min(480, Math.floor(g1.inner - 480 - g1.panel));
      check('while dragging: grabbing cursor, no text selection, then all cleared', d1.prevented && d1.dragging && d1.cursor === 'col-resize' && d1.select === 'none' && d1.cleared, { during: d1 });
      check('the tasks list stops at its widest', near(g1.side, sideMost1) && g1.saved.side === String(sideMost1) && g1.main >= 479, { layout: g1, expected: sideMost1 });
      await drag('side-grip', -1000);
      const g2 = layout();
      check('the tasks list stops at its least, 200 px', near(g2.side, 200) && g2.saved.side === '200', { layout: g2 });
      await drag('panel-grip', -1000);
      const g3 = layout();
      const panelMost3 = Math.min(560, Math.floor(g3.inner - 480 - 200));
      check('the side panel stops at its widest', near(g3.panel, panelMost3) && g3.saved.panel === String(panelMost3) && g3.main >= 479, { layout: g3, expected: panelMost3 });
      await drag('side-grip', 1000);
      const g4 = layout();
      const sideMost4 = Math.min(480, Math.floor(g4.inner - 480 - g4.panel));
      check('the main column keeps 480 px', near(g4.side, sideMost4) && g4.main >= 479 && fits(g4) && near(onEdges().side, 0, 2), { layout: g4, expected: sideMost4, edges: onEdges() });
      await drag('panel-grip', 1000);
      const g5 = layout();
      check('the side panel stops at its least, 240 px', near(g5.panel, 240) && g5.saved.panel === '240', { layout: g5 });

      // Keys: Home and End, the arrows (16 px; Shift 64 px). The panel grows to the left.
      $('side-grip').focus();
      await press('side-grip', 'Home');
      await press('side-grip', 'ArrowRight');
      await press('side-grip', 'ArrowRight', true);
      const k1 = layout();
      await press('panel-grip', 'Home');
      await press('panel-grip', 'ArrowLeft');
      await press('panel-grip', 'ArrowRight');
      await press('panel-grip', 'ArrowLeft', true);
      const k2 = layout();
      await press('panel-grip', 'End');
      const k3 = layout();
      check('the arrow keys, Home and End move the grips', k1.side === 280 && k1.sideNow === 280 && k1.saved.side === '280' && k2.panel === 304 && k2.panelNow === 304 && near(k3.panel, Math.min(560, k3.inner - 480 - 280)), { keys: [k1, k2, k3] });

      // The widths the second start must find again (the panel first: at its widest it leaves the list no room).
      await dragTo('panel', 380);
      await dragTo('side', 340);
      const g6 = layout();
      check('a drag lands on the width asked for', g6.side === 340 && g6.panel === 380 && g6.saved.side === '340' && g6.saved.panel === '380' && fits(g6), { layout: g6, edges: onEdges() });

      // Closed and opened again: at the width chosen.
      $('toggle-side').click();
      await sleep(80);
      const c1 = layout();
      const sideGripHidden = getComputedStyle($('side-grip')).display === 'none';
      $('toggle-side').click();
      await sleep(80);
      const c2 = layout();
      $('toggle-panel').click();
      await sleep(80);
      const c3 = layout();
      const panelGripHidden = getComputedStyle($('panel-grip')).display === 'none';
      const monitorClosed = localStorage.getItem('exyle.monitor');
      $('toggle-panel').click();
      await sleep(80);
      const c4 = layout();
      check('a closed list or panel opens again at its width', [c1, c2, c3, c4].every(fits) && c1.side === 0 && sideGripHidden && c2.side === 340 && c3.panel === 0 && panelGripHidden && monitorClosed === 'closed' && c4.panel === 380 && localStorage.getItem('exyle.monitor') === 'open' && c4.saved.side === '340' && c4.saved.panel === '380', { closed: [c1, c3], opened: [c2, c4] });

      return {
        ok: !failed.length && !violations.length,
        ...shared,
        violations,
        tasks: { alpha: alphaTasks, beta: betaTasks, chat },
        steps,
        shots: [
          {
            name: 'followup-5-resized-matrix',
            size: [1320, 860],
            wait: 700,
            script: `(async () => {
              const t = window.__layoutTest;
              t.theme('matrix');
              t.search('');
              document.getElementById('panel-grip').classList.add('dragging');
              await t.sleep(200);
              return { ok: true, layout: t.layout() };
            })()`,
          },
          {
            name: 'followup-6-resized-daylight',
            wait: 700,
            script: `(async () => {
              const t = window.__layoutTest;
              document.getElementById('panel-grip').classList.remove('dragging');
              document.getElementById('side-grip').classList.add('dragging');
              t.theme('light');
              await t.sleep(200);
              return { ok: true, layout: t.layout() };
            })()`,
          },
          {
            // A window narrower than the two chosen widths and 480 px: the panel gives way first, nothing is saved.
            name: 'followup-7-narrow-1180',
            size: [1180, 800],
            wait: 500,
            script: `(async () => {
              const t = window.__layoutTest;
              document.getElementById('side-grip').classList.remove('dragging');
              t.theme('matrix');
              await t.sleep(200);
              const l = t.layout();
              const over = Math.max(0, 340 + 380 + 480 - l.inner);
              const panel = Math.max(240, 380 - over);
              const ok = l.spill[0] === 0 && l.spill[1] === 0 && l.main >= 479 && Math.abs(l.panel - panel) <= 1 && Math.abs(l.side - Math.max(200, 340 - Math.max(0, over - (380 - panel)))) <= 1 && l.saved.side === '340' && l.saved.panel === '380';
              return { ok, layout: l, expected: { panel } };
            })()`,
          },
          {
            // A narrow window with the tasks list at its widest and the longest title bar (an update waiting): the
            // buttons on the right stay clear of the window's own buttons. Then back to 340 px and the panel open.
            name: 'followup-7b-narrow-wide-list',
            size: [960, 640],
            wait: 400,
            script: `(async () => {
              const t = window.__layoutTest;
              const $ = (id) => document.getElementById(id);
              if (window.__exyle.state.panelOpen) $('toggle-panel').click();
              await t.sleep(150);
              await t.dragTo('side', 480);
              const pill = $('update-pill');
              const label = pill.querySelector('.update-pill-label');
              const was = { kind: pill.dataset.kind, hidden: label.hidden, text: label.textContent };
              pill.dataset.kind = 'update';
              label.hidden = false;
              label.textContent = 'Update Exyle now';
              await t.sleep(150);
              const edge = innerWidth - parseFloat(getComputedStyle(document.querySelector('.titlebar')).paddingRight);
              const actions = document.querySelector('.tb-actions').getBoundingClientRect();
              const brand = document.querySelector('.brand').getBoundingClientRect();
              const l = t.layout();
              const ok = l.side >= 470 && actions.right <= edge + 1 && brand.right <= actions.left && l.spill[0] === 0;
              Object.assign(pill.dataset, { kind: was.kind });
              label.hidden = was.hidden;
              label.textContent = was.text;
              await t.dragTo('side', 340);
              $('toggle-panel').click();
              await t.sleep(150);
              return { ok, side: l.side, actionsRight: Math.round(actions.right), edge: Math.round(edge), brand: Math.round(brand.width), back: t.layout() };
            })()`,
          },
          {
            // The monitor closed: it reads nothing more, and the next start must keep it closed. A kept task that
            // is gone by then is planted for the second start.
            name: 'followup-8-monitor-closed',
            size: [1320, 860],
            wait: 6500,
            script: `(async () => {
              const t = window.__layoutTest;
              const $ = (id) => document.getElementById(id);
              const back = t.layout();
              $('toggle-panel').click();
              await t.sleep(1200);
              const at = $('sys-at').textContent;
              const before = JSON.stringify(t.readings());
              await t.sleep(4500);
              const still = $('sys-at').textContent === at && JSON.stringify(t.readings()) === before;
              const beta = window.__exyle.state.settings.projects.find((p) => /[\\\\/]beta$/.test(p));
              const all = JSON.parse(localStorage.getItem('exyle.projectTasks') || '{}');
              const k = Object.keys(all).find((p) => p.replace(/\\\\/g, '/').toLowerCase() === beta.replace(/\\\\/g, '/').toLowerCase());
              all[k] = [{ id: 'ses_gone0000000000000000000', title: 'An old task that was deleted', updated: Date.now() - 3600000 }, ...all[k]];
              localStorage.setItem('exyle.projectTasks', JSON.stringify(all));
              const shelf = JSON.parse(localStorage.getItem('exyle.archivedTasks') || '{}');
              shelf.ses_closed000000000000000000 = { title: 'A task closed before the restart', where: 'project', dir: beta, at: Date.now() - 60000 };
              localStorage.setItem('exyle.archivedTasks', JSON.stringify(shelf));
              const ok = back.inner >= 1300 && !window.__exyle.state.panelOpen && still && localStorage.getItem('exyle.monitor') === 'closed' && t.layout().main > back.main;
              return { ok, at, still, monitor: localStorage.getItem('exyle.monitor'), planted: k };
            })()`,
          },
        ],
      };
    }

    // ---------- the second start ----------
    const r0 = layout();
    check('the widths were kept', fits(r0) && r0.side === 340 && r0.saved.side === '340' && r0.saved.panel === '380' && $('app').style.getPropertyValue('--panel-w') === '380px', { layout: r0 });
    check('the monitor stays closed as it was left', !x.state.panelOpen && $('toggle-panel').getAttribute('aria-pressed') === 'false' && localStorage.getItem('exyle.monitor') === 'closed' && r0.panel === 0);
    await sleep(3000);
    check('a closed monitor reads nothing', $('sys-at').textContent === '' && !document.querySelector('#system .sys-trace'), { system: $('system').textContent.trim().slice(0, 80) });
    await until(() => group(sidebar(), 'beta') && group(sidebar(), 'beta').kept.length >= 3, 30000, 'beta\'s kept tasks');
    const s0 = sidebar();
    check('the other folder\'s tasks are still listed after a restart', group(s0, 'alpha').open && group(s0, 'beta').kept.includes('An old task that was deleted') && group(s0, 'beta').kept.includes('Sort the photo folder by month'), { sidebar: s0 });
    await api.testShot('followup-9-restart-matrix');
    const chatsFold = document.querySelector('#tasks button.fold-head[data-fold="chats"]');
    check('Chats are still folded after a restart', chatsFold && chatsFold.getAttribute('aria-expanded') === 'false' && !s0.chats.length && /^Chats\s*1/.test(s0.sections[1] || ''), { sections: s0.sections, chats: s0.chats });
    chatsFold.click();
    check('and unfold with a click', sidebar().chats.includes('Ideas for a weekend near the coast') && localStorage.getItem('exyle.foldedGroups') === '[]', { sidebar: sidebar() });
    const shelfHead = document.querySelector('#tasks [data-show-archived]');
    check('a task closed before the restart is still under Archived', shelfHead && /Archived\s*1/.test(shelfHead.textContent) && shelfHead.getAttribute('aria-expanded') === 'true', { head: shelfHead && shelfHead.textContent });
    const planted = document.querySelector('#tasks [data-unarchive="ses_closed000000000000000000"]');
    const plantedBin = document.querySelector('#tasks [data-delete="ses_closed000000000000000000"]');
    check('there it can be put back; its bin waits for its folder', planted && planted.textContent.includes('A task closed before the restart') && plantedBin && plantedBin.disabled && /Open the folder beta/.test(plantedBin.title), { bin: plantedBin && plantedBin.title });
    planted.click();
    await sleep(80);
    check('put back, Archived is empty and gone', !document.querySelector('#tasks [data-show-archived]') && localStorage.getItem('exyle.archivedTasks') === '{}');

    // A kept task that is gone: its folder opens, and nothing else.
    keptButton(beta, 'ses_gone0000000000000000000').click();
    await until(() => openIn(beta) && (keptFor(beta) || []).every((t) => t.id !== 'ses_gone0000000000000000000') && !document.querySelector('#tasks [data-kept-session="ses_gone0000000000000000000"]'), 90000, 'beta open without the gone task');
    await sleep(500);
    check('a kept task that is gone only opens its folder', x.state.current === null && $('title').textContent === 'New task' && group(sidebar(), 'beta').open && group(sidebar(), 'beta').live.length === 2, { title: $('title').textContent, sidebar: sidebar() });

    // A kept task from before the restart opens.
    const alphaKept = (keptFor(alpha) || [])[0];
    keptButton(alpha, alphaKept.id).click();
    await until(() => openIn(alpha) && x.state.current === alphaKept.id, 90000, 'the kept alpha task, open');
    check('a task kept from before the restart opens', $('title').textContent === alphaKept.title, { title: $('title').textContent, kept: alphaKept.title });

    // The monitor opens at the panel's kept width, and reads again.
    $('toggle-panel').click();
    await until(() => readings().memory >= 3, 20000, 'readings after opening');
    const r1 = layout();
    check('the monitor opens at the width kept, and its graphs move', r1.panel === 380 && x.state.panelOpen && localStorage.getItem('exyle.monitor') === 'open', { layout: r1, readings: readings() });

    // A double-click puts back the standard width, and forgets the one chosen.
    await doubleClick('side-grip');
    await doubleClick('panel-grip');
    const r2 = layout();
    check('a double-click puts back the standard widths', fits(r2) && near(r2.side, standardSide(), 1.5) && near(r2.panel, 292) && r2.saved.side === null && r2.saved.panel === null && !$('app').style.getPropertyValue('--side-w') && !$('app').style.getPropertyValue('--panel-w'), { layout: r2 });

    // What the main process says when a folder cannot be opened reads as it was written (a folder deleted since it
    // was listed gets "That folder is not there any more." the same way), not after Electron's own words.
    await x.switchProject('Z:\\exyle-layout-test-nowhere');
    const said = $('composer-error').textContent;
    check('an error from opening a folder reads plainly', said === 'Open that folder with Open folder first.' && openIn(alpha), { said });
    $('composer-error').textContent = '';
    $('composer-error').hidden = true;
    return {
      ok: !failed.length && !violations.length,
      ...shared,
      violations,
      steps,
      shots: [{ name: 'followup-10-reset-daylight', size: [1320, 860], wait: 900, script: 'window.__layoutTest.theme(\'light\'); ({ ok: true, layout: window.__layoutTest.layout() })' }],
    };
  } catch (e) {
    return { ok: false, ...shared, steps, violations, error: String((e && e.message) || e), engine: x && x.state.engine };
  }
})();
