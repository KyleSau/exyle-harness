'use strict';
/*
 * Interaction checks for the Swarm viewer demo, run inside the page by run-shots.js --checks (off-screen Electron).
 * Synthetic events only: no real mouse or keyboard, no clipboard (the report's Copy buttons are never pressed).
 * The result lands in window.__checks = { scene, pass: [...], fail: [...] }; run-shots prints it and fails on any fail.
 */
(async () => {
  const scene = new URLSearchParams(location.search).get('scene') || 'running';
  const out = { scene, pass: [], fail: [] };
  window.__checks = out;
  const ok = (name, cond, info) => (cond ? out.pass : out.fail).push(info === undefined || cond ? name : `${name} (${info})`);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const frames = (k = 2) => new Promise((r) => {
    const step = (i) => (i ? requestAnimationFrame(() => step(i - 1)) : r());
    step(k);
  });
  try {
    const view = window.exyleSwarmView;
    const demo = window.__demo;
    const id = demo.snap.id;
    const calls = [];
    for (const k of Object.keys(demo.handlers)) {
      const f = demo.handlers[k];
      demo.handlers[k] = (...a) => {
        calls.push([k, ...a]);
        return f(...a);
      };
    }
    const last = (name) => calls.filter((c) => c[0] === name).pop() || null;
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const root = document.querySelector('.sw-viewer');
    const $ = (sel) => root.querySelector(sel);
    const key = (target, k) => target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
    const click = (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    const node = (aid) => $(`.sw-node[data-id="${aid}"]`);
    const drawerTitle = () => ($('.sw-drawer').hidden ? '' : $('.sw-dr-title').textContent);

    // The API and odd input.
    for (const fn of ['mount', 'update', 'open', 'close', 'isOpen', 'card', 'updateCard', 'titleButton', 'updateTitleButton', 'layout', 'setView']) {
      ok(`api.${fn} is a function`, typeof view[fn] === 'function');
    }
    let threw = '';
    for (const bad of [null, undefined, 0, 'x', [], {}, { id: 'odd', agents: 'nope' },
      { id: 'odd2', phase: 'huh', tokens: 'lots', agents: [null, 1, { id: 5, status: 'weird', deps: 'x' }] }]) {
      try {
        view.update(bad);
      } catch (e) {
        threw += `${e.message}; `;
      }
    }
    ok('update() takes odd input', !threw, threw);
    try {
      const c = view.card({});
      const b = view.titleButton(null);
      view.updateCard(c, { phase: 'nope' });
      view.updateTitleButton(b, 7);
      const L = view.layout(null, NaN, -1);
      ok('card/titleButton/layout take odd input', c instanceof HTMLElement && b instanceof HTMLElement && Array.isArray(L.nodes));
    } catch (e) {
      ok('card/titleButton/layout take odd input', false, e.message);
    }
    ok('the demo swarm is still the one shown', !view.isOpen() || $('.sw-task').textContent.startsWith('Rework the settings'));
    ok('the word credit never shows', !/credit/i.test(document.body.innerText));

    const card = (aid) => $(`.sw-bc[data-id="${aid}"]`);
    const send = (form, text) => {
      const input = form.querySelector('input');
      input.value = text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      form.requestSubmit();
    };

    if (scene === 'running') {
      ok('viewer is open', view.isOpen() && !root.hidden);

      // The board is what opens: a card per agent, with what it is doing.
      ok('the board shows first', root.dataset.view === 'board' && !$('.sw-board').hidden && $('.sw-time').hidden && getComputedStyle($('.sw-graph')).display === 'none');
      ok('every agent has a card', demo.snap.agents.filter((a) => a.role !== 'lead').every((a) => card(a.id)));
      const t1 = card('theme').innerText;
      ok('a card says what the agent does now, its words, its list and its lines', /Editing/.test(t1) && /previews read their colors/.test(t1) && /3\/5/.test(t1) && /\+64/.test(t1), t1.replace(/\n/g, ' | '));
      ok('a waiting card names what it waits for', /Waits for .*theme picker/.test(card('styles').innerText), card('styles').innerText);
      ok('cards follow the plan order: what runs first is on top', card('tabs').getBoundingClientRect().top < card('theme').getBoundingClientRect().top);
      const over = [...root.querySelectorAll('.sw-bc')].filter((c) => c.scrollWidth > c.clientWidth + 1).map((c) => c.dataset.id);
      ok('nothing sticks out of a card', !over.length, over.join());
      click(card('theme').querySelector('.sw-bc-title'));
      await frames();
      ok('a card opens the details', drawerTitle() === 'Move the theme picker into the Appearance tab', drawerTitle());
      const box = $('.sw-board').getBoundingClientRect();
      const dr = $('.sw-drawer').getBoundingClientRect();
      ok('the details panel covers no card', innerWidth < 1000 || box.right <= dr.left + 1, `${box.right} ${dr.left}`);
      ok('the details have the whole to-do list', root.querySelectorAll('.sw-dr-todo li').length === 5);

      // Messages: to one agent, to all; a refusal keeps the text and says why.
      send($('.sw-tell-one'), 'Keep the old key as a fallback');
      await frames();
      ok('a message goes to the agent shown', same(last('onTell'), ['onTell', id, 'theme', 'Keep the old key as a fallback']), JSON.stringify(last('onTell')));
      ok('the sent message leaves the box and shows in the details', !$('.sw-tell-one input').value && /Keep the old key/.test($('.sw-dr-told').textContent));
      send($('.sw-tell-all'), 'Use British spelling');
      await frames();
      ok('the box below goes to everyone', same(last('onTell'), ['onTell', id, '', 'Use British spelling']), JSON.stringify(last('onTell')));
      send($('.sw-tell-all'), 'refuse this');
      await frames(4);
      ok('a refused message stays in the box, with the reason', $('.sw-tell-all input').value === 'refuse this' && $('.sw-notice').textContent === 'That agent is no longer running.', $('.sw-notice').textContent);
      $('.sw-tell-all input').focus();
      key($('.sw-tell-all input'), 'Escape');
      ok('Esc in the box clears it and leaves the panel open', !$('.sw-tell-all input').value && !!drawerTitle() && view.isOpen());
      const n0 = calls.length;
      $('.sw-tell-all').requestSubmit();
      ok('an empty message is not sent', calls.length === n0);
      key(document.body, 'Escape');
      await frames();
      ok('Esc gives the focus back to the card', document.activeElement === card('theme').querySelector('.sw-bc-title'));

      // The timeline: a row per agent, bars inside the track, a click opens the details.
      click($('.sw-tab[data-view="time"]'));
      await frames();
      const rows = [...root.querySelectorAll('.sw-tl-row')];
      ok('the timeline has a row per agent', rows.length === demo.snap.agents.length, rows.length);
      ok('its bars and marks stay inside the track', [...root.querySelectorAll('.sw-tl-track')].every((t) => {
        const r = t.getBoundingClientRect();
        return [...t.querySelectorAll('i')].every((x) => { const b = x.getBoundingClientRect(); return b.left >= r.left - 4 && b.right <= r.right + 4; });
      }));
      click(rows.find((r) => r.dataset.id === 'keys'));
      await frames();
      ok('a row opens the details', drawerTitle() === 'Add keyboard shortcuts for every tab', drawerTitle());
      ok('the choice of view is remembered', localStorage.getItem('exyle.swarm.view') === 'time');
      const tab = $('.sw-tab[data-view="time"]');
      tab.focus();
      key(tab, 'ArrowRight');
      await frames();
      ok('arrow keys move between the views', root.dataset.view === 'graph' && document.activeElement === $('.sw-tab[data-view="graph"]'), root.dataset.view);
      key(document.body, 'Escape');
      await frames();

      // From here on, the graph.
      view.setView('graph');
      await frames(3);
      // Keyboard: focus a node, Enter opens the drawer, Esc closes it, then the viewer.
      const theme = node('theme');
      theme.focus();
      key(theme, 'Enter');
      await frames();
      ok('Enter on a node opens its drawer', drawerTitle() === 'Move the theme picker into the Appearance tab', drawerTitle());
      key(document.body, 'Escape');
      await frames();
      ok('Esc closes the drawer first', !drawerTitle() && view.isOpen());
      ok('focus goes back to the node', document.activeElement === theme);

      // Approvals in the drawer: allow all commands, then allow once.
      click(node('tests'));
      await frames();
      ok('click on a node opens its drawer', drawerTitle() === 'Write tests for the settings tabs', drawerTitle());
      const allowAll = $('.sw-drawer button[data-sw="allow-commands"]');
      ok('Allow all commands shows for a command', !!allowAll && !allowAll.hidden);
      if (allowAll) click(allowAll);
      ok('Allow all commands calls onAllowCommands(swarmId)', same(last('onAllowCommands'), ['onAllowCommands', id]), JSON.stringify(last('onAllowCommands')));
      await frames();
      const once = $('.sw-drawer button[data-sw="answer"][data-answer="once"]');
      ok('Allow once shows', !!once);
      if (once) click(once);
      ok('Allow once calls onAnswer(swarmId, agentId, permissionId, once)', same(last('onAnswer'), ['onAnswer', id, 'tests', 'per_7Hq2', 'once']), JSON.stringify(last('onAnswer')));
      await wait(400);
      ok('the answered approval leaves the drawer', !$('.sw-drawer button[data-sw="answer"]'));

      // Stop agent asks once more.
      click(node('keys'));
      await frames();
      const stopAgent = $('.sw-stop-agent');
      ok('Stop agent shows for a running agent', !!stopAgent && !$('.sw-dr-foot').hidden);
      click(stopAgent);
      ok('Stop agent: the first press only arms it', !last('onStopAgent') && stopAgent.classList.contains('sw-armed') && stopAgent.textContent.includes('Confirm'));
      click(stopAgent);
      ok('Stop agent: the second press calls onStopAgent(swarmId, agentId)', same(last('onStopAgent'), ['onStopAgent', id, 'keys']), JSON.stringify(last('onStopAgent')));
      await frames();
      // A refused call gives its button back (the page logs the refusal on purpose here).
      const realStopAgent = demo.handlers.onStopAgent;
      demo.handlers.onStopAgent = () => Promise.reject(new Error('refused on purpose by checks.js'));
      click(node('models'));
      await frames();
      click(stopAgent);
      click(stopAgent);
      ok('a refused Stop agent is disabled while it waits', stopAgent.disabled);
      await wait(50);
      ok('a refused Stop agent works again', !stopAgent.disabled);
      // One Stop agent button serves every agent: a press armed for one never carries over to the next.
      click(node('theme'));
      await frames();
      click(stopAgent);
      click(node('models'));
      await frames();
      ok('an armed Stop agent is disarmed when another agent is shown', !stopAgent.classList.contains('sw-armed') && !stopAgent.textContent.includes('Confirm'), stopAgent.textContent);
      // A stop in flight keeps its button off through updates.
      let settle = null;
      demo.handlers.onStopAgent = () => new Promise((r) => { settle = r; });
      click(stopAgent);
      click(stopAgent);
      demo.push();
      await frames();
      ok('a Stop agent in flight stays off through an update', stopAgent.disabled);
      if (settle) settle();
      demo.handlers.onStopAgent = realStopAgent;
      click(node('lead'));
      await frames();
      ok('the lead has no Stop agent, and no message box while it only coordinates', $('.sw-dr-foot').hidden);

      // Esc leaves what sits above or beside the viewer alone: an open popover, a text field outside it.
      const pop = document.createElement('div');
      pop.setAttribute('popover', 'auto');
      pop.textContent = 'A popover';
      document.body.append(pop);
      pop.showPopover();
      key(document.body, 'Escape');
      await frames();
      ok('Esc with a popover open leaves the drawer and the viewer open', drawerTitle() === 'Lead' && view.isOpen(), drawerTitle());
      pop.hidePopover();
      pop.remove();
      const field = document.createElement('input');
      document.body.append(field);
      field.focus();
      key(field, 'Escape');
      await frames();
      ok('Esc in a text field outside the viewer leaves it open', drawerTitle() === 'Lead' && view.isOpen(), drawerTitle());
      field.remove();

      // The counts are buttons: each press shows the next agent in that state.
      const running = $('.sw-count[data-status="running"]');
      ok('the running count is a button with a spoken label', running instanceof HTMLButtonElement && /^\d+ running$/.test(running.getAttribute('aria-label') || ''), running && running.getAttribute('aria-label'));
      click(running);
      await frames();
      const first = drawerTitle();
      const firstOk = demo.snap.agents.some((a) => a.title === first && a.status === 'running');
      click(running);
      await frames();
      ok('pressing the running count shows running agents in turn', firstOk && drawerTitle() !== first && demo.snap.agents.some((a) => a.title === drawerTitle() && a.status === 'running'), `${first} / ${drawerTitle()}`);
      click(node('lead'));
      await frames();

      // Reduced motion follows html.still at once.
      document.documentElement.classList.add('still');
      await frames();
      const arc = $('.sw-node[data-status="running"] .sw-n-arc');
      ok('html.still turns the viewer still', root.classList.contains('sw-still'));
      ok('still: running arcs do not spin', !arc || getComputedStyle(arc).animationName === 'none', arc && getComputedStyle(arc).animationName);
      document.documentElement.classList.remove('still');
      await frames();
      ok('motion comes back without html.still', !root.classList.contains('sw-still') || matchMedia('(prefers-reduced-motion: reduce)').matches);

      // The card: Allow once and Open viewer.
      const chat = document.querySelector('.sw-card');
      ok('the card is in the thread', !!chat);
      ok('the card says who is at what', chat.querySelectorAll('.sw-card-now li').length > 0);

      // Stop all asks once more, then ends the swarm.
      const stopAll = $('.sw-stopall');
      click(stopAll);
      ok('Stop all: the first press only arms it', !last('onStop') && stopAll.classList.contains('sw-armed'));
      click(stopAll);
      ok('Stop all: the second press calls onStop(swarmId)', same(last('onStop'), ['onStop', id]), JSON.stringify(last('onStop')));
      await frames(3);
      ok('Stop all hides once stopped', stopAll.hidden);
      ok('the header says it stopped', /^Stopped: \d+ of 8 agents finished$/.test($('.sw-phase').textContent), $('.sw-phase').textContent);
      ok('Agents step shows stopped', $('.sw-step:nth-child(2)').dataset.state === 'stopped', $('.sw-step:nth-child(2)').dataset.state);

      // Esc twice: drawer, then the viewer; the title button opens it again.
      key(document.body, 'Escape');
      key(document.body, 'Escape');
      ok('Esc closes the viewer after the drawer', !view.isOpen());
      ok('closing calls onClose', !!last('onClose'));
      await wait(220);
      ok('the closed viewer is hidden', root.hidden);
      const tb = document.querySelector('.sw-tb');
      click(tb);
      await frames();
      ok('the title button opens the viewer', view.isOpen() && !root.hidden);
      ok('the title button says the viewer is open', tb.getAttribute('aria-expanded') === 'true', tb.getAttribute('aria-expanded'));
      view.close();
      ok('the title button says the viewer is closed', tb.getAttribute('aria-expanded') === 'false', tb.getAttribute('aria-expanded'));
      view.open(id);
      await wait(220);
      ok('opening again right after closing stays open', view.isOpen() && !root.hidden);
      const openBtn = chat && chat.querySelector('.sw-card-open');
      view.close();
      await wait(220);
      if (openBtn) click(openBtn);
      await frames();
      ok('the card opens the viewer', view.isOpen());
    }

    if (scene === 'review') {
      const start = $('.sw-start');
      ok('Start swarm shows in review', !!start && !start.hidden);
      ok('Stop all hides in review', $('.sw-stopall').hidden);
      ok('the lead says it needs an OK', $('.sw-bl').textContent.includes('Needs your OK'));
      ok('a planned card has its brief and its files', /five tabs/.test(card('tabs').innerText) && /tabs\.ts/.test(card('tabs').innerText));
      ok('the box asks for changes to the plan', $('.sw-tell-all input').placeholder === 'Ask for changes to the plan');
      send($('.sw-tell-all'), 'Do the tests first');
      await frames();
      ok('a change to the plan goes to the lead', same(last('onTell'), ['onTell', id, '', 'Do the tests first']));
      view.setView('graph');
      await frames(3);
      ok('in the graph the lead says it too', node('lead').textContent.includes('Needs your OK'));
      click(start);
      ok('Start swarm calls onApprove(swarmId)', same(last('onApprove'), ['onApprove', id]), JSON.stringify(last('onApprove')));
      await frames(3);
      ok('after the start, Stop all shows', !$('.sw-stopall').hidden && $('.sw-start').hidden);
      // Back to the plan (as if a new one came), then Cancel.
      demo.snap.phase = 'review';
      for (const a of demo.snap.agents) if (a.role === 'worker') Object.assign(a, { status: 'queued', tool: null, startedAt: null });
      demo.push();
      await frames(3);
      const cancel = $('.sw-cancel');
      ok('Cancel shows in review', !cancel.hidden);
      click(cancel);
      ok('Cancel calls onCancel(swarmId)', same(last('onCancel'), ['onCancel', id]), JSON.stringify(last('onCancel')));
      await frames(3);
      ok('the header says the plan was cancelled', $('.sw-phase').textContent === 'Plan cancelled', $('.sw-phase').textContent);
      ok('Plan step shows stopped', $('.sw-step:nth-child(1)').dataset.state === 'stopped', $('.sw-step:nth-child(1)').dataset.state);
    }

    if (scene === 'follow') {
      ok('parts the lead added have their own step', /Added by the lead/.test($('.sw-bw[data-round="1"]').innerText));
      ok('a part taken over is not counted', $('.sw-phase').textContent === '7 of 9 agents done', $('.sw-phase').textContent);
      ok('finished steps are folded', $('.sw-bw').classList.contains('folded') && card('tabs').offsetHeight < 90, card('tabs').offsetHeight);
      click($('.sw-bw-fold'));
      await frames();
      ok('a heading opens its step', !$('.sw-bw').classList.contains('folded') && $('.sw-bw-fold').getAttribute('aria-expanded') === 'true');
      demo.push();
      await frames();
      ok('and it stays open through an update', !$('.sw-bw').classList.contains('folded'));
      Object.assign(demo.snap.agents.find((a) => a.id === 'f1'), { status: 'failed', error: 'It stopped.', endedAt: Date.now(), tool: null, live: null });
      demo.push();
      await frames();
      const again = card('f1').querySelector('.sw-bc-again');
      ok('a failed part offers Try again, one taken over does not', !again.hidden && card('models').querySelector('.sw-bc-again').hidden);
      click(again);
      ok('Try again calls onRetry(swarmId, agentId)', same(last('onRetry'), ['onRetry', id, 'f1']), JSON.stringify(last('onRetry')));
      ok('and opens nothing', !drawerTitle());
      await frames();
      ok('the part works again', card('f1').dataset.status === 'running');
    }

    if (scene === 'running-approval') {
      const once = card('tests').querySelector('button[data-answer="once"]');
      ok('the card asks', !!once);
      click(once);
      ok('Allow once on the card calls onAnswer', same(last('onAnswer'), ['onAnswer', id, 'tests', 'per_7Hq2', 'once']) && calls.filter((c) => c[0] === 'onAnswer').length === 1, JSON.stringify(last('onAnswer')));
      await wait(400);
      ok('the answered question leaves the card', card('tests').querySelector('.sw-bc-perm').hidden);
    }

    if (scene === 'many') {
      view.setView('graph');
      await frames(3);
      // The peek: hover a node whose label is cut, see the whole label.
      const mode = root.dataset.mode;
      const g = node('p14');
      g.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      await wait(420);
      const peek = $('.sw-peek');
      const cut = mode !== 'full';
      ok(`peek shows on hover (${mode})`, cut ? !peek.hidden : true);
      if (cut) {
        ok('peek has the whole title', peek.querySelector('.sw-peek-t').textContent === 'Accessibility pass on the tabs', peek.querySelector('.sw-peek-t').textContent);
        const r = peek.getBoundingClientRect();
        const st = $('.sw-stage').getBoundingClientRect();
        ok('peek stays inside the stage', r.left >= st.left && r.right <= st.right && r.top >= st.top && r.bottom <= st.bottom);
      }
    }
  } catch (e) {
    out.fail.push(`threw: ${e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e}`);
  }
  return out.fail.length;
})();
