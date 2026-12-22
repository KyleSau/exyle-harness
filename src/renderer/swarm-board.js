'use strict';
/*
 * The Swarm viewer's board and timeline (the graph, the header and the details panel are swarm-view.js, which makes
 * these two and hands them its helpers).
 *
 *   board     one card per agent, in the order the plan runs them: what it is doing this second and for how long, the
 *             last words it wrote, its to-do list, the files it changed with their line counts, steps and tokens; an
 *             approval or a failure is dealt with on the card.
 *   timeline  one row per agent over the swarm's time: when it worked, what kind of steps it took and when, and what
 *             ran side by side.
 *
 * window.exyleSwarmBoard(kit) -> { board, timeline }, each { el, render(n), tick(n), select(id), focus(id) }.
 * wavesOf, gistOf and axisOf are pure; the file loads in node for them. As in swarm-view.js: no style attributes, no
 * inline markup, and every word a model wrote goes in as text.
 */
(function () {
  // ================================================================== pure parts

  /**
   * The parts in the order they run: the plan's own by how deep they wait, then each round of parts the lead added.
   * [{ key, round, depth, agents }]
   */
  function wavesOf(n) {
    const by = new Map(n.workers.map((a) => [a.id, a]));
    const depth = new Map();
    const deep = (a, seen) => {
      if (depth.has(a.id)) return depth.get(a.id);
      if (seen.has(a.id)) return 0;
      seen.add(a.id);
      let d = 0;
      for (const id of a.deps) {
        const b = by.get(id);
        if (b && b.round === a.round) d = Math.max(d, 1 + deep(b, seen));
      }
      depth.set(a.id, d);
      return d;
    };
    const waves = new Map();
    for (const a of n.workers) {
      const d = deep(a, new Set());
      const key = `${a.round}:${d}`;
      if (!waves.has(key)) waves.set(key, { key, round: a.round, depth: d, agents: [] });
      waves.get(key).agents.push(a);
    }
    return [...waves.values()].sort((x, y) => x.round - y.round || x.depth - y.depth);
  }

  const plain = (t) => String(t || '').replace(/```[\s\S]*?(```|$)/g, ' ').replace(/^\s*[#>*-]+\s*/gm, '').replace(/[*_`]+/g, '').replace(/\s+/g, ' ').trim().replace(/;$/, '');
  const NOTHING = /^(none|nothing|n\/a|not applicable|no (open|further|remaining|known|other|outstanding|more|issues?|work|items?))\b|^(no|-+)\W*$/i;

  /** A report in two lines: what it did, and what it says is left ('' when nothing is). */
  function gistOf(report) {
    const text = String(report || '');
    const parts = {};
    const re = /(?:^|\n|(?<=[.;])\s+)[\s#*_>-]*(changed|checked|fixed|left)[\s*_]*(?::|\n)/gi;
    const at = [];
    for (let m = re.exec(text); m; m = re.exec(text)) at.push({ name: m[1].toLowerCase(), from: m.index, to: re.lastIndex });
    at.forEach((x, i) => { if (!(x.name in parts)) parts[x.name] = plain(text.slice(x.to, i + 1 < at.length ? at[i + 1].from : undefined)); });
    const left = parts.left && !NOTHING.test(parts.left) ? parts.left : '';
    const before = at.length ? plain(text.slice(0, at[0].from)) : '';
    const did = before.length > 12 ? before : parts.changed && !NOTHING.test(parts.changed) ? parts.changed : parts.checked || before || (at.length ? '' : plain(text));
    return { did: did.slice(0, 400), left: left.slice(0, 400) };
  }

  const NICE = [30, 60, 120, 180, 300, 600, 900, 1200, 1800, 2700, 3600, 5400, 7200, 10800, 14400, 21600, 43200, 86400];
  /** The line of time for `ms`: how long it is, and where its marks are (4 to 6 of them), all in ms. */
  function axisOf(ms) {
    const s = Math.max(1, ms / 1000);
    const span = NICE.find((x) => x >= s) || Math.ceil(s / 86400) * 86400;
    const step = [5, 10, 15, 30, 60, 120, 180, 300, 600, 900, 1800, 3600, 7200, 14400, 28800].find((x) => span / x <= 6) || span / 6;
    const ticks = [];
    for (let t = 0; t <= span; t += step) ticks.push(t * 1000);
    return { span: span * 1000, ticks };
  }

  if (typeof module === 'object' && module.exports) module.exports = { wavesOf, gistOf, axisOf };
  if (typeof window === 'undefined') return;

  // ================================================================== on the page

  window.exyleSwarmBoard = function make(k) {
    const { h, icon, setText, setAttr, setData, show, fmtTokens, fmtFull, fmtDur, fmtWhen, shortPath, baseName, firstLine } = k;

    /** Children of `el` made to match `items` by key, in order, keeping the elements (and the focus) that stay. */
    function sync(el, items, make, paint) {
      const old = new Map();
      for (const c of [...el.children]) old.set(c.dataset.key, c);
      let prev = null;
      for (const it of items) {
        let c = old.get(it.key);
        if (c) old.delete(it.key);
        else {
          c = make(it);
          c.dataset.key = it.key;
        }
        const next = prev ? prev.nextSibling : el.firstChild;
        if (next !== c) el.insertBefore(c, next);
        paint(c, it);
        prev = c;
      }
      for (const c of old.values()) c.remove();
    }

    const KINDS = [['read', 'file', 'read'], ['search', 'search', 'searched'], ['edit', 'edit', 'edited'], ['run', 'terminal', 'commands run'], ['web', 'globe', 'web pages'], ['act', 'pulse', 'actions on pages, in apps, or pictures made'], ['failed', 'close', 'steps that failed']];

    function timeOf(a, n) {
      if (!a.startedAt) return '';
      return fmtDur(Math.max(0, (a.endedAt || (k.ENDED.has(n.phase) ? n.endedAt : 0) || Date.now()) - a.startedAt));
    }
    const nameOf = (a) => (a.role === 'worker' ? `${a.index}` : a.role === 'check' ? 'Check' : a.role === 'summary' ? 'Summary' : 'Lead');

    // ---------------------------------------------------------------- board

    const board = (() => {
      const el = h('div', 'sw-board', { role: 'group', 'aria-label': 'Agents' });
      const lead = h('button', 'sw-bl', { type: 'button' }, [
        h('span', 'sw-bl-mark', { 'aria-hidden': 'true' }), h('span', 'sw-bl-word'), h('span', 'sw-bl-what'), h('span', 'sw-bl-say')]);
      const waves = h('div', 'sw-bw-list');
      el.append(lead, waves);
      let selected = '';
      const folds = new Map(); // `${swarm} ${step}` -> folded or not, once the person chose
      let shown = null;

      function makeCard(it) {
        const c = h('article', 'sw-bc');
        const p = {};
        p.ic = h('span', 'sw-bc-ic', { 'aria-hidden': 'true' });
        p.num = h('span', 'sw-bc-num');
        p.ic.append(p.num);
        p.title = h('button', 'sw-bc-title', { type: 'button' });
        p.time = h('span', 'sw-bc-time sw-num');
        p.nowIc = h('span', 'sw-bc-nowic', { 'aria-hidden': 'true' });
        p.verb = h('span');
        p.target = h('code');
        p.nowWhat = h('span', 'sw-bc-what', null, [p.verb, p.target]);
        p.nowTime = h('span', 'sw-bc-for sw-num');
        p.now = h('div', 'sw-bc-now', null, [p.nowIc, p.nowWhat, p.nowTime]);
        p.perm = h('div', 'sw-bc-perm');
        p.say = h('p', 'sw-bc-say');
        p.left = h('p', 'sw-bc-left');
        p.bar = h('span', 'sw-bc-bar', { 'aria-hidden': 'true' });
        p.todoN = h('span', 'sw-num');
        p.todoNow = h('span', 'sw-bc-item');
        p.todo = h('div', 'sw-bc-todo', null, [p.bar, h('div', 'sw-bc-todot', null, [p.todoN, p.todoNow])]);
        p.files = h('ul', 'sw-bc-files');
        p.kinds = h('span', 'sw-bc-kinds');
        p.tok = h('span', 'sw-num');
        p.again = h('button', 'btn sw-bc-again', { type: 'button', 'data-sw': 'retry' }, 'Try again');
        p.foot = h('div', 'sw-bc-foot', null, [p.kinds, p.again, p.tok]);
        c.append(h('header', 'sw-bc-top', null, [p.ic, p.title, p.time]), p.now, p.perm, p.say, p.left, p.todo, p.files, p.foot);
        c.p = p;
        c.dataset.id = it.a.id;
        return c;
      }

      /** What the card's main line says, and the icon before it. */
      function nowOf(n, a, planned, now) {
        if (planned) return { ic: '', what: a.deps.length ? `After ${a.deps.map((d) => (n.byId.get(d) || {}).title || d).join(', ')}` : a.kind === 'research' ? 'Reads only' : 'Starts right away', tone: 'plain' };
        const L = k.liveOf(n, a, now);
        if (L) {
          const short = L.tool && L.tool !== 'bash' ? shortPath(L.what) || L.what : '';
          const what = L.tool === 'bash' ? firstLine(L.what, 120) : short.length > 27 ? baseName(L.what) || short : short;
          const say = L.state === 'model' && !L.tries && a.say && now - a.sayAt < 6000;
          return {
            ic: L.tone === 'wait' ? 'shield' : '@spin', tone: L.tone, title: L.what, since: L.since,
            what: say ? (a.sayKind === 'reasoning' ? 'Thinking' : 'Writing') : what || L.state === 'model' || !L.what ? L.label : `${L.label}: ${L.what}`,
            target: say ? '' : what,
          };
        }
        if (a.status === 'queued') {
          const on = a.deps.map((d) => n.byId.get(d)).filter((d) => d && d.status !== 'done');
          if (a.role === 'check') return { what: 'Runs when the agents are done', tone: 'plain' };
          if (a.role === 'summary') return { what: 'Writes the answer in the task', tone: 'plain' };
          if (a.waitsOn) return { what: { browser: 'Waits for the browser: one agent uses it at a time', apps: 'Waits for the mouse and keyboard: one agent uses them at a time' }[a.waitsOn], tone: 'plain' };
          return { what: on.length ? `Waits for ${on.map((d) => d.title).join(', ')}` : 'Next in line', tone: 'plain' };
        }
        if (a.replaced) return { ic: '', what: 'A later part took this over', tone: 'plain' };
        if (a.status === 'failed' || a.status === 'stopped' || a.status === 'skipped') return { ic: '', what: a.error || k.STATUS_WORD[a.status], tone: a.status === 'failed' ? 'bad' : 'plain' };
        return { ic: '', what: '', tone: 'plain' };
      }

      function paintCard(c, a, n) {
        const p = c.p;
        const now = Date.now();
        const planned = k.plannedOf(n, a);
        setData(c, 'status', planned ? 'queued' : a.status);
        c.classList.toggle('sel', selected === a.id);
        c.classList.toggle('gone', !!a.replaced);
        c.classList.toggle('planned', planned);
        const glyph = a.status === 'done' ? 'check' : a.status === 'failed' ? 'alert' : a.role === 'check' ? 'verify' : a.role === 'summary' ? 'doc' : '';
        if (c.glyph !== glyph) {
          c.glyph = glyph;
          for (const x of [...p.ic.querySelectorAll('svg')]) x.remove();
          if (glyph) p.ic.append(icon(glyph));
        }
        setText(p.num, glyph ? '' : a.index || '');
        setText(p.title, a.title);
        const who = a.role === 'worker' ? `Agent ${a.index}` : nameOf(a);
        setAttr(p.title, 'aria-label', `${who}, ${a.title}. ${planned ? 'Planned' : k.STATUS_WORD[a.status]}. Show its details`);
        p.title.title = a.title;
        setText(p.time, planned ? '' : timeOf(a, n));

        const w = nowOf(n, a, planned, now);
        // An approval is answered on the card.
        const ask = !k.ENDED.has(n.phase) ? a.perms[0] : null;
        const key = ask ? ask.id || ask.kind : '';
        if (p.perm.dataset.for !== key) {
          p.perm.dataset.for = key;
          p.perm.textContent = '';
          if (ask) p.perm.append(k.permCard(Object.assign({}, ask, { id: key }), a, who, true));
        }
        show(p.perm, !!ask);
        paintNow(p, ask ? { what: '' } : w, now); // the question says it all

        // Its last words while it works, its report once it is done, its brief in a plan.
        const g = a.status === 'done' ? gistOf(a.report) : null;
        const text = planned ? a.brief : g ? g.did : a.status === 'running' ? a.say || (a.role === 'worker' ? lastStep(a) : '') : a.status === 'queued' ? a.brief : '';
        setText(p.say, text);
        setData(p.say, 'kind', a.status === 'running' ? (a.say ? a.sayKind : 'step') : 'text');
        p.say.title = planned || g ? text : '';
        // Once it has said something, the place for its words stays while it works.
        c.spoke = a.status === 'running' && (c.spoke || !!text);
        show(p.say, !!text || c.spoke);
        setText(p.left, g && g.left ? `Left: ${g.left}` : '');
        show(p.left, !!(g && g.left));

        // The to-do list it keeps.
        const todo = planned ? [] : a.todo;
        const done = todo.filter((t) => t.status === 'completed' || t.status === 'cancelled').length;
        const at = todo.find((t) => t.status === 'in_progress') || todo.find((t) => t.status === 'pending');
        const sig = todo.map((t) => t.status[0]).join('');
        if (p.bar.dataset.sig !== sig) {
          p.bar.dataset.sig = sig;
          p.bar.textContent = '';
          for (const t of todo) p.bar.append(h('i', null, { 'data-is': t.status }));
        }
        setText(p.todoN, `${done}/${todo.length}`);
        setText(p.todoNow, at && a.status !== 'done' ? at.text : done === todo.length ? 'All done' : '');
        p.todo.title = todo.map((t) => `${t.status === 'completed' ? '\u2713' : t.status === 'in_progress' ? '\u2192' : t.status === 'cancelled' ? '\u2013' : '\u00b7'} ${t.text}`).join('\n');
        // Finished with all of it done: the report says what came of it.
        show(p.todo, todo.length > 0 && !(a.status === 'done' && done === todo.length));

        // The files it changed, with their lines; in a plan, the files it may change.
        const files = planned ? a.scope.map((f) => ({ file: f })) : filesOf(a);
        const most = 3;
        const rows = files.slice(0, files.length === most + 1 ? most + 1 : most).map((f) => ({ key: f.file, f }));
        if (files.length > rows.length) rows.push({ key: '@more', more: files.length - rows.length, all: files });
        sync(p.files, rows, () => h('li', null, null, [h('span', 'sw-bc-file'), h('b', 'add sw-num'), h('b', 'del sw-num')]), (li, r) => {
          setText(li.children[0], r.more ? `and ${r.more} more` : shortPath(r.f.file));
          li.title = r.more ? r.all.map((x) => x.file).join('\n') : r.f.file;
          setText(li.children[1], !r.more && r.f.add ? `+${r.f.add}` : '');
          setText(li.children[2], !r.more && r.f.del ? `\u2212${r.f.del}` : '');
          li.classList.toggle('more', !!r.more);
        });
        show(p.files, rows.length > 0);

        // What kinds of steps it took, and what it used.
        sync(p.kinds, planned ? [] : KINDS.filter(([id]) => a.calls[id]).map(([id, ic, word]) => ({ key: id, ic, word, v: a.calls[id] })),
          (it) => h('span', 'sw-bc-kind', { 'data-kind': it.key }, [icon(it.ic), h('b', 'sw-num')]),
          (s, it) => { setText(s.children[1], it.v); s.title = `${it.v} ${it.word}`; });
        setText(p.tok, a.tokens && !planned ? `${fmtTokens(a.tokens)} tokens` : '');
        p.tok.title = a.tokens ? `${fmtFull(a.tokens)} tokens used${a.context ? `; its last call read ${fmtFull(a.context)}` : ''}` : '';
        const again = k.canRetry(n, a);
        show(p.again, again);
        setData(p.again, 'agent', a.id);
        show(p.foot, !planned && (p.kinds.childElementCount > 0 || !!a.tokens || again));
      }

      function paintNow(p, w, now) {
        const ic = w.ic || '';
        if (p.nowIc.dataset.icon !== ic) {
          p.nowIc.dataset.icon = ic;
          p.nowIc.textContent = '';
          if (ic) p.nowIc.append(ic === '@spin' ? h('i', 'sw-spin') : icon(ic));
        }
        show(p.nowIc, !!ic);
        setText(p.verb, w.what);
        setText(p.target, w.target || '');
        p.nowWhat.title = w.title || w.what;
        setText(p.nowTime, w.since ? fmtDur(now - w.since) : '');
        setData(p.now, 'tone', w.tone);
        show(p.now, !!w.what);
      }

      function lastStep(a) {
        const last = a.activity && a.activity.length ? a.activity[a.activity.length - 1] : null;
        return last && typeof last.text === 'string' ? firstLine(last.text, 200) : '';
      }

      function wordOf(w, n, waves) {
        if (w.round > 0) return w.depth ? 'Then' : w.round === 1 ? 'Added by the lead after the reports' : 'Added by the lead after a second look';
        if (waves.filter((x) => !x.round).length === 1) return 'Agents';
        return w.depth ? 'Then' : 'First';
      }

      function render(n) {
        // The lead: one line, since it only plans and reads reports.
        const L = n.lead;
        setData(lead, 'status', L.visual);
        lead.classList.toggle('sel', selected === L.id);
        if (!lead.firstChild.firstChild) lead.firstChild.append(k.logoSvg());
        setText(lead.children[1], 'Lead');
        setText(lead.children[2], k.LEAD_WORD[n.phase]);
        const busy = L.status === 'running';
        const act = busy ? k.actionOf(L) : '';
        const more = busy ? L.say || (act === 'Thinking' ? '' : act) : n.goal && n.goal !== n.task ? n.goal : '';
        setText(lead.children[3], more);
        lead.children[3].title = more;
        setAttr(lead, 'aria-label', `Lead. ${k.LEAD_WORD[n.phase]}. Show its details`);

        const list = wavesOf(n);
        const ends = [n.check, n.summary].filter(Boolean);
        const secs = list.map((w) => ({ key: w.key, word: wordOf(w, n, list), agents: w.agents, round: w.round }));
        if (ends.length) secs.push({ key: 'end', word: 'At the end', agents: ends, end: true });
        shown = n;
        // While others work, a step that is all done takes one line per agent; its heading opens it.
        const over = (s) => s.agents.every((a) => a.status === 'done' || a.replaced);
        const busyNow = !k.ENDED.has(n.phase) && n.phase !== 'planning';
        sync(waves, secs, () => {
          const word = h('button', 'sw-bw-fold', { type: 'button' }, [icon('chevron'), h('span')]);
          const sec = h('section', 'sw-bw', null, [h('h3', null, null, [word, h('small')]), h('div', 'sw-bw-grid')]);
          sec.word = word;
          return sec;
        }, (sec, s) => {
          setText(sec.word.lastChild, s.word);
          const done = s.agents.filter((a) => a.status === 'done').length;
          const parts = s.agents.filter((a) => !a.replaced).length;
          setText(sec.firstChild.lastChild, s.end || n.phase === 'planning' || (n.phase === 'review' && s.round === n.round) ? '' : !parts ? 'taken over' : done === parts ? (parts > 1 ? 'all done' : 'done') : parts > 1 ? `${done} of ${parts} done` : '');
          setData(sec, 'round', s.round || 0);
          const can = busyNow && !s.end && over(s);
          const key = `${n.id} ${s.key}`;
          const folded = can && (folds.has(key) ? folds.get(key) : true);
          sec.dataset.fold = key;
          sec.classList.toggle('folded', folded);
          sec.word.disabled = !can;
          if (can) setAttr(sec.word, 'aria-expanded', !folded);
          else sec.word.removeAttribute('aria-expanded');
          sync(sec.lastChild, s.agents.map((a) => ({ key: a.id, a })), makeCard, (c, it) => paintCard(c, it.a, n));
        });
      }

      /** Once a second: the clocks, and what they change (a quiet agent turns amber). */
      function tick(n) {
        const now = Date.now();
        for (const c of waves.querySelectorAll('.sw-bc')) {
          const a = n.byId.get(c.dataset.id);
          if (!a || (a.status !== 'running' && a.status !== 'waiting')) continue;
          setText(c.p.time, timeOf(a, n));
          if (!a.perms.length) paintNow(c.p, nowOf(n, a, false, now), now);
        }
      }

      const cardOf = (id) => [...waves.querySelectorAll('.sw-bc')].find((c) => c.dataset.id === id) || null;
      function select(id) {
        selected = id;
        for (const c of waves.querySelectorAll('.sw-bc')) c.classList.toggle('sel', c.dataset.id === id);
        const c = id && cardOf(id);
        // The details panel narrows the board first: scroll once the cards have their new places.
        if (c) requestAnimationFrame(() => c.scrollIntoView({ block: 'nearest' }));
      }
      function focus(id) {
        const c = cardOf(id);
        (c ? c.p.title : lead).focus({ preventScroll: true });
      }

      // A click anywhere on a card opens it; its own buttons, and text being picked, do not.
      el.addEventListener('click', (e) => {
        if (e.target.closest('.sw-bl')) return k.select('@lead');
        const f = e.target.closest('.sw-bw-fold');
        if (f) {
          const sec = f.closest('.sw-bw');
          folds.set(sec.dataset.fold, !sec.classList.contains('folded'));
          return shown && render(shown);
        }
        const c = e.target.closest('.sw-bc');
        if (!c) return undefined;
        const b = e.target.closest('button');
        if (b && b !== c.p.title) return undefined;
        const sel = typeof getSelection === 'function' ? getSelection() : null;
        if (sel && !sel.isCollapsed && c.contains(sel.anchorNode)) return undefined;
        return k.select(c.dataset.id === selected ? '' : c.dataset.id);
      });

      return { el, render, tick, select, focus };
    })();

    /** Every file it changed: with its lines where the engine said how many. */
    function filesOf(a) {
      const seen = new Map(a.changes.map((c) => [c.file, c]));
      return [...a.changes, ...a.files.filter((f) => !seen.has(f)).map((file) => ({ file, add: 0, del: 0 }))];
    }

    // ---------------------------------------------------------------- timeline

    const timeline = (() => {
      const el = h('div', 'sw-time', { role: 'group', 'aria-label': 'Timeline' });
      const axis = h('div', 'sw-tl-axis', { 'aria-hidden': 'true' });
      const rows = h('div', 'sw-tl-rows');
      const key = (kind, word) => h('span', 'sw-tl-key', null, [h('i', 'sw-tl-m', { 'data-kind': kind }), word]);
      const legend = h('div', 'sw-tl-legend', null, [h('span', 'sw-tl-key', null, [h('i', 'sw-tl-kbar'), 'At work']), key('edit', 'File changed'), key('run', 'Command'), key('act', 'Action'), key('failed', 'Step failed'), key('other', 'Other step'),
        h('span', 'sw-tl-key', { hidden: '' }, [h('i', 'sw-tl-kbar wait'), 'Waiting for you'])]);
      const none = h('p', 'sw-tl-none', null, 'Nothing has started yet.');
      el.append(h('div', 'sw-tl-in', null, [axis, rows]), none, legend);
      let selected = '';
      const pct = (v, span) => `${Math.max(0, Math.min(100, (v / span) * 100)).toFixed(3)}%`;
      const KIND = { edit: 'edit', run: 'run', act: 'act', failed: 'failed' };

      function render(n) {
        const start = n.startedAt;
        const end = k.ENDED.has(n.phase) && n.endedAt ? n.endedAt : Date.now();
        const ax = axisOf(start ? end - start : 0);
        const base = `${start}|${ax.span}`;
        if (axis.dataset.sig !== base) {
          axis.dataset.sig = base;
          axis.textContent = '';
          for (const t of ax.ticks) {
            const m = h('span', null, null, fmtDur(t));
            m.style.left = pct(t, ax.span);
            axis.append(m);
          }
          rows.style.setProperty('--sw-ticks', String(ax.ticks.length - 1));
        }
        const list = n.all.filter((a) => a.startedAt || a.status === 'queued' || a.status === 'running');
        sync(rows, list.map((a) => ({ key: a.id, a })), () => {
          const b = h('button', 'sw-tl-row', { type: 'button' }, [h('span', 'sw-tl-n'), h('span', 'sw-tl-t'), h('span', 'sw-tl-track', null, [h('span', 'sw-tl-line'), h('span', 'sw-tl-bars'), h('span', 'sw-tl-marks')]), h('span', 'sw-tl-d sw-num')]);
          return b;
        }, (b, { a }) => {
          const status = a.role === 'lead' ? a.visual : a.status;
          setData(b, 'status', status);
          setData(b, 'open', a.startedAt && !a.endedAt && !k.ENDED.has(n.phase) ? '1' : '');
          setData(b, 'id', a.id);
          b.classList.toggle('sel', selected === a.id);
          setText(b.children[0], a.role === 'worker' ? a.index : '');
          setText(b.children[1], a.role === 'worker' ? a.title : nameOf(a));
          b.children[1].title = a.title;
          const last = a.endedAt || (k.ENDED.has(n.phase) ? n.endedAt : 0) || end;
          const spans = a.spans.length ? a.spans.map(([s, e]) => [s, e || last]) : a.startedAt ? [[a.startedAt, last]] : [];
          const [line, bars, marks] = b.children[2].children;
          show(line, spans.length > 0);
          if (spans.length) {
            line.style.left = pct(spans[0][0] - start, ax.span);
            line.style.width = pct(spans[spans.length - 1][1] - spans[0][0], ax.span);
          }
          sync(bars, spans.map((s, i) => ({ key: `s${i}`, s })), () => h('i'), (x, it) => {
            x.style.left = pct(it.s[0] - start, ax.span);
            x.style.width = pct(Math.max(0, it.s[1] - it.s[0]), ax.span);
          });
          const m = a.marks;
          const sig = `${base}|${m.length}|${m.length ? m[m.length - 1][0] : 0}`;
          if (marks.dataset.sig !== sig) {
            marks.dataset.sig = sig;
            marks.textContent = '';
            for (const [at, kind] of m) {
              const x = h('i', 'sw-tl-m', { 'data-kind': KIND[kind] || 'other' });
              x.style.left = pct(at - start, ax.span);
              marks.append(x);
            }
          }
          const worked = spans.reduce((t, s) => t + Math.max(0, s[1] - s[0]), 0);
          setText(b.children[3], spans.length ? fmtDur(worked) : k.STATUS_WORD[a.status]);
          const steps = Object.entries(a.calls).filter(([, v]) => v).map(([x, v]) => `${v} ${{ read: 'read', edit: 'edits', run: 'commands', search: 'searches', web: 'web', act: 'actions', other: 'other', failed: 'failed' }[x]}`).join(', ');
          b.children[2].title = spans.length ? `${fmtWhen(spans[0][0])}, at work for ${fmtDur(worked)}${spans.length > 1 ? ` in ${spans.length} stretches` : ''}${steps ? `\n${steps}` : ''}` : '';
          setAttr(b, 'aria-label', `${a.role === 'worker' ? `Agent ${a.index}, ${a.title}` : nameOf(a)}. ${k.STATUS_WORD[a.status]}. ${spans.length ? `Started ${fmtDur(spans[0][0] - start)} in, worked ${fmtDur(worked)}${steps ? `: ${steps}` : ''}.` : ''} Show its details`);
        });
        show(none, !list.some((a) => a.startedAt));
        show(legend.lastChild, list.some((a) => a.status === 'waiting'));
      }
      function select(id) {
        selected = id;
        for (const b of rows.children) b.classList.toggle('sel', b.dataset.id === id);
      }
      function focus(id) {
        const b = [...rows.children].find((x) => x.dataset.id === id) || rows.firstElementChild;
        if (b) b.focus({ preventScroll: true });
      }
      rows.addEventListener('click', (e) => {
        const b = e.target.closest('.sw-tl-row');
        if (b) k.select(b.dataset.id === selected ? '' : b.dataset.id);
      });
      return { el, render, tick: (n) => { if (!k.ENDED.has(n.phase)) render(n); }, select, focus };
    })();

    return { board, timeline, filesOf };
  };
})();
