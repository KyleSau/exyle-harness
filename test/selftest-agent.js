// Runs inside the exyle window (EXYLE_SELFTEST). If the app starts signed out, it signs in through the browser-code
// flow (the runner approves the code on the server). Then it attaches a file, sends a task that needs an edit,
// approves every card, and waits for the task to finish. Resolves to a result object; screenshots go to the out folder.
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms, what) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await sleep(250);
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  const $ = (id) => document.getElementById(id);
  const x = window.__exyle;
  const api = window.exyle;
  const log = [];
  try {
    const st = await api.state();
    await sleep(500);
    if (x.state.engine.status === 'needs-key') {
      await until(() => !$('connect').hidden, 10000, 'sign-in screen');
      await api.testShot('0-signin');
      $('signin').click();
      await until(() => !$('connect-wait').hidden, 15000, 'the wait for the browser');
      log.push(`waiting for the browser at ${$('signin-host').textContent}`);
      await api.testShot('0b-waiting');
    }
    await until(() => x.state.engine.status === 'ready', 90000, 'engine ready');
    log.push('engine ready');
    await sleep(1200);
    const emptyCentered = $('main').classList.contains('is-empty');
    await api.testShot('1-empty');

    const attach = st.test && st.test.attach;
    if (attach) {
      x.state.attachments.push({ path: attach, name: attach.split(/[\\/]/).pop(), size: 64 });
      x.renderAttachments();
      $('input').value = 'Read the attached file and write the secret word into notes.md';
      await api.testShot('1b-attached');
      $('input').value = '';
    }
    const prompt = attach
      ? 'Read the attached file brief.txt. Then use your write tool to create notes.md in the current working folder (a relative path) containing exactly one line: the secret word from that file, in lowercase.'
      : 'Use your write tool to create notes.md in the current working folder (a relative path) containing exactly this line: exyle desktop works';
    await x.send(prompt);
    log.push('sent');

    const asked = [];
    let shotCard = false;
    const end = Date.now() + 240000;
    while (Date.now() < end) {
      const card = document.querySelector('.perm');
      if (card && !card.dataset.clicked) {
        card.dataset.clicked = '1';
        asked.push(card.querySelector('.perm-title').textContent.trim());
        if (!shotCard) {
          shotCard = true;
          await api.testShot('2-approval');
        }
        card.querySelector('button[data-reply="once"]').click();
      }
      const busy = x.state.status.get(x.state.current) === 'busy';
      const tools = [...document.querySelectorAll('.tool')];
      if (!document.querySelector('.perm') && tools.length && tools.every((t) => !/running|pending/.test(t.className)) && !busy && asked.length) break;
      await sleep(300);
    }
    await sleep(800);
    const tools = [...document.querySelectorAll('.tool')].map((t) => `${t.className} | ${t.querySelector('.tool-head').textContent.replace(/\s+/g, ' ').trim()}`);
    const errors = [...document.querySelectorAll('.error')].filter((e) => e.offsetParent !== null).map((e) => e.textContent);
    const allowance = $('tokens-chip').hidden ? null : $('tokens-chip').textContent;
    return {
      ok: tools.some((t) => t.includes('completed')) && !errors.length,
      log,
      emptyCentered,
      asked,
      tools,
      errors,
      allowance,
      tasksGrouped: [...document.querySelectorAll('.tasks .side-label')].map((e) => e.textContent),
      shots: [
        { name: '3-done', wait: 600 },
        {
          name: '4-panel',
          wait: 1500,
          script: `(async () => {
            if (!window.__exyle.state.panelOpen) document.getElementById('toggle-panel').click();
            await new Promise(r => setTimeout(r, 6000));
            const bars = [...document.querySelectorAll('#system .bar span')].map(b => b.style.width);
            const graphs = [...document.querySelectorAll('#system .sys-trace polyline')].map(p => p.getAttribute('points').split(' ').length);
            return { bars, graphs, account: document.getElementById('account').textContent.replace(/\\s+/g, ' ').trim().slice(0, 200), ok: graphs.length >= 2 && graphs.every(n => n >= 2) && bars.every(w => /^\\d+%$/.test(w) && w !== '100%') };
          })()`,
        },
        { name: '5-settings', script: `if (window.__exyle.state.panelOpen) document.getElementById('toggle-panel').click(); document.getElementById('open-settings').click(); undefined` },
        { name: '6-narrow', size: [1000, 720], script: `document.getElementById('settings').close(); undefined` },
      ],
    };
  } catch (e) {
    return { ok: false, log, error: String(e.message || e), engine: x && x.state.engine, connectError: $('connect-error') && $('connect-error').textContent };
  }
})();
