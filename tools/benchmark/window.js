// Loaded by the installed app's offscreen self-test hook after did-finish-load.
(async () => {
  const marks = { loaded: Date.now() };
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const until = async (check, what, limit = 45000) => {
    const end = Date.now() + limit;
    while (!check()) {
      if (Date.now() >= end) throw new Error('Timed out waiting for ' + what);
      await sleep(50);
    }
  };
  const info = { userAgent: navigator.userAgent, viewport: [innerWidth, innerHeight] };
  try {
    const x = window.__exyle;
    const state = await window.exyle.state();
    const signedIn = state.settings.hasApiKey;
    await until(() => x.state.engine.status === (signedIn ? 'ready' : 'needs-key'), 'engine status', 75000);
    marks.ready = Date.now();
    // The engine accepts requests before its tool processes settle.
    await sleep(signedIn ? 6500 : 2500);
    info.panel = x.state.panelOpen;
    info.visibility = document.visibilityState;
    marks.idle = Date.now();
    await sleep(6000);
    marks.idleEnd = Date.now();
    if (state.test?.script === 'effects') {
      // Within the same chat, stop and restore animation while leaving the System panel open.
      info.canvases = [...document.querySelectorAll('canvas')].filter(c => c.clientWidth && c.clientHeight)
        .map(c => [c.id, c.clientWidth, c.clientHeight]);
      for (const phase of ['still', 'restored']) {
        document.documentElement.classList.toggle('still', phase === 'still');
        await sleep(1500);
        marks[phase] = Date.now();
        await sleep(8000);
        marks[phase + 'End'] = Date.now();
      }
    } else if (signedIn) {
      marks.send = Date.now();
      await x.send('Write the Exyle benchmark sample.');
      const text = () => [...document.querySelectorAll('.msg.agent')].at(-1)?.textContent || '';
      await until(() => text().includes('BenchStart'), 'first streamed text');
      marks.first = Date.now();
      await until(() => text().includes('BenchDone') && !['busy', 'retry'].includes(x.state.status.get(x.state.current)), 'reply');
      marks.done = Date.now();
      await sleep(3000);
      marks.after = Date.now();
      await sleep(6000);
      marks.afterEnd = Date.now();
      if (state.test?.script === 'soak') {
        // Keep one session alive so that the engine and tool processes are reused.
        for (let turn = 2; turn <= 3; turn++) {
          await x.send('Write Exyle benchmark sample ' + turn + '.');
          await until(() => document.querySelectorAll('.msg.agent').length >= turn &&
            text().includes('BenchDone') && x.state.status.get(x.state.current) === 'idle', 'reply ' + turn);
          marks['turn' + turn] = Date.now();
          await sleep(1000);
        }
        await sleep(59000);
        marks.settled = Date.now();
        await sleep(6000);
        marks.settledEnd = Date.now();
      }
    }
    return { ok: true, marks, info };
  } catch (e) {
    return { ok: false, error: String(e), marks, info };
  }
})();
