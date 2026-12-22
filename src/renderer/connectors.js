'use strict';
/*
 * Settings > Connectors (main/connectors.js): the person's own MCP servers, one row each with an On switch and
 * Remove, a form to add one by its command or URL, and the "Describe pictures" switch (main/mcp-bridge.js). Every change applies at once: main restarts the
 * engine with the new list.
 */
(function () {
  const api = window.exyle && window.exyle.connectors;
  const $ = (id) => document.getElementById(id);
  const esc = window.escapeHtml || ((s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`));
  if (!api || !$('connectors-list')) return;

  let view = { list: [], describePictures: true, canDescribe: false, presets: {} };
  let busy = false;
  let found = null; // "Find in my other apps": null until asked, then the list main found
  let finding = false;
  const settingsNote = (names) => (names && names.length ? ` · uses ${names.slice(0, 3).map(esc).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}` : '');

  const target = (c) => (c.url ? c.url : c.command.join(' '));
  const presetOf = (c) => Object.values(view.presets || {}).find((p) => !c.url && c.command.join(' ') === p.command);

  function fail(e) {
    const el = $('connectors-error');
    el.textContent = e ? String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : '';
    el.hidden = !el.textContent;
  }

  function render() {
    const rows = view.list.map((c) => {
      const p = presetOf(c);
      const steps = p
        ? `<details class="small"><summary class="dim">Set up ${esc(p.name)}</summary><ol class="connector-steps">${p.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol></details>`
        : '';
      return `<li class="linked-row" data-connector="${esc(c.id)}">
        <span class="dot ${c.on ? 'ok' : ''}"></span>
        <span class="linked-what"><strong>${esc(c.name)}</strong><span class="dim small" title="${esc(target(c))}">${c.on ? 'On' : 'Off'} · ${esc(target(c))}${settingsNote(c.settings)}</span>${steps}</span>
        <span class="linked-actions">
          <label class="check small"><input type="checkbox" role="switch" data-conn-on="${esc(c.id)}"${c.on ? ' checked' : ''}${busy ? ' disabled' : ''} /> <span>On</span></label>
          <button type="button" class="btn ghost small" data-conn-remove="${esc(c.id)}"${busy ? ' disabled' : ''}>Remove</button>
        </span>
      </li>`;
    });
    $('connectors-list').innerHTML = rows.length ? rows.join('') : '<li class="dim small">No connectors yet.</li>';
    renderFound();
    $('connector-describe').checked = view.describePictures;
    $('connector-describe').disabled = busy;
    $('connector-add').disabled = busy;
    const note = $('connector-describe').closest('label').querySelector('small');
    if (note && !view.canDescribe && !note.dataset.noModel) {
      note.dataset.noModel = '1';
      note.textContent += ' No vision model is currently available. Exyle saves the images and shows their location.';
    }
  }

  function renderFound() {
    const ul = $('connectors-found');
    if (!ul) return;
    $('connector-find').disabled = busy || finding;
    ul.hidden = !finding && !found;
    if (finding) {
      ul.innerHTML = '<li class="dim small">Looking…</li>';
      return;
    }
    if (!found) return;
    if (!found.length) {
      ul.innerHTML = '<li class="dim small">None found. Exyle looks in Claude Code, Claude Desktop, Codex, Cursor, VS Code and Windsurf.</li>';
      return;
    }
    const have = new Set(view.list.map((c) => c.name.toLowerCase()));
    ul.innerHTML = found
      .map((f) => {
        const added = have.has(f.name.toLowerCase());
        return `<li class="linked-row linked-found-row">
        <span class="dot"></span>
        <span class="linked-what"><strong>${esc(f.name)}</strong><span class="dim small" title="${esc(f.what)}">From ${esc(f.app)}${f.off ? ' (off there)' : ''} · ${esc(f.what)}${settingsNote(f.settings)}</span></span>
        <span class="linked-actions">${added ? '<span class="dim small">Added</span>' : `<button type="button" class="btn small" data-conn-import="${esc(f.key)}"${busy ? ' disabled' : ''}>Add</button>`}</span>
      </li>`;
      })
      .join('');
  }

  async function act(fn) {
    if (busy) return false;
    fail('');
    busy = true;
    render();
    try {
      if (!(await window.exyleAppearance.beforeRestart('Changing connectors'))) return false;
      view = await fn();
      return true;
    } catch (e) {
      fail(e);
      return false;
    } finally {
      busy = false;
      render();
    }
  }

  $('connector-add').addEventListener('click', async () => {
    const t = $('connector-target').value.trim();
    const o = { name: $('connector-name').value, ...(/^https?:\/\//i.test(t) ? { url: t } : { command: t }) };
    if (await act(() => api.add(o))) {
      $('connector-name').value = '';
      $('connector-target').value = '';
    }
  });
  for (const id of ['connector-name', 'connector-target']) {
    $(id).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        $('connector-add').click();
      }
    });
  }
  $('connector-find').addEventListener('click', async () => {
    fail('');
    finding = true;
    render();
    try {
      found = await api.find();
    } catch (e) {
      fail(e);
    } finally {
      finding = false;
      render();
    }
  });
  $('connectors-found').addEventListener('click', (e) => {
    const t = e.target.closest('[data-conn-import]');
    if (t) act(() => api.import(t.dataset.connImport));
  });
  $('connector-describe').addEventListener('change', (e) => {
    const checked = e.target.checked;
    act(() => api.describe(checked));
  });
  $('connectors-list').addEventListener('change', (e) => {
    const t = e.target.closest('[data-conn-on]');
    if (t) {
      const checked = t.checked;
      act(() => api.setOn(t.dataset.connOn, checked));
    }
  });
  $('connectors-list').addEventListener('click', (e) => {
    const t = e.target.closest('[data-conn-remove]');
    if (!t) return;
    const c = view.list.find((x) => x.id === t.dataset.connRemove);
    if (c && window.confirm(`Remove ${c.name}? Exyle stops starting it. The program itself stays installed.`)) act(() => api.remove(c.id));
  });

  $('settings').addEventListener('close', () => {
    $('connector-name').value = '';
    $('connector-target').value = '';
    found = null;
    fail('');
    renderFound();
  });
  api.list().then((v) => {
    view = v;
    render();
  }, fail);
})();
