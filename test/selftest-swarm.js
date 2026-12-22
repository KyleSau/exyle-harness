// Runs inside the exyle window (EXYLE_SELFTEST) for run-swarm-selftest.js: Swarm from the composer to the summary, on
// the real engine and a scripted stand-in model. Turns the composer's Swarm chip on (and checks the free-plan lock),
// starts a swarm of three agents, watches its card in the conversation and its title bar button, opens the viewer,
// starts the plan, allows one agent's command in the viewer's drawer, stops another agent (two presses), and waits for
// the summary in the conversation. The card must be the same element from start to end (the conversation is patched
// around it). A second swarm: refused while a file from outside the folder is attached, then stopped from the message
// box (two presses, each press for its own swarm only). Pictures at the end: Matrix and Daylight, 1280x800 and
// 960x640: the chip, the card, the viewer with its drawer, and the terminal drawer. Nothing here copies to the clipboard.
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms, what) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = await fn();
      if (v) return v;
      await sleep(150);
    }
    throw new Error(`timed out waiting for ${typeof what === 'function' ? what() : what}`);
  };
  const $ = (id) => document.getElementById(id);
  const x = window.__exyle;
  const api = window.exyle;
  const view = window.exyleSwarmView;
  const steps = [];
  const violations = [];
  document.addEventListener('securitypolicyviolation', (e) => violations.push(`${e.violatedDirective} ${e.blockedURI || ''} ${e.sample || ''}`.trim()));
  const shot = async (name) => {
    for (let i = 0; i < 4; i++) {
      await sleep(400);
      try {
        return await api.testShot(name);
      } catch {}
    }
    steps.push(`no picture: ${name}`);
    return false;
  };
  const thread = $('thread');
  const snapOf = (id) => x.state.swarms.get(id);
  const agentOf = (id, a) => ((snapOf(id) || {}).agents || []).find((g) => g.id === a) || {};
  const viewer = () => document.querySelector('.sw-viewer');
  const node = (a) => document.querySelector(`.sw-viewer .sw-node[data-id="${a}"]`);
  const drawer = () => document.querySelector('.sw-viewer .sw-drawer');

  try {
    if (!view) throw new Error('swarm-view.js did not load (no window.exyleSwarmView)');
    await until(() => !$('trust').hidden || x.state.engine.status === 'ready', 60000, 'the trust question or the agent');
    if (!$('trust').hidden) $('trust-yes').click();
    await until(() => x.state.engine.status === 'ready', 90000, 'the agent');
    await until(() => x.state.me && x.state.me.plan === 'pro', 20000, 'the account');
    x.newTask('project');
    await sleep(200);

    // The chip: off for a new task, next to the approval chip.
    const chip = $('swarm-chip');
    if (!chip || chip.hidden) throw new Error('no Swarm chip in the composer');
    if (chip.previousElementSibling !== $('control-quick').closest('label')) throw new Error('the Swarm chip is not next to the approval chip');
    if (chip.getAttribute('aria-pressed') !== 'false') throw new Error('Swarm is on for a new task');
    // A free plan: locked, and a click says why.
    const me = x.state.me;
    x.state.me = { ...me, plan: 'free', plan_name: 'Free', unlimited: false };
    x.renderThread();
    if (chip.getAttribute('aria-disabled') !== 'true' || chip.title !== 'Swarm needs a paid plan.') throw new Error(`free plan: ${chip.getAttribute('aria-disabled')} "${chip.title}"`);
    chip.click();
    if ($('composer-error').hidden || $('composer-error').textContent !== 'Swarm needs a paid plan.' || chip.getAttribute('aria-pressed') !== 'false') throw new Error(`free plan click: "${$('composer-error').textContent}"`);
    // ...unless the account is unlimited.
    x.state.me = { ...me, plan: 'free', unlimited: true };
    x.renderThread();
    if (chip.getAttribute('aria-disabled') !== 'false') throw new Error('an unlimited account is locked out of Swarm');
    x.state.me = me;
    x.renderThread();
    steps.push('chip: off for a new task; locked with "Swarm needs a paid plan." on a free plan, open when unlimited or paid');
    chip.click();
    if (chip.getAttribute('aria-pressed') !== 'true' || !$('composer-error').hidden) throw new Error('the chip did not turn on');
    if ($('input').placeholder !== 'Say what you want done. Swarm splits it across agents') throw new Error(`placeholder: ${$('input').placeholder}`);
    steps.push(`chip on: "${$('input').placeholder}"`);
    await shot('1-chip-on');

    // Send: the task is made, the message starts a swarm; its card follows the message, its button is in the title bar.
    $('input').value = 'SWARM-UI-1: write the notes, run the check and read the pages';
    $('input').dispatchEvent(new Event('input'));
    $('composer').requestSubmit();
    const sid = await until(() => x.state.current, 20000, 'the task');
    const id = await until(() => [...x.state.swarms.values()].find((s) => s.sessionId === sid)?.id, 20000, 'the swarm to start');
    steps.push(`swarm ${id} in task ${sid}`);
    if (!x.swarmWanted(sid)) throw new Error('the chip was not kept for the new task');
    const card = await until(() => thread.querySelector('.msg.user + .swarm-slot .sw-card'), 20000, () => `the card after the message (${thread.innerHTML.slice(-300)})`);
    if (card.dataset.swarm !== id) throw new Error('the card is for another swarm');
    if (thread.querySelectorAll('.sw-card').length !== 1) throw new Error(`${thread.querySelectorAll('.sw-card').length} cards`);
    const tb = await until(() => document.querySelector('.titlebar .tb-actions .sw-tb'), 10000, 'the title bar button');
    if (!$('send').disabled || $('input').placeholder !== 'Swarm is working: wait or stop it') throw new Error(`the composer is not held: ${$('send').disabled} "${$('input').placeholder}"`);
    steps.push(`card after the message, title button "${tb.textContent.trim()}", composer held: "${$('input').placeholder}"`);
    // Enter while held does not send.
    $('input').value = 'this must not be sent';
    $('composer').requestSubmit();
    await sleep(300);
    if ($('composer-error').textContent !== 'Swarm is working: wait or stop it.') throw new Error(`a held send said "${$('composer-error').textContent}"`);
    $('input').value = '';
    $('input').dispatchEvent(new Event('input'));

    // "Ask first": the plan waits for a yes. The card opens the viewer; Start swarm starts the agents.
    await until(() => snapOf(id)?.phase === 'review', 60000, () => `the plan (phase ${snapOf(id)?.phase})`);
    await until(() => card.dataset.phase === 'review' && /Review plan/.test(card.querySelector('.sw-card-open').textContent), 5000, 'the card to offer the plan');
    if (tb.querySelector('.sw-tb-badge').hidden) throw new Error('the title button does not flag the plan');
    card.querySelector('.sw-card-open').click();
    await until(() => view.isOpen() && viewer() && !viewer().hidden, 5000, 'the viewer');
    // The board shows first, with the plan's briefs; then the graph (the choice is kept, so this is also set back below).
    const onBoard = (a) => document.querySelector(`.sw-viewer .sw-bc[data-id="${a}"]`);
    view.setView('board');
    await until(() => onBoard('a') && onBoard('b') && onBoard('c'), 5000, 'three agents on the board');
    if (!onBoard('a').textContent.includes(agentOf(id, 'a').title)) throw new Error(`the board's first card: ${onBoard('a').textContent}`);
    await shot('2-review-board');
    view.setView('graph');
    await until(() => node('a') && node('b') && node('c'), 5000, 'three agents in the graph');
    steps.push(`plan: ${snapOf(id).agents.filter((a) => a.role === 'worker').map((a) => a.title).join(' | ')}`);
    await shot('2-review');
    document.querySelector('.sw-viewer .sw-start').click();
    await until(() => ['running', 'checking', 'summarizing', 'done'].includes(snapOf(id)?.phase), 10000, 'the agents to start');

    // Part B asks to run a command: it waits for the person, in the card and the viewer, never as a loose card that
    // the conversation's own "Don't ask" would answer.
    await until(() => agentOf(id, 'b').status === 'waiting' && agentOf(id, 'b').permission, 60000, () => `Part B to ask (${agentOf(id, 'b').status})`);
    await until(() => tb.querySelector('.sw-tb-badge') && !tb.querySelector('.sw-tb-badge').hidden && tb.querySelector('.sw-tb-badge').textContent === '1', 5000, 'the title badge');
    if (thread.querySelector('.perm')) throw new Error('a swarm agent\'s request shows as a loose approval card');
    if ([...x.state.permissions.values()].some((p) => p.sessionID === agentOf(id, 'b').sessionId)) throw new Error('the window lists a swarm agent\'s request');
    await until(() => card.querySelector('.sw-card-perms [data-answer="once"]'), 5000, 'the request in the card');
    const sel = (a) => node(a).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    sel('b');
    await until(() => drawer() && !drawer().hidden && drawer().querySelector('.sw-dr-perms [data-answer="once"]'), 5000, 'Part B\'s request in the drawer');
    const ask = drawer().querySelector('.sw-dr-perms .sw-perm-title').textContent.trim();
    if ([...drawer().querySelectorAll('.sw-dr-perms button')].some((b) => /always/i.test(b.textContent))) throw new Error('the drawer offers "Always allow"');
    steps.push(`Part B waits: "${ask}" (title badge 1, in the card and the drawer, not in the window's own approvals)`);
    await shot('3-approval-drawer');
    drawer().querySelector('.sw-dr-perms [data-answer="once"]').click();
    await until(() => agentOf(id, 'b').status === 'done', 60000, () => `Part B to finish (${agentOf(id, 'b').status})`);
    steps.push(`allowed once in the drawer; Part B: ${agentOf(id, 'b').report}`);

    // Part C works on: Stop agent asks for a second press, then stops only that agent.
    await until(() => agentOf(id, 'c').status === 'running', 30000, 'Part C at work');
    sel('c');
    await until(() => drawer() && !drawer().hidden && document.querySelector('.sw-dr-title')?.textContent === agentOf(id, 'c').title, 5000, 'Part C in the drawer');
    // A message to the working agent, through the real bridge and engine; and the board and timeline at work.
    const box = drawer().querySelector('.sw-tell-one');
    box.querySelector('input').value = 'Skip the last page';
    box.requestSubmit();
    await until(() => (agentOf(id, 'c').told || []).some((t) => t.text === 'Skip the last page'), 10000, () => `the message to reach Part C ("${document.querySelector('.sw-notice').textContent}")`);
    await until(() => !box.querySelector('input').value && /Skip the last page/.test(drawer().querySelector('.sw-dr-told').textContent), 5000, 'the message in the drawer');
    view.setView('board');
    await until(() => onBoard('c').dataset.status === 'running' && onBoard('c').querySelector('.sw-bc-now').textContent, 5000, 'Part C at work on the board');
    const said = onBoard('c').innerText.replace(/\s*\n\s*/g, ' | ');
    await shot('4-board');
    view.setView('time');
    await until(() => document.querySelectorAll('.sw-viewer .sw-tl-bars i').length >= 4, 5000, 'bars on the timeline');
    await shot('4-timeline');
    view.setView('graph');
    steps.push(`told Part C "Skip the last page"; its card: ${said}`);
    const stopBtn = drawer().querySelector('.sw-stop-agent');
    stopBtn.click();
    if (!stopBtn.classList.contains('sw-armed') || !/Confirm stop/.test(stopBtn.textContent)) throw new Error('Stop agent did not ask to confirm');
    if (agentOf(id, 'c').status !== 'running') throw new Error('one press stopped the agent');
    await shot('4-stop-confirm');
    stopBtn.click();
    await until(() => agentOf(id, 'c').status === 'stopped', 30000, () => `Part C to stop (${agentOf(id, 'c').status})`);
    steps.push('Part C stopped after "Confirm stop"; the swarm goes on');

    // The end: check, then the summary as a normal answer in the task; the card shows the final state.
    await until(() => snapOf(id)?.phase === 'done', 120000, () => `the swarm to finish (phase ${snapOf(id)?.phase})`);
    await until(() => /SWARM-UI-SUMMARY-OK/.test(thread.textContent), 30000, 'the summary in the conversation');
    view.close();
    await sleep(300);
    if (!card.isConnected || thread.querySelector('.sw-card') !== card) throw new Error('the card was replaced while the conversation streamed');
    if (card.dataset.phase !== 'done') throw new Error(`the card says ${card.dataset.phase}`);
    const order = [...thread.children].map((n) => (n.classList.contains('swarm-slot') ? 'card' : n.classList.contains('msg') ? n.classList[1] : n.className.split(' ')[0]));
    if (order.indexOf('card') !== order.indexOf('user') + 1 || order.lastIndexOf('agent') < order.indexOf('card')) throw new Error(`order: ${order}`);
    if (document.querySelector('.titlebar .sw-tb')) throw new Error('the title button stayed after the swarm ended');
    if ($('send').disabled || $('input').placeholder === 'Swarm is working: wait or stop it') throw new Error('the composer is still held');
    const s = snapOf(id);
    steps.push(`done: ${s.counts.done} done, ${s.counts.stopped} stopped; ${card.querySelector('.sw-card-sub').textContent}; thread: ${order.join(' > ')}`);
    await shot('5-done');

    // Remembered per task: a new task starts with Swarm off, the swarm's task has it on. The viewer shows the open
    // task's swarm: another task closes it.
    view.open(id);
    await until(() => view.isOpen(), 3000, 'the viewer again');
    x.newTask('project');
    await sleep(100);
    if (view.isOpen()) throw new Error('the viewer of the last task\'s swarm stayed over the new task');
    if (chip.getAttribute('aria-pressed') !== 'false') throw new Error('Swarm is on for the next new task');
    await x.openSession(sid);
    await sleep(100);
    if (chip.getAttribute('aria-pressed') !== 'true') throw new Error('Swarm was not remembered for its task');
    if (thread.querySelector('.sw-card')?.dataset.phase !== 'done') throw new Error('no card after coming back to the task');
    // The computer list refreshes on its own: it must leave the message box's hint as the task set it.
    await x.refreshComputers();
    if ($('input').placeholder !== 'Say what you want done. Swarm splits it across agents') throw new Error(`the hint after the computer list: ${$('input').placeholder}`);
    steps.push('chip remembered per task; the viewer closed when another task opened; the card is back with the task; the hint stays after the computer list');

    const words = [card, viewer(), chip].map((n) => n.textContent).join(' ') + [...document.querySelectorAll('.sw-viewer [title], .sw-viewer [aria-label], .sw-card [title]')].map((n) => `${n.title} ${n.getAttribute('aria-label') || ''}`).join(' ');
    if (/credit/i.test(words)) throw new Error('Swarm shows the word credit');
    if (violations.length) throw new Error(`CSP violations: ${violations.join('; ')}`);
    steps.push('no CSP violations, no "credit"');

    // The message box's Stop stops the task's swarm too: one press asks, the second stops it (here one still in review).
    x.newTask('project');
    await sleep(100);
    if (chip.getAttribute('aria-pressed') !== 'true') chip.click();
    const text2 = 'SWARM-UI-2: plan this one, then stop it from the message box';
    $('input').value = text2;
    $('input').dispatchEvent(new Event('input'));
    // A file attached from outside the project folder: no swarm agent could open it, so the message waits with its
    // files and no task is made. A file inside the folder goes, named in the task.
    const ws = x.state.settings.workspace;
    const sep = ws.includes('\\') ? '\\' : '/';
    x.state.attachments = [{ path: `${ws.replace(/[\\/][^\\/]+$/, '')}${sep}spec-outside.txt`, name: 'spec-outside.txt', size: 10 }];
    x.renderAttachments();
    const tasksBefore = x.state.sessions.length;
    $('composer').requestSubmit();
    await sleep(400);
    const outsideSaid = $('composer-error').hidden ? '' : $('composer-error').textContent;
    if (outsideSaid !== 'Swarm opens only files inside the project folder. Remove the files from elsewhere, or turn Swarm off.') throw new Error(`a file from outside the folder: "${outsideSaid}"`);
    if ($('input').value !== text2 || x.state.attachments.length !== 1 || x.state.current || x.state.sessions.length !== tasksBefore) throw new Error('the message, its file or the task list changed after a refused swarm');
    x.state.attachments = [{ path: `${ws}${sep}README.md`, name: 'README.md', size: 18 }];
    x.renderAttachments();
    $('composer').requestSubmit();
    const sid2 = await until(() => x.state.current !== sid && x.state.current, 20000, 'the second task');
    const id2 = await until(() => [...x.state.swarms.values()].find((s) => s.sessionId === sid2)?.id, 20000, 'the second swarm');
    if (!String(snapOf(id2).task || '').includes(`${sep}README.md`)) throw new Error(`the file inside the folder is not named in the task: ${snapOf(id2).task}`);
    steps.push(`attached from outside the folder: "${outsideSaid}" (message and file kept, no task made); a file inside the folder went with the swarm`);
    await until(() => snapOf(id2).phase === 'review', 60000, () => `the second swarm's plan (${snapOf(id2).phase})`);
    view.close();
    await sleep(150);
    if ($('stop').hidden || $('stop').title !== 'Stop the swarm') throw new Error(`no Stop for the swarm in the message box: hidden ${$('stop').hidden}, "${$('stop').title}"`);
    $('stop').click();
    await sleep(400);
    if (snapOf(id2).phase !== 'review') throw new Error(`one press stopped the swarm (${snapOf(id2).phase})`);
    if ($('composer-error').textContent !== 'Press Stop again to stop the swarm.' || $('stop').title !== 'Press again to stop the swarm' || !$('stop').classList.contains('armed')) throw new Error(`the first press: "${$('composer-error').textContent}" "${$('stop').title}"`);
    await shot('6-composer-stop');
    // That press was for this swarm only. Another task's working swarm (a stand-in snapshot here: main never heard of
    // it, so a call to stop it would come back "No such swarm."): its Stop asks again, and one press there stops nothing.
    const other = { id: 'swm_selftest_other', sessionId: sid, phase: 'running', startedAt: Date.now(), task: 'Another swarm', limits: {}, tokens: { total: 10 }, waiting: 0,
      agents: [{ id: 'lead', role: 'lead', title: 'Plan', status: 'done' }, { id: 'a', role: 'worker', title: 'Part A', status: 'running' }] };
    // The press must still be live (it lasts 3 seconds; the picture above takes some of them): if it ran out, one more
    // press asks again (it stops nothing while unarmed).
    if (!$('stop').classList.contains('armed')) $('stop').click();
    await sleep(50);
    if (!$('stop').classList.contains('armed') || snapOf(id2).phase !== 'review') throw new Error(`the second task's press before another task opened: "${$('stop').title}" (${snapOf(id2).phase})`);
    x.swarmUpdate(other);
    await x.openSession(sid);
    await sleep(200);
    if ($('stop').hidden || $('stop').title !== 'Stop the swarm' || $('stop').classList.contains('armed') || !$('composer-error').hidden) throw new Error(`another task's Stop came armed: "${$('stop').title}" "${$('composer-error').textContent}"`);
    $('stop').click();
    await sleep(400);
    if ($('composer-error').textContent !== 'Press Stop again to stop the swarm.' || $('stop').title !== 'Press again to stop the swarm') throw new Error(`one press in another task: "${$('composer-error').textContent}" "${$('stop').title}"`);
    x.swarmUpdate({ ...other, phase: 'stopped', reason: 'stopped', endedAt: Date.now() });
    await sleep(200);
    if (!$('stop').hidden || !$('composer-error').hidden) throw new Error('the ask stayed after its swarm ended');
    await x.openSession(sid2);
    await sleep(200);
    if ($('stop').title !== 'Stop the swarm' || $('stop').classList.contains('armed') || snapOf(id2).phase !== 'review') throw new Error(`back in the second task: "${$('stop').title}" (${snapOf(id2).phase})`);
    steps.push('a press is for its own swarm: another task\'s Stop asks again, and the ask goes when its swarm ends');
    $('stop').click();
    await sleep(400);
    if (snapOf(id2).phase !== 'review' || $('stop').title !== 'Press again to stop the swarm') throw new Error(`the first press again: ${snapOf(id2).phase} "${$('stop').title}"`);
    $('stop').click();
    await until(() => !['planning', 'review', 'running', 'checking', 'summarizing'].includes(snapOf(id2).phase), 20000, () => `the second swarm to stop (${snapOf(id2).phase})`);
    await sleep(200);
    if (!$('stop').hidden || $('send').disabled || $('stop').classList.contains('armed') || !$('composer-error').hidden) throw new Error('the message box did not let go after the stop');
    steps.push(`message box Stop: one press asks ("Press Stop again to stop the swarm."), the second stopped it (${snapOf(id2).phase})`);

    // The viewer keeps the last 24 swarms it was given (the one it shows last stays), and the window gives it up to 50
    // earlier ones at start. A card of one it has let go of still opens that swarm (25 stand-in snapshots of finished
    // swarms in tasks not shown here). It shows the second swarm first, so the first is the one let go.
    view.open(id2);
    await until(() => view.isOpen(), 3000, 'the viewer of the second swarm');
    view.close();
    await sleep(200);
    for (let i = 0; i < 25; i++) {
      const at = Date.now() - (i + 2) * 3600000;
      x.swarmUpdate({ id: `swm_selftest_old${String(i).padStart(2, '0')}`, sessionId: `ses_selftest_old${i}`, phase: 'done', startedAt: at, endedAt: at + 60000, task: `Older swarm ${i}`, limits: {}, tokens: { total: 10 }, waiting: 0, agents: [{ id: 'lead', role: 'lead', title: 'Plan', status: 'done' }] });
    }
    await x.openSession(sid);
    await sleep(200);
    thread.querySelector('.swarm-slot .sw-card .sw-card-open').click();
    await until(() => view.isOpen() && /SWARM-UI-1/.test(viewer().innerText), 5000, () => `the viewer to show the first swarm (${viewer() && viewer().innerText.slice(0, 80)})`);
    if (/Waiting for the swarm to start/.test(viewer().innerText)) throw new Error('the viewer opened without its swarm');
    view.close();
    steps.push('a card opens its own swarm in the viewer after 25 more swarms were shown');

    // Pictures: every state again, per theme and window size.
    const T = 'window.exyleTerminal';
    const prep = (theme, what) => `(async () => {
      const x = window.__exyle;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      document.querySelector('#theme-picker [data-choice="${theme}"]').click();
      window.exyleSwarmView.close();
      if (${T}.isOpen()) ${T}.hide();
      await sleep(250);
      ${what}
      return { ok: true, theme: document.documentElement.dataset.theme };
    })()`;
    const shots = [];
    for (const size of [[1280, 800], [960, 640]]) {
      for (const theme of ['matrix', 'light']) {
        const tag = `${theme}-${size[0]}x${size[1]}`;
        shots.push({ name: `chip-${tag}`, size, wait: 500, script: prep(theme, `x.newTask('project'); await sleep(100); if (document.getElementById('swarm-chip').getAttribute('aria-pressed') !== 'true') document.getElementById('swarm-chip').click(); document.getElementById('input').value = 'Split the docs into chapters and check every link'; document.getElementById('input').dispatchEvent(new Event('input'));`) });
        shots.push({ name: `card-${tag}`, size, wait: 500, script: prep(theme, `await x.openSession('${sid}'); await sleep(200); const c = document.querySelector('#thread .sw-card'); if (c) c.scrollIntoView({ block: 'center' });`) });
        shots.push({ name: `viewer-${tag}`, size, wait: 900, script: prep(theme, `await x.openSession('${sid}'); window.exyleSwarmView.open('${id}', 'b');`) });
        shots.push({ name: `terminal-${tag}`, size, wait: 1800, script: prep(theme, `await x.openSession('${sid}'); await ${T}.open();`) });
      }
    }
    return { ok: true, steps, shots };
  } catch (e) {
    await shot('fail');
    return { ok: false, error: String((e && e.message) || e), steps, violations, swarms: [...x.state.swarms.values()].map((s) => ({ id: s.id, phase: s.phase, reason: s.reason, error: s.error, agents: (s.agents || []).map((a) => `${a.id}:${a.status}${a.error ? ` (${a.error})` : ''}`) })) };
  }
})();
