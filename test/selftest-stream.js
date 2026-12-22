// Runs inside the Electron window (run-stream-selftest.js). While an answer streams, the older messages are left
// alone: their nodes stay the same nodes, a selection in them survives (so it can be copied), steps the person
// opened stay open, and a drag to select holds the conversation still until the mouse is let go.
(async () => {
  const frames = (n = 3) => new Promise((resolve) => {
    const step = () => (n-- <= 0 ? resolve() : requestAnimationFrame(step));
    step();
  });
  try {
    const x = window.__exyle;
    const thread = document.getElementById('thread');
    document.getElementById('connect').hidden = true;
    document.getElementById('empty').hidden = true;
    document.getElementById('main').classList.remove('is-empty');
    const sid = 'ses_selftest_stream';
    const t0 = Date.now() - 60_000;
    const ev = (type, properties) => x.onEvent({ type, properties });
    ev('session.created', { info: { id: sid, title: 'Streaming test', time: { created: t0, updated: t0 } } });
    x.state.current = sid;
    const message = (id, role, at, more = {}) => ev('message.updated', { info: { id, sessionID: sid, role, time: { created: t0 + at, ...more } } });
    const part = (p) => ev('message.part.updated', { part: { sessionID: sid, ...p } });
    const delta = (messageID, partID, text) => ev('message.part.delta', { sessionID: sid, messageID, partID, field: 'text', delta: text });

    ev('session.status', { sessionID: sid, status: { type: 'busy' } }); // the second answer streams while its task runs
    message('msg_u1', 'user', 1000);
    part({ id: 'prt_u1', messageID: 'msg_u1', type: 'text', text: 'First question' });
    message('msg_a1', 'assistant', 2000, { completed: t0 + 2500 }); // the first answer is over: its steps are folded
    part({ id: 'prt_t1', messageID: 'msg_a1', type: 'tool', tool: 'bash', callID: 'c1', state: { status: 'completed', input: { command: 'ls' }, output: 'a.txt', time: { start: 1, end: 900 } } });
    part({ id: 'prt_a1', messageID: 'msg_a1', type: 'text', text: 'The first answer has a sentence worth copying while the next one streams.\n\nA second paragraph.' });
    message('msg_u2', 'user', 3000);
    part({ id: 'prt_u2', messageID: 'msg_u2', type: 'text', text: 'Second question' });
    message('msg_a2', 'assistant', 4000);
    part({ id: 'prt_a2', messageID: 'msg_a2', type: 'text', text: 'Streaming' });
    await frames();

    const firstAgent = thread.querySelector('.msg.agent');
    const firstP = firstAgent && firstAgent.querySelector('.md p');
    const activity = firstAgent && firstAgent.querySelector('details.activity');
    if (!firstP || !activity) return { ok: false, error: 'the conversation did not render', html: thread.innerHTML.slice(0, 400) };
    activity.open = true; // the person opened the first answer's folded steps
    const range = document.createRange();
    range.setStart(firstP.firstChild, 4);
    range.setEnd(firstP.firstChild, 32);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const selected = selection.toString();

    // The second answer streams: many words, a step in the middle (a full redraw), then more text.
    for (let i = 0; i < 40; i++) {
      delta('msg_a2', 'prt_a2', ` word${i}`);
      if (i % 4 === 0) await frames(1);
    }
    part({ id: 'prt_t2', messageID: 'msg_a2', type: 'tool', tool: 'bash', callID: 'c2', state: { status: 'running', input: { command: 'npm test' } } });
    await frames(2);
    part({ id: 'prt_t2', messageID: 'msg_a2', type: 'tool', tool: 'bash', callID: 'c2', state: { status: 'completed', input: { command: 'npm test' }, output: 'ok', time: { start: 1, end: 2000 } } });
    part({ id: 'prt_a3', messageID: 'msg_a2', type: 'text', text: 'After the step' });
    for (let i = 0; i < 20; i++) {
      delta('msg_a2', 'prt_a3', ` more${i}`);
      if (i % 4 === 0) await frames(1);
    }
    await frames();

    const streamed = thread.querySelector('[data-stream="text-prt_a2"]');
    const afterStep = thread.querySelector('[data-stream="text-prt_a3"]');
    const kept = {
      sameFirstMessage: thread.querySelector('.msg.agent') === firstAgent && firstAgent.isConnected,
      sameParagraph: firstP.isConnected,
      selectionKept: selection.rangeCount === 1 && selection.toString() === selected && selected.length > 20,
      stepsStayOpen: activity.isConnected && activity.open && activity.classList.contains('done'),
      streamedAll: !!streamed && streamed.textContent.includes('word39') && !!afterStep && afterStep.textContent.includes('more19'),
    };

    // A drag to select: nothing moves until the mouse is let go, then it catches up.
    const before = afterStep.textContent;
    thread.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
    for (let i = 0; i < 8; i++) {
      delta('msg_a2', 'prt_a3', ` held${i}`);
      await frames(1);
    }
    part({ id: 'prt_t3', messageID: 'msg_a2', type: 'tool', tool: 'bash', callID: 'c3', state: { status: 'running', input: { command: 'echo hi' } } });
    await frames(2);
    const heldStill = afterStep.isConnected && afterStep.textContent === before && !thread.querySelector('[data-key="tool-prt_t3"], .tool.running');
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'mouse' }));
    await frames(3);
    const caughtUp = thread.querySelector('[data-stream="text-prt_a3"]')?.textContent.includes('held7') && !!thread.querySelector('.tool.running');

    // A swarm's card sits in a slot that renderThread makes (data-own): the patch keeps the slot's attributes in step
    // with the HTML and leaves the card inside alone, through streaming and full redraws.
    const swarmId = 'swm_selftest01';
    const snap = (phase, status) => ({ id: swarmId, sessionId: sid, phase, startedAt: t0 + 5000, task: 'Swarm this', limits: {}, tokens: { total: 1200 }, waiting: 0,
      agents: [{ id: 'lead', role: 'lead', title: 'Plan', status: 'done' }, { id: 'a', role: 'worker', title: 'Part A', status }, { id: 'b', role: 'worker', title: 'Part B', status }] });
    message('msg_u3', 'user', 5000);
    part({ id: 'prt_u3', messageID: 'msg_u3', type: 'text', text: 'Swarm this', metadata: { swarm: swarmId } });
    x.swarmUpdate(snap('running', 'running'));
    await frames(2);
    const slot = thread.querySelector('.msg.user + .swarm-slot[data-own]');
    const card = slot && slot.querySelector('.sw-card');
    if (slot) slot.setAttribute('data-stale', '1'); // not in the HTML: the next patch takes it off, the card stays
    message('msg_a3', 'assistant', 6000);
    part({ id: 'prt_a4', messageID: 'msg_a3', type: 'text', text: 'Summary' });
    for (let i = 0; i < 30; i++) {
      delta('msg_a3', 'prt_a4', ` s${i}`);
      if (i % 5 === 0) await frames(1);
    }
    part({ id: 'prt_t4', messageID: 'msg_a3', type: 'tool', tool: 'bash', callID: 'c4', state: { status: 'completed', input: { command: 'ls' }, output: 'x', time: { start: 1, end: 2 } } });
    x.swarmUpdate(snap('done', 'done'));
    await frames(3);
    const swarmCard = {
      slotMade: Boolean(slot),
      cardPlaced: Boolean(card),
      cardKept: Boolean(card) && card.isConnected && thread.querySelector('.swarm-slot .sw-card') === card && thread.querySelectorAll('.sw-card').length === 1,
      slotAttributesSynced: Boolean(slot) && slot.isConnected && !slot.hasAttribute('data-stale'),
      cardUpdated: Boolean(card) && card.dataset.phase === 'done',
      summaryAfterCard: Boolean(slot) && Boolean(slot.nextElementSibling) && slot.nextElementSibling.classList.contains('agent'),
    };

    const result = {
      ok: Object.values(kept).every(Boolean) && heldStill && caughtUp && Object.values(swarmCard).every(Boolean),
      ...kept,
      heldStill,
      caughtUp,
      swarmCard,
      selected,
      shots: [{ name: 'stream-selection', wait: 200 }],
    };
    return result;
  } catch (error) {
    return { ok: false, error: String(error && error.stack ? error.stack : error) };
  }
})();
