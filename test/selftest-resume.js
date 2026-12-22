// Runs inside the exyle window (EXYLE_SELFTEST) for run-resume-selftest.js, which starts the window three times on one
// temp data folder with one project folder (alpha) and writes resume-after-update.json between the starts.
// First start (EXYLE_TEST_SCRIPT=first): task A is left running (the stand-in gateway holds its answer), task B is
// answered, and there is unsent text in A, in B and in the new-task box. Returns the window's snapshot and the ids.
// Second start (=again): A is open again with its text back and goes on (one "go on" message, then its answer); B and
// the new-task box have their text back; B was told nothing.
// Third start (=stale): the file was 3 hours old, so nothing comes back.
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
  const GO_ON = 'Go on from where you stopped';
  const busy = (sid) => ['busy', 'retry'].includes(x.state.status.get(sid));
  const texts = (sid, role) => [...((x.state.messages.get(sid) || new Map()).values())]
    .filter((m) => m.info.role === role)
    .map((m) => [...m.parts.values()].filter((p) => p.type === 'text').map((p) => p.text || '').join(''));
  const setInput = (t) => {
    $('input').value = t;
    $('input').dispatchEvent(new Event('input'));
  };
  /** The project's tasks, oldest first: A was made first, B second. */
  const tasks = () => x.state.sessions.filter((s) => s._where === 'project').sort((a, b) => ((a.time && a.time.created) || 0) - ((b.time && b.time.created) || 0));

  const st = await api.state();
  const phase = (st.test && st.test.script) || 'first';
  const shared = { phase, visibility: document.visibilityState, failed };
  try {
    await until(() => x.state.engine.status === 'ready', 90000, 'the engine');

    if (phase === 'first') {
      await sleep(800);
      x.newTask('project');
      await x.send('Count the lines of every file slowly, one by one, and tell me each count.');
      const A = x.state.current;
      if (!A) throw new Error('no task was made for A');
      await until(() => busy(A), 30000, 'task A running');
      // Its answer is held by the gateway: it is still running when this start ends.

      x.newTask('project');
      await x.send('Say hello in one word.');
      const B = x.state.current;
      if (!B || B === A) throw new Error('no task was made for B');
      await until(() => texts(B, 'assistant').some((t) => t.includes('Hello')) && !busy(B), 60000, 'the answer to B');

      setInput('draft for B');
      x.newTask('project'); // B's text waits in its drafts
      setInput('draft for a new task');
      await x.openSession(A); // the new-task box's text waits too
      await until(() => x.state.current === A, 20000, 'task A open');
      setInput('draft for A');
      await sleep(300);

      const snapshot = x.updateSnapshot();
      check('A is still running when the app restarts', busy(A), { status: x.state.status.get(A) });
      check('the snapshot has the open task, the running one and the three unsent texts', snapshot.current === A && snapshot.busy.includes(A) && !snapshot.busy.includes(B) && snapshot.drafts.length === 3, { snapshot });
      return { ok: !failed.length, ...shared, steps, ids: { A, B }, snapshot };
    }

    await until(() => tasks().length >= 2, 30000, 'the two tasks listed');
    const [a, b] = tasks();
    const A = a.id;
    const B = b.id;

    if (phase === 'again') {
      await until(() => x.state.current === A, 30000, 'task A open again by itself');
      await until(() => texts(A, 'assistant').some((t) => t.includes('Picked up where I left off')) && !busy(A), 60000, 'A going on and answering');
      const goOnA = texts(A, 'user').filter((t) => t.includes(GO_ON));
      check('A is open again, told once to go on, and answered', x.state.current === A && goOnA.length === 1, { goOn: goOnA });
      check('A\'s unsent text is back in its box', $('input').value === 'draft for A', { input: $('input').value });
      check('the side note says the running task goes on', $('side-note-text').textContent === 'Exyle updated. The task that was running goes on.', { note: $('side-note-text').textContent });
      setInput('');

      await x.openSession(B);
      await until(() => x.state.current === B && x.state.messages.get(B), 20000, 'task B open');
      await sleep(400);
      check('B\'s unsent text is back', $('input').value === 'draft for B', { input: $('input').value });
      check('B, which was not running, is told nothing', !texts(B, 'user').some((t) => t.includes(GO_ON)) && !busy(B), { said: texts(B, 'user') });
      setInput('');

      x.newTask('project');
      await sleep(200);
      check('the new-task box has its text back', $('input').value === 'draft for a new task', { input: $('input').value });
      setInput('');
      return { ok: !failed.length, ...shared, steps, ids: { A, B } };
    }

    // phase === 'stale': the file was 3 hours old.
    await sleep(6000); // well past when a resume would have run (it runs as the tasks are first read)
    check('nothing is opened, sent or put back', !x.state.current && x.state.drafts.size === 0 && $('input').value === '' && !busy(A) && !busy(B), { current: x.state.current, drafts: x.state.drafts.size, input: $('input').value });
    check('no side note about an update', !$('side-note-text').textContent.includes('Exyle updated'), { note: $('side-note-text').textContent });
    await x.openSession(A);
    await until(() => x.state.current === A && x.state.messages.get(A), 20000, 'task A open');
    await sleep(400);
    check('A was not told to go on again', texts(A, 'user').filter((t) => t.includes(GO_ON)).length === 1, { said: texts(A, 'user') });
    return { ok: !failed.length, ...shared, steps, ids: { A, B } };
  } catch (e) {
    return { ok: false, ...shared, steps, error: String((e && e.message) || e), engine: x && x.state.engine };
  }
})();
