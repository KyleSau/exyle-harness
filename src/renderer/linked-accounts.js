'use strict';
/*
 * Settings > Coding agents: Claude Code, Codex, OpenCode, Grok Build and the other coding agents installed on this
 * computer, one row each, with Connect and Disconnect (main/linked keeps a connected one as a "profile").
 * Nothing is linked, started or asked anything until the person clicks: Connect links the agent on this computer's
 * own sign-in for it and checks it once, Check asks it again, Disconnect unlinks it (the agent's own sign-in on this
 * computer stays as it is). Opening the window starts none of them.
 * Agents with a documented folder of their own (Claude Code, Codex, Gemini CLI, Goose, Kiro CLI) can also have more
 * accounts ("Add account…", signed in through the agent's own login in a terminal), and "Other agent" takes the
 * command of any agent that speaks ACP. exyle never sees a password or token.
 * The Model menu (app.js renderModel) lists connected ones as "Claude · My usual sign-in", "ChatGPT · Work".
 */
(function () {
  /**
   * The rows, in this order. vendor/agent as main/linked/profiles.js (VENDORS) and acp-agents.js (PRESETS) take them;
   * own: the agent documents a folder of its own (homeVar), so it can have more than one account. Kept in step with
   * main by test/coding-agents.test.js.
   */
  const AGENTS = [
    { key: 'claude-code', vendor: 'claude-code', name: 'Claude Code', plan: 'your Claude plan', own: true },
    { key: 'codex', vendor: 'codex', name: 'Codex', plan: 'your ChatGPT plan', own: true },
    { key: 'acp:opencode', vendor: 'acp', agent: 'opencode', name: 'OpenCode' },
    { key: 'acp:grok', vendor: 'acp', agent: 'grok', name: 'Grok Build' },
    { key: 'acp:gemini', vendor: 'acp', agent: 'gemini', name: 'Gemini CLI', own: true },
    { key: 'acp:qwen', vendor: 'acp', agent: 'qwen', name: 'Qwen Code' },
    { key: 'acp:goose', vendor: 'acp', agent: 'goose', name: 'Goose', own: true },
    { key: 'acp:kiro', vendor: 'acp', agent: 'kiro', name: 'Kiro CLI', own: true },
    { key: 'acp:antigravity', vendor: 'acp', agent: 'antigravity', name: 'Antigravity CLI' },
  ];
  const OTHER = { key: 'acp:other', vendor: 'acp', agent: 'other', name: 'Other agent (ACP)', other: true };

  /** The row a profile belongs to: 'claude-code', 'codex' or 'acp:<preset>'. */
  const keyOf = (p) => (p.vendor === 'acp' ? `acp:${p.agentKey || p.agent || 'other'}` : p.vendor);

  /** One entry per row, { agent, profiles }. A profile of an agent not listed goes under Other: nothing a person set up is left out. */
  function rows(profiles) {
    const list = AGENTS.map((agent) => ({ agent, profiles: [] }));
    const other = { agent: OTHER, profiles: [] };
    for (const p of profiles || []) (list.find((r) => r.agent.key === keyOf(p)) || other).profiles.push(p);
    return [...list, other];
  }

  /** A connected one's line: "Connected" until it has been checked in this run (Connect checks once, Check asks again). */
  function statusText(p, checking = false) {
    if (checking) return 'Checking…';
    const s = p.status;
    if (!s) return 'Connected';
    if (!s.installed) return `${p.cli} is not installed on this computer`;
    const v = s.version ? ` · ${p.cli} ${s.version}` : '';
    if (s.signedIn === true) return `Signed in${s.how ? ` (${s.how})` : ''}${v}`;
    if (s.signedIn === false) return `Not signed in${v}`;
    if (p.vendor === 'acp') return `Installed${v}`;
    return `Could not tell whether it is signed in${v}`;
  }

  /** The dot: busy while checking, ok when checked and ready, warn when checked and it needs something, plain before. */
  function dotOf(p, checking = false) {
    if (checking) return 'busy';
    const s = p.status;
    if (!s) return '';
    return s.installed && (s.signedIn === true || (p.vendor === 'acp' && s.signedIn === null)) ? 'ok' : 'warn';
  }

  /** Sign in (the agent's own login in a terminal) is offered unless a check found it signed in or not installed. */
  const canSignIn = (p) => (p.vendor !== 'acp' || Boolean(p.canSignIn)) && !(p.status && (p.status.signedIn === true || !p.status.installed));

  window.exyleCodingAgents = { AGENTS, OTHER, keyOf, rows, statusText, dotOf, canSignIn };

  const $ = (id) => document.getElementById(id);
  const esc = window.escapeHtml;
  const api = window.exyle && window.exyle.linked;
  const L = (window.exyleLinked = { profiles: [] });
  if (!api) return;

  const checking = new Set(); // profile ids whose Check is running
  const connecting = new Set(); // row keys whose Connect is linking and checking
  let formFor = ''; // the row whose "Add account" / "Add agent" form is open
  let found = null; // Detect's answer (main linked:detect): [{ key, found: [{ path, where }], current }]
  let detecting = false;

  const button = (cls, attrs, label) => `<button type="button" class="btn ${cls} small" ${attrs}>${label}</button>`;
  const ownSignIn = (p) => !(p.useDefault || (p.vendor === 'acp' && !p.ownFolder));
  const where = (p) => (ownSignIn(p) ? 'a sign-in of its own' : "this computer's sign-in");

  function actions(p) {
    const s = p.status || {};
    const out = [];
    if (s.installed === false) out.push(button('ghost', `data-lk-install="${esc(keyOf(p))}"`, `Install ${esc(p.cli)}…`));
    else if (canSignIn(p)) out.push(button('ghost', `data-lk-signin="${esc(p.id)}"`, 'Sign in'));
    out.push(button('ghost', `data-lk-check="${esc(p.id)}"${checking.has(p.id) ? ' disabled' : ''}`, 'Check'));
    return out.join('');
  }

  function line(p, row) {
    const busy = checking.has(p.id) || (connecting.has(row.agent.key) && !p.status);
    return { text: `${statusText(p, busy)} · ${where(p)}`, dot: dotOf(p, busy) };
  }

  function form(agent) {
    const other = agent.other;
    return `<li class="linked-form"><div class="row linked-add">
      ${other ? '<input id="linked-command" type="text" maxlength="300" placeholder="Command that starts it in ACP mode, like: my-agent acp" aria-label="Command for the agent" />' : ''}
      <input id="linked-name" type="text" maxlength="40" placeholder="${other ? 'Name, like Mine' : 'Name, like Work'}" aria-label="Name for it" />
      ${button('', `data-lk-add="${esc(agent.key)}"`, 'Add')}
      ${button('ghost', 'data-lk-form=""', 'Cancel')}
    </div><p class="dim small">${
      other
        ? 'Exyle starts it with that command when you give it a task. It signs in with its own login.'
        : `A second ${esc(agent.name)} account with a sign-in of its own, kept in a folder of exyle's. After adding it, click Sign in.`
    }</p></li>`;
  }

  function rowHtml(row) {
    const { agent, profiles } = row;
    const one = profiles.length === 1 ? profiles[0] : null;
    const more = agent.other ? button('ghost', `data-lk-form="${esc(agent.key)}"`, 'Add agent…') : agent.own && profiles.length ? button('ghost', `data-lk-form="${esc(agent.key)}"`, 'Add account…') : '';
    let dot = '';
    let text;
    let tail;
    if (!profiles.length) {
      const busy = connecting.has(agent.key);
      dot = busy ? 'busy' : '';
      text = busy ? 'Connecting…' : agent.other ? 'Any coding agent that speaks ACP, started by its command' : `Not connected${agent.plan ? ` · runs on ${agent.plan}` : ''}`;
      tail = agent.other ? '' : button('', `data-lk-connect="${esc(agent.key)}"${busy ? ' disabled' : ''}`, 'Connect');
    } else if (one) {
      ({ text, dot } = line(one, row));
      if (ownSignIn(one) || agent.other) text = `${one.name} · ${text}`;
      tail = actions(one) + button('ghost', `data-lk-disconnect="${esc(one.id)}"`, 'Disconnect');
    } else {
      text = `${profiles.length} accounts connected`;
      tail = button('ghost', `data-lk-disconnect-all="${esc(agent.key)}"`, 'Disconnect all');
    }
    const head = `<li class="linked-row agent-row" data-agent="${esc(agent.key)}">
      <span class="dot ${dot}"></span>
      <span class="linked-what"><strong>${esc(agent.name)}</strong><span class="dim small" title="${esc(text)}">${esc(text)}</span></span>
      <span class="linked-actions">${more}${tail}</span>
    </li>`;
    const subs = one
      ? ''
      : profiles
          .map((p) => {
            const l = line(p, row);
            return `<li class="linked-row linked-sub" data-lk="${esc(p.id)}">
              <span class="dot ${l.dot}"></span>
              <span class="linked-what"><strong>${esc(p.name)}</strong><span class="dim small" title="${esc(l.text)}">${esc(l.text)}</span></span>
              <span class="linked-actions">${actions(p)}${button('ghost', `data-lk-disconnect="${esc(p.id)}"`, 'Disconnect')}</span>
            </li>`;
          })
          .join('');
    return head + subs + (formFor === agent.key ? form(agent) : '');
  }

  function render() {
    const box = $('linked-list');
    if (!box) return;
    // Keep what is being typed in the add form across a redraw (a check can finish while the person types).
    const keep = { name: $('linked-name') && $('linked-name').value, command: $('linked-command') && $('linked-command').value, focus: document.activeElement && document.activeElement.id };
    box.innerHTML = rows(L.profiles).map(rowHtml).join('');
    if ($('linked-name') && keep.name != null) $('linked-name').value = keep.name;
    if ($('linked-command') && keep.command != null) $('linked-command').value = keep.command;
    if (keep.focus && /^linked-(name|command)$/.test(keep.focus) && $(keep.focus)) $(keep.focus).focus();
  }

  function set(view) {
    L.profiles = Array.isArray(view) ? view : [];
    render();
    renderFound();
    if (window.__exyle && window.__exyle.renderModel) window.__exyle.renderModel();
  }

  function fail(e) {
    const el = $('linked-error');
    if (!el) return;
    el.textContent = String((e && e.message) || e || '').replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    el.hidden = !el.textContent;
  }

  async function act(fn) {
    fail('');
    try {
      const v = await fn();
      if (Array.isArray(v)) set(v);
      return v;
    } catch (e) {
      fail(e);
    }
  }

  const agentOf = (key) => AGENTS.find((a) => a.key === key) || (key === OTHER.key ? OTHER : null);
  const confirmed = (text) => window.confirm(text);

  async function disconnect(list, agent) {
    if (!list.length) return;
    const own = list.filter(ownSignIn).length;
    const text =
      list.length === 1
        ? ownSignIn(list[0])
          ? `Disconnect ${list[0].label}? Its sign-in, kept in a folder of exyle's, is deleted. Tasks that ran on it stay in the list.`
          : `Disconnect ${agent ? agent.name : list[0].label}? Its own sign-in on this computer stays as it is. Tasks that ran on it stay in the list.`
        : `Disconnect ${agent.name} (${list.length} accounts)?${own ? " Sign-ins kept in folders of exyle's are deleted." : ''} Its own sign-in on this computer stays as it is. Tasks that ran on them stay in the list.`;
    if (!confirmed(text)) return;
    await act(async () => {
      let v = null;
      for (const p of list) v = await api.remove(p.id);
      return v;
    });
  }

  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-lk-connect],[data-lk-disconnect],[data-lk-disconnect-all],[data-lk-form],[data-lk-add],[data-lk-signin],[data-lk-check],[data-lk-install]');
    if (!t || !$('linked-list') || !$('linked-list').contains(t)) return;
    const d = t.dataset;
    if (d.lkConnect) {
      // The click is the person's yes: link the agent on this computer's sign-in for it; main checks it once.
      const a = agentOf(d.lkConnect);
      if (!a) return;
      connecting.add(a.key);
      render();
      act(() => api.add({ vendor: a.vendor, agent: a.agent, useDefault: true })).then((v) => {
        if (!v) {
          connecting.delete(a.key);
          render();
        }
      });
    } else if (d.lkDisconnect) {
      const p = L.profiles.find((x) => x.id === d.lkDisconnect);
      if (p) disconnect([p], agentOf(keyOf(p)));
    } else if (d.lkDisconnectAll) {
      const row = rows(L.profiles).find((r) => r.agent.key === d.lkDisconnectAll);
      if (row) disconnect(row.profiles, row.agent);
    } else if ('lkForm' in d) {
      formFor = formFor === d.lkForm ? '' : d.lkForm;
      fail('');
      render();
      const first = $('linked-command') || $('linked-name');
      if (formFor && first) first.focus();
    } else if (d.lkAdd) {
      const a = agentOf(d.lkAdd);
      if (!a) return;
      const name = $('linked-name') ? $('linked-name').value : '';
      const command = $('linked-command') ? $('linked-command').value : '';
      const o = a.other ? { vendor: 'acp', agent: 'other', command, name } : { vendor: a.vendor, agent: a.agent, name, useDefault: false };
      act(() => api.add(o)).then((v) => {
        if (v) {
          formFor = '';
          connecting.add(a.key); // main checks the new one once; linked:changed brings the answer
          render();
        }
      });
    } else if (d.lkSignin) {
      act(async () => {
        const r = await api.signIn(d.lkSignin);
        if (r && r.opened) fail(''); // the terminal window is open; Check once it says signed in
        return null;
      });
    } else if (d.lkInstall) act(() => api.install(d.lkInstall).then(() => null));
    else if (d.lkCheck) {
      const id = d.lkCheck;
      checking.add(id);
      render();
      act(() => api.check(id)).finally(() => {
        checking.delete(id);
        render();
      });
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !e.target || !/^linked-(name|command)$/.test(e.target.id)) return;
    e.preventDefault();
    const add = document.querySelector('#linked-list [data-lk-add]');
    if (add) add.click();
  });

  // Detect: Detect only looks for the agents' programs,
  // also inside the ChatGPT app and code editors (main/linked/cli.js detect), and lists each copy it found. A copy is
  // used, and its agent connected on this computer's sign-in, only when the person clicks Connect beside it.
  const sameFile = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  const shortPath = (f) => (String(f).length > 64 ? `…${String(f).slice(-62)}` : String(f));
  function renderFound() {
    const ul = $('linked-found');
    if (!ul) return;
    ul.hidden = !found && !detecting;
    if (detecting) {
      ul.innerHTML = '<li class="linked-row linked-found-row"><span class="dot busy"></span><span class="linked-what"><span class="dim small">Looking…</span></span></li>';
      return;
    }
    if (!found) {
      ul.innerHTML = '';
      return;
    }
    const items = [];
    const missing = [];
    for (const r of found) {
      const agent = agentOf(r.key);
      if (!agent) continue;
      if (!r.found.length) {
        missing.push(agent.name);
        continue;
      }
      const row = rows(L.profiles).find((x) => x.agent.key === r.key);
      const connected = Boolean(row && row.profiles.length);
      for (const f of r.found.slice(0, 3)) {
        const inUse = connected && r.current && sameFile(r.current, f.path);
        items.push(`<li class="linked-row linked-found-row"><span class="dot ${inUse ? 'ok' : ''}"></span>
          <span class="linked-what"><strong>${esc(agent.name)}</strong><span class="dim small" title="${esc(f.path)}">${inUse ? 'Connected, ' : 'Found '}${esc(f.where)} · ${esc(shortPath(f.path))}</span></span>
          <span class="linked-actions">${inUse ? '' : button('', `data-lk-use="${esc(r.key)}" data-lk-file="${esc(f.path)}"`, 'Connect')}</span></li>`);
      }
    }
    if (!items.length) items.push('<li class="linked-row linked-found-row"><span class="linked-what"><span class="dim small">No coding agents found on this computer. Install one, then click Find agents again.</span></span></li>');
    if (missing.length) items.push(`<li class="dim small">Not found: ${esc(missing.join(', '))}</li>`);
    ul.innerHTML = items.join('');
  }
  async function detect() {
    if (!api.detect) return;
    detecting = true;
    renderFound();
    try {
      found = await api.detect();
      fail('');
    } catch (e) {
      found = null;
      fail(e);
    }
    detecting = false;
    renderFound();
  }
  document.addEventListener('click', (e) => {
    const t = e.target.closest('#linked-detect,[data-lk-use]');
    if (!t) return;
    if (t.id === 'linked-detect') {
      detect();
      return;
    }
    // The click is the person's yes for this copy: main keeps it, connects the agent and checks it once.
    t.disabled = true;
    t.textContent = 'Connecting…';
    act(() => api.use(t.dataset.lkUse, t.dataset.lkFile)).then(detect);
  });

  $('settings')?.addEventListener('close', () => {
    formFor = '';
    found = null;
    fail('');
    render();
    renderFound();
  });
  api.onChanged((v) => {
    connecting.clear(); // a Connect or Add has been checked (main sends this after its one check)
    set(v);
  });
  // Opening the window only lists what is connected: no agent is started or asked anything until a click.
  api.list().then(set, () => {});
  L.refresh = () => api.list().then(set);
})();
