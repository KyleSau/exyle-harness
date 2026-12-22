'use strict';
/*
 * Skills in the window, as in Claude Code: typing "/" in the message box shows the commands (/skills, the engine's
 * commands and every skill that is on); /skills opens a panel that lists the skills, where they come from, and lets
 * the person use one, add one (a folder with a SKILL.md, or a new one written here), turn one off or remove it.
 * The main process keeps the files and the settings (main/skills.js); app.js runs "/name arguments" as before.
 */
(function () {
  const api = window.exyle;
  const x = window.__exyle;
  const esc = window.escapeHtml;
  const $ = (id) => document.getElementById(id);
  if (!api || !api.skills || !x) return;
  const input = $('input');
  const composer = $('composer');

  // ---------- the / menu ----------
  const OWN = [{ name: 'skills', description: 'See, use, add and turn off skills', source: 'exyle' }];
  const menu = document.createElement('div');
  menu.id = 'slash-menu';
  menu.className = 'slash-menu';
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', 'Commands');
  menu.hidden = true;
  composer.prepend(menu);
  let items = [];
  let at = 0;

  const kindLabel = (c) => (c.source === 'skill' ? 'skill' : c.source === 'exyle' ? '' : 'command');
  function matches(text) {
    const m = /^\/([\w.:-]*)$/.exec(text);
    if (!m) return null;
    const q = m[1].toLowerCase();
    const all = [...OWN, ...(x.state.commandList || []).filter((c) => !OWN.some((o) => o.name === c.name))];
    // Names that start with what was typed first, then names that contain it.
    return [...all.filter((c) => c.name.toLowerCase().startsWith(q)), ...all.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q))];
  }
  function renderMenu() {
    const found = matches(input.value);
    if (!found || !found.length) {
      menu.hidden = true;
      items = [];
      return;
    }
    items = found.slice(0, 50);
    at = Math.min(at, items.length - 1);
    menu.innerHTML = items
      .map((c, i) => `<button type="button" class="slash-item${i === at ? ' on' : ''}" role="option" aria-selected="${i === at}" data-i="${i}">
        <span class="slash-name">/${esc(c.name)}</span>${kindLabel(c) ? `<span class="slash-kind">${kindLabel(c)}</span>` : ''}
        <span class="slash-desc">${esc(c.description || '')}</span></button>`)
      .join('');
    menu.hidden = false;
    const on = menu.querySelector('.slash-item.on');
    if (on) on.scrollIntoView({ block: 'nearest' });
  }
  function pick(i) {
    const c = items[i];
    menu.hidden = true;
    if (!c) return;
    if (c.source === 'exyle' && c.name === 'skills') {
      input.value = '';
      input.dispatchEvent(new Event('input'));
      open();
      return;
    }
    input.value = `/${c.name} `;
    input.dispatchEvent(new Event('input'));
    input.focus();
  }
  input.addEventListener('input', () => {
    at = 0;
    renderMenu();
  });
  input.addEventListener('blur', () => setTimeout(() => (menu.hidden = true), 150));
  menu.addEventListener('mousedown', (e) => e.preventDefault());
  menu.addEventListener('click', (e) => {
    const b = e.target.closest('.slash-item');
    if (b) pick(Number(b.dataset.i));
  });
  // Capture: before app.js's own Enter-to-send.
  document.addEventListener('keydown', (e) => {
    if (e.target !== input) return;
    if (!menu.hidden && items.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        at = (at + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
        renderMenu();
      } else if ((e.key === 'Enter' && !e.shiftKey && !e.isComposing) || e.key === 'Tab') {
        // Enter on a command typed out in full runs it, as before; otherwise it picks the highlighted one.
        const typed = input.value.trim().slice(1);
        if (e.key === 'Enter' && typed === items[at].name && items[at].source !== 'exyle') {
          menu.hidden = true;
          return;
        }
        pick(at);
      } else if (e.key === 'Escape') menu.hidden = true;
      else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    } else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && input.value.trim() === '/skills') {
      e.preventDefault();
      e.stopImmediatePropagation();
      input.value = '';
      input.dispatchEvent(new Event('input'));
      open();
    }
  }, true);
  document.addEventListener('submit', (e) => {
    if (e.target === composer && input.value.trim() === '/skills') {
      e.preventDefault();
      e.stopImmediatePropagation();
      input.value = '';
      input.dispatchEvent(new Event('input'));
      open();
    }
  }, true);

  // ---------- the /skills panel ----------
  const dlg = document.createElement('dialog');
  dlg.id = 'skills-dialog';
  dlg.className = 'modal skills-modal';
  dlg.setAttribute('aria-labelledby', 'skills-heading');
  dlg.innerHTML = `<form method="dialog" class="modal-body">
      <h2 id="skills-heading">Skills</h2>
      <p class="dim small">A skill is a set of instructions for one kind of job, with any scripts it needs. Exyle uses one by itself when the task fits its description, or now when you type <span class="mono">/name</span>. What a skill tells Exyle to run still follows your setting for changes and commands.</p>
      <div id="skills-folder" class="skills-folder" hidden></div>
      <p id="skills-busy" class="dim small" hidden>A task is running. Adding, removing or turning off a skill restarts the agent, so wait for it to finish or stop it first.</p>
      <ul id="skills-list" class="skills-list"></ul>
      <div class="row skills-add">
        <button id="skills-new" class="btn" type="button">New skill</button>
        <button id="skills-import" class="btn" type="button">Add from folder…</button>
      </div>
      <fieldset id="skills-form" class="field skills-form" hidden>
        <legend>New skill</legend>
        <label for="skill-name" class="small">Name <span class="dim">(lowercase, hyphens: release-notes)</span></label>
        <input id="skill-name" type="text" maxlength="64" spellcheck="false" />
        <label for="skill-desc" class="small">When to use it <span class="dim">(one line; Exyle reads this to decide)</span></label>
        <input id="skill-desc" type="text" maxlength="1024" />
        <label for="skill-body" class="small">Instructions</label>
        <textarea id="skill-body" rows="7" spellcheck="false"></textarea>
        <div class="row"><span class="grow"></span><button id="skill-cancel" class="btn ghost" type="button">Cancel</button><button id="skill-save" class="btn primary" type="button">Save skill</button></div>
      </fieldset>
      <p id="skills-status" class="dim small" role="status" hidden></p>
      <p id="skills-error" class="error" role="alert" hidden></p>
      <div class="row modal-actions"><span class="grow"></span><button class="btn" value="close" type="submit">Close</button></div>
    </form>`;
  document.body.appendChild(dlg);
  const q = (id) => dlg.querySelector(`#${id}`);
  let data = { skills: [], folder: null };
  let working = false;

  const busyTask = () => [...x.state.status.values()].some((s) => s === 'busy' || s === 'retry');
  function say(id, text) {
    const el = q(id);
    el.textContent = text || '';
    el.hidden = !text;
  }
  const where = (s) => (s.source === 'mine' ? 'Yours' : `This folder · ${s.where}`);
  function render() {
    const busy = busyTask();
    q('skills-busy').hidden = !busy;
    const lock = busy || working;
    const f = data.folder;
    const box = q('skills-folder');
    box.hidden = !f;
    if (f) {
      box.innerHTML = f.inUse
        ? `<p class="small">Using this folder's skills (${esc(f.dirs.join(', '))}).</p><button id="skills-folder-btn" class="btn ghost" type="button">Stop using them</button>`
        : `<p class="small">This folder has ${f.count} skill${f.count === 1 ? '' : 's'} in ${esc(f.dirs.join(', '))}. They are not in use: a skill can tell Exyle to run the scripts that come with it, so only use them if you trust this folder.</p><button id="skills-folder-btn" class="btn" type="button">Use this folder's skills</button>`;
      q('skills-folder-btn').disabled = lock;
    }
    const list = q('skills-list');
    if (!data.skills.length) {
      list.innerHTML = '<li class="skills-empty dim small">No skills yet. Add a folder that has a SKILL.md (from Claude Code or another agent), or write a new one.</li>';
    } else {
      list.innerHTML = data.skills
        .map((s, i) => {
          const usable = s.on && s.inUse && !s.broken;
          return `<li class="skill${usable ? '' : ' off'}" data-i="${i}">
            <div class="skill-head"><span class="skill-name mono">/${esc(s.name)}</span><span class="skill-from">${esc(s.inUse ? where(s) : `${where(s)} · not in use`)}</span></div>
            <p class="skill-desc small">${esc(s.broken || s.description)}</p>
            <div class="row skill-actions">
              <button type="button" class="btn small" data-act="use"${usable ? '' : ' disabled'}>Use</button>
              <label class="check small"><input type="checkbox" data-act="on"${s.on ? ' checked' : ''}${lock ? ' disabled' : ''} /> <span>On</span></label>
              <span class="grow"></span>
              ${s.source === 'mine' ? `<button type="button" class="btn ghost small" data-act="remove"${lock ? ' disabled' : ''}>Remove</button>` : ''}
            </div></li>`;
        })
        .join('');
    }
    for (const id of ['skills-new', 'skills-import', 'skill-save']) q(id).disabled = lock;
  }
  async function refresh() {
    try {
      data = await api.skills.list();
    } catch (e) {
      say('skills-error', e.message);
    }
    render();
  }
  /** A change restarts the agent (main/index.js); the / menu is read again once it is back. */
  async function change(run, done) {
    if (busyTask()) return render();
    working = true;
    say('skills-error', '');
    say('skills-status', 'Saving and restarting the agent…');
    render();
    try {
      const r = await run();
      if (r) data = r.skills ? r : data;
      say('skills-status', done ? done(r) : '');
      if (x.ready()) await x.loadCommands();
    } catch (e) {
      say('skills-status', '');
      say('skills-error', String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    } finally {
      working = false;
      render();
    }
  }

  q('skills-list').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    const li = e.target.closest('.skill');
    if (!b || !li) return;
    const s = data.skills[Number(li.dataset.i)];
    if (b.dataset.act === 'use') {
      dlg.close();
      input.value = `/${s.name} `;
      input.dispatchEvent(new Event('input'));
      menu.hidden = true;
      input.focus();
    } else if (b.dataset.act === 'remove') {
      if (!confirm(`Remove the skill ${s.name}? Its folder in exyle is deleted.`)) return;
      change(() => api.skills.remove(s.name), () => `Removed ${s.name}.`);
    }
  });
  q('skills-list').addEventListener('change', (e) => {
    const b = e.target.closest('[data-act="on"]');
    const li = e.target.closest('.skill');
    if (!b || !li) return;
    const s = data.skills[Number(li.dataset.i)];
    change(() => api.skills.setOn(s.name, b.checked), () => `${s.name} is ${b.checked ? 'on' : 'off'}.`);
  });
  q('skills-folder').addEventListener('click', (e) => {
    if (!e.target.closest('#skills-folder-btn')) return;
    const on = !(data.folder && data.folder.inUse);
    change(() => api.skills.useFolder(on), () => (on ? "Using this folder's skills." : "This folder's skills are not in use."));
  });
  q('skills-import').addEventListener('click', () => change(() => api.skills.importFolder(), (r) => (r && r.added ? `Added ${r.added.name}.` : '')));
  q('skills-new').addEventListener('click', () => {
    q('skills-form').hidden = false;
    q('skill-name').focus();
  });
  q('skill-cancel').addEventListener('click', () => (q('skills-form').hidden = true));
  q('skill-save').addEventListener('click', () => {
    const s = { name: q('skill-name').value.trim(), description: q('skill-desc').value.trim(), instructions: q('skill-body').value };
    change(async () => {
      const r = await api.skills.create(s);
      q('skills-form').hidden = true;
      for (const id of ['skill-name', 'skill-desc', 'skill-body']) q(id).value = '';
      return r;
    }, () => `Added ${s.name}. Type /${s.name} to use it.`);
  });

  function open() {
    say('skills-error', '');
    say('skills-status', '');
    q('skills-form').hidden = true;
    if (!dlg.open) dlg.showModal();
    refresh();
  }

  window.exyleSkills = { open, refresh, menuNames: () => (menu.hidden ? [] : items.map((c) => c.name)), dialog: dlg };
})();
