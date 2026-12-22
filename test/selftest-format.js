// Runs inside the Electron window (run-format-selftest.js). Formatted answers, driven through the same
// events the engine sends (window.__exyle.onEvent), with no model and no account:
//  - while an answer runs its Activity is open, and a weather card still being written shows "Getting the
//    forecast…", never raw JSON; then the card;
//  - when it is done the Activity folds into "Thought 8 s · Searched 2 sites · Read 3 pages", which opens to the
//    full list and stays open through later redraws; the bold answer leads and its source is a chip;
//  - a group the person closed and opened again by hand while it ran, or opened one step of, stays open when it
//    finishes; keyboard focus on the Activity line, or on one of its steps, moves to the folded line;
//  - a message sent while a step runs (steering) leaves that answer's Activity open until the answer is over; a
//    follow-up sent with send() leaves the last answer folded; an answer stopped half way through its card stays
//    as it was left while a later one runs;
//  - pictures in every theme at 1280x800, Matrix and Daylight at 960x640, and the narrowest thread (900 px, panel open).
// Nothing here clicks a link: a link opens the person's browser. The one send() fails inside the app (the engine is
// not running here), so nothing is sent anywhere.
(async () => {
  const frames = (n = 3) => new Promise((resolve) => {
    const step = () => (n-- <= 0 ? resolve() : requestAnimationFrame(step));
    step();
  });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const checks = {};
  const violations = [];
  document.addEventListener('securitypolicyviolation', (e) => violations.push(`${e.violatedDirective} ${e.blockedURI}`));
  try {
    const x = window.__exyle;
    const thread = document.getElementById('thread');
    // The app says "needs-key" once at start (there is no account here): let that pass, then draw the window as it
    // looks signed in. Nothing is sent anywhere: its server is a closed local port.
    for (let i = 0; i < 60 && x.state.engine.status !== 'needs-key'; i++) await sleep(50);
    await sleep(200);
    x.state.engine = { status: 'ready', error: '' };
    x.renderEngine();

    const t0 = Date.now() - 300_000;
    const ev = (type, properties) => x.onEvent({ type, properties, where: 'chat' });
    const session = (sid, title) => ev('session.created', { info: { id: sid, title, time: { created: t0, updated: t0 } } });
    const status = (sid, type) => ev('session.status', { sessionID: sid, status: { type } });
    const message = (sid, id, role, at, more = {}) => ev('message.updated', { info: { id, sessionID: sid, role, time: { created: t0 + at, ...more } } });
    const part = (sid, p) => ev('message.part.updated', { part: { sessionID: sid, ...p } });
    const delta = (sid, messageID, partID, text) => ev('message.part.delta', { sessionID: sid, messageID, partID, field: 'text', delta: text });
    const tool = (sid, messageID, id, name, input, output) => part(sid, {
      id, messageID, type: 'tool', tool: name, callID: `call_${id}`, state: { status: 'completed', input, output, title: '', time: { start: 1000, end: 1900 } },
    });
    const head = (details) => details.querySelector(':scope > summary');

    // ---- A group the person closes and opens again while it runs stays open when the answer is done.
    const B = 'ses_selftest_hand';
    x.state.current = B;
    session(B, 'Two look-ups');
    status(B, 'busy');
    message(B, 'msg_bu', 'user', 1000);
    part(B, { id: 'prt_bu', messageID: 'msg_bu', type: 'text', text: 'Look up two things for me.' });
    message(B, 'msg_ba', 'assistant', 2000);
    tool(B, 'msg_ba', 'prt_bs1', 'search_web', { query: 'first thing' }, 'Results for the first thing.');
    await frames();
    let group = thread.querySelector('details.activity[data-group="prt_bs1"]');
    checks.handRunningOpen = !!group && group.open && !group.classList.contains('done');
    head(group).click();
    await frames(1);
    const closedByHand = !group.open;
    head(group).click();
    await frames(1);
    checks.handToggled = closedByHand && group.open;
    tool(B, 'msg_ba', 'prt_bf1', 'webfetch', { url: 'https://example.com/a' }, 'The page.');
    message(B, 'msg_bb', 'assistant', 3000);
    part(B, { id: 'prt_bt', messageID: 'msg_bb', type: 'text', text: 'Found both.', time: { start: 1, end: 2 } });
    status(B, 'idle');
    await frames();
    group = thread.querySelector('details.activity[data-group="prt_bs1"]');
    checks.handStaysOpen = !!group && group.classList.contains('done') && group.dataset.key === 'group-prt_bs1-done' && group.open;

    // A second answer: the person opens one step to read its output while the answer runs. When it is done its
    // group stays open with that step open, and the first group is still open as they left it.
    status(B, 'busy');
    message(B, 'msg_bu2', 'user', 4000);
    part(B, { id: 'prt_bu2', messageID: 'msg_bu2', type: 'text', text: 'And one more.' });
    message(B, 'msg_bc', 'assistant', 5000);
    tool(B, 'msg_bc', 'prt_bs3', 'search_web', { query: 'one more' }, 'Results for one more.');
    await frames();
    const step = thread.querySelector('details.tool[data-key="tool-prt_bs3"]');
    head(step).click();
    await frames(1);
    checks.stepOpenedWhileRunning = step.open && thread.querySelector('details.activity[data-group="prt_bs3"]').open;
    message(B, 'msg_bd', 'assistant', 6000);
    part(B, { id: 'prt_bt2', messageID: 'msg_bd', type: 'text', text: 'Found it too.', time: { start: 1, end: 2 } });
    status(B, 'idle');
    await frames();
    const reading = thread.querySelector('details.activity[data-group="prt_bs3"]');
    checks.readingStaysOpen = !!reading && reading.classList.contains('done') && reading.open && thread.querySelector('details.tool[data-key="tool-prt_bs3"]').open;
    checks.firstStillOpen = thread.querySelector('details.activity[data-group="prt_bs1"]').open;

    // ---- Steering: a message sent while a step still runs comes before the rest of that answer. Its Activity stays
    // open, and never says "stopped" for a step that is still running, until that answer is over.
    const S = 'ses_selftest_steer';
    x.state.current = S;
    session(S, 'Steered');
    // An earlier answer that never ended (the app closed while it ran) stays folded while this task runs again.
    message(S, 'msg_su0', 'user', 500);
    part(S, { id: 'prt_su0', messageID: 'msg_su0', type: 'text', text: 'Install it.' });
    message(S, 'msg_sa0', 'assistant', 600);
    tool(S, 'msg_sa0', 'prt_si0', 'bash', { command: 'npm install' }, 'added 12 packages');
    status(S, 'busy');
    message(S, 'msg_su1', 'user', 1000);
    part(S, { id: 'prt_su1', messageID: 'msg_su1', type: 'text', text: 'Run the tests.' });
    message(S, 'msg_sa1', 'assistant', 2000);
    tool(S, 'msg_sa1', 'prt_ss1', 'search_web', { query: 'how to run the tests' }, 'Use npm test.');
    const running2 = { status: 'running', input: { command: 'npm test' }, time: { start: 1000 } };
    part(S, { id: 'prt_sb1', messageID: 'msg_sa1', type: 'tool', tool: 'bash', callID: 'call_prt_sb1', state: running2 });
    message(S, 'msg_su2', 'user', 3000);
    part(S, { id: 'prt_su2', messageID: 'msg_su2', type: 'text', text: 'Also run the lint.' });
    await frames();
    let steered = thread.querySelector('details.activity[data-group="prt_ss1"]');
    checks.steerStaysOpen = !!steered && steered.open && !steered.classList.contains('done') && !/stopped/.test(head(steered).textContent);
    const neverEnded = thread.querySelector('details.activity[data-group="prt_si0"]');
    checks.neverEndedFolded = !!neverEnded && neverEnded.classList.contains('done') && !neverEnded.open;
    // The step ends and that answer is over; the reply to the second message runs: the first folds, the second is open.
    tool(S, 'msg_sa1', 'prt_sb1', 'bash', { command: 'npm test' }, '12 passing');
    message(S, 'msg_sa1', 'assistant', 2000, { completed: t0 + 3500 });
    message(S, 'msg_sa2', 'assistant', 4000);
    tool(S, 'msg_sa2', 'prt_sl1', 'bash', { command: 'npm run lint' }, 'No problems.');
    message(S, 'msg_sa2', 'assistant', 4000, { completed: t0 + 4500 });
    await frames();
    steered = thread.querySelector('details.activity[data-group="prt_ss1"]');
    const between = thread.querySelector('details.activity[data-group="prt_sl1"]');
    checks.steerFoldsWhenOver = !!steered && steered.classList.contains('done') && !steered.open && head(steered).textContent.trim() === 'Searched 1 site · Ran 1 command';
    // Between two steps of a run (one answer over, the next not made yet) the running Activity stays open.
    checks.betweenStepsOpen = !!between && between.open && !between.classList.contains('done');
    status(S, 'idle');
    await frames();

    // ---- A follow-up is sent: send() marks the task busy and draws the thread before the engine has the message.
    // The last answer's folded Activity stays folded. (The engine is not running in this test, so the call fails inside
    // the app at once, and nothing is sent anywhere.)
    const lastFold = thread.querySelector('details.activity[data-group="prt_sl1"]');
    const sending = x.send('And the coverage?');
    const afterSend = thread.querySelector('details.activity[data-group="prt_sl1"]');
    checks.followUpStaysFolded = !!afterSend && afterSend === lastFold && !afterSend.open && !thread.querySelector('details.activity:not(.done)');
    await sending;
    const input = document.getElementById('input');
    input.value = '';
    input.dispatchEvent(new Event('input'));

    // ---- An answer that never ended (the app closed while it ran) stays folded when the person sends a follow-up:
    // while it is sent, once the engine has it back, and when the reply starts.
    const N = 'ses_selftest_never';
    x.state.current = N;
    session(N, 'Never ended');
    message(N, 'msg_nu1', 'user', 1000);
    part(N, { id: 'prt_nu1', messageID: 'msg_nu1', type: 'text', text: 'Build it.' });
    message(N, 'msg_na1', 'assistant', 2000);
    tool(N, 'msg_na1', 'prt_nb1', 'bash', { command: 'npm run build' }, 'Built.');
    status(N, 'idle');
    await frames();
    const shut = (d) => !!d && d.classList.contains('done') && !d.open;
    const neverFold = () => thread.querySelector('details.activity[data-group="prt_nb1"]');
    const sendingN = x.send('Now test it.');
    const shutWhileSending = shut(neverFold());
    await sendingN;
    input.value = '';
    input.dispatchEvent(new Event('input'));
    // What the engine does with it: the task runs, the message comes back, then the reply starts.
    status(N, 'busy');
    message(N, 'msg_nu2', 'user', 3000);
    part(N, { id: 'prt_nu2', messageID: 'msg_nu2', type: 'text', text: 'Now test it.' });
    await frames();
    const shutBeforeReply = shut(neverFold());
    message(N, 'msg_na2', 'assistant', 4000);
    tool(N, 'msg_na2', 'prt_nt2', 'bash', { command: 'npm test' }, '12 passing');
    await frames();
    const reply = thread.querySelector('details.activity[data-group="prt_nt2"]');
    checks.neverEndedStaysFolded = shutWhileSending && shutBeforeReply && shut(neverFold()) && !!reply && reply.open && !reply.classList.contains('done');
    status(N, 'idle');
    await frames();

    // ---- An answer stopped half way through its card stays as it was left while a later answer runs.
    const C = 'ses_selftest_stopped';
    x.state.current = C;
    session(C, 'Stopped card');
    message(C, 'msg_cu1', 'user', 1000);
    part(C, { id: 'prt_cu1', messageID: 'msg_cu1', type: 'text', text: 'Weather in Lompoc?' });
    ev('message.updated', { info: { id: 'msg_ca1', sessionID: C, role: 'assistant', time: { created: t0 + 2000, completed: t0 + 2500 }, error: { name: 'MessageAbortedError', data: { message: 'Aborted' } } } });
    part(C, { id: 'prt_ct1', messageID: 'msg_ca1', type: 'text', text: '**Lompoc: sunny.**\n\n```exyle-card\n{"type":"weather","place":"Lom', time: { start: 1 } });
    status(C, 'idle');
    await frames();
    status(C, 'busy');
    message(C, 'msg_cu2', 'user', 3000);
    part(C, { id: 'prt_cu2', messageID: 'msg_cu2', type: 'text', text: 'Try again.' });
    await frames();
    const stopped = thread.querySelector('[data-stream="text-prt_ct1"]');
    checks.stoppedCardStays = !!stopped && !!stopped.querySelector('.codeblock') && !stopped.querySelector('.card-wait');

    // ---- Keyboard focus on a step inside the running Activity: when it folds, the folded line takes the focus.
    message(C, 'msg_ca2', 'assistant', 4000);
    tool(C, 'msg_ca2', 'prt_cs2', 'search_web', { query: 'Lompoc weather' }, 'Results.');
    await frames();
    const stepHead = thread.querySelector('details.tool[data-key="tool-prt_cs2"] > summary');
    stepHead.focus();
    const onStep = document.activeElement === stepHead;
    part(C, { id: 'prt_ct2', messageID: 'msg_ca2', type: 'text', text: 'Sunny, 68°F.', time: { start: 1, end: 2 } });
    message(C, 'msg_ca2', 'assistant', 4000, { completed: t0 + 5000 });
    status(C, 'idle');
    await frames(3);
    const foldedStep = thread.querySelector('details.activity[data-group="prt_cs2"]');
    checks.stepFocusCarried = onStep && !!foldedStep && foldedStep.classList.contains('done') && document.activeElement === head(foldedStep);
    document.activeElement.blur();

    // ---- The weather.
    const A = 'ses_selftest_format';
    x.state.current = A;
    session(A, 'Weather in Denver');
    status(A, 'busy');
    message(A, 'msg_u1', 'user', 1000);
    part(A, { id: 'prt_u1', messageID: 'msg_u1', type: 'text', text: "What's the weather in Denver today?" });
    message(A, 'msg_a1', 'assistant', 2000);
    part(A, { id: 'prt_r1', messageID: 'msg_a1', type: 'reasoning', text: "The person wants today's weather in Denver. Search, then read the forecast pages.", time: { start: 10_000, end: 18_200 } });
    tool(A, 'msg_a1', 'prt_s1', 'search_web', { query: 'Denver weather today' }, '1. National Weather Service: Denver, CO');
    tool(A, 'msg_a1', 'prt_s2', 'search_web', { query: 'Denver forecast this week' }, '1. AccuWeather: Denver 10-day forecast');
    tool(A, 'msg_a1', 'prt_f1', 'webfetch', { url: 'https://forecast.weather.gov/MapClick.php?lat=39.74&lon=-104.99' }, 'Today: Partly cloudy, with a high near 72.');
    tool(A, 'msg_a1', 'prt_f2', 'webfetch', { url: 'https://www.accuweather.com/en/us/denver/80203/weather-forecast/347810' }, 'Tonight: Clear and cold.');
    tool(A, 'msg_a1', 'prt_f3', 'webfetch', { url: 'https://www.wunderground.com/forecast/us/co/denver' }, 'Weekend: Sunny.');
    await frames();
    const running = thread.querySelector('details.activity[data-group="prt_r1"]');
    checks.runningOpen = !!running && running.open && !running.classList.contains('done') && /5 actions/.test(head(running).textContent);

    const CARD = {
      type: 'weather', place: 'Denver', region: 'CO, US',
      now: { temp: 52, unit: 'F', condition: 'Partly cloudy', feels: 50, humidity: 92, wind: '5 mph' },
      days: [
        { name: 'Thu', high: 72, low: 37, condition: 'Sunny' },
        { name: 'Fri', high: 65, low: 35, condition: 'Partly cloudy' },
        { name: 'Sat', high: 58, low: 31, condition: 'Showers' },
        { name: 'Sun', high: 49, low: 28, condition: 'Snow' },
        { name: 'Mon', high: 61, low: 33, condition: 'Sunny' },
      ],
      source: { name: 'weather.gov', url: 'https://forecast.weather.gov/MapClick.php?lat=39.74&lon=-104.99' },
    };
    const answer = [
      '**Denver today: partly cloudy, high 72°F, light north wind.** [weather.gov](https://forecast.weather.gov/MapClick.php?lat=39.74&lon=-104.99)',
      '',
      'A cool, damp start near 52°F, then sunny and dry into the weekend.',
      '',
      '```exyle-card',
      JSON.stringify(CARD),
      '```',
      '',
      'Nights drop near freezing, so bring a jacket after dark.',
    ].join('\n');
    message(A, 'msg_a2', 'assistant', 3000);
    part(A, { id: 'prt_t1', messageID: 'msg_a2', type: 'text', text: '' });
    const stream = async (from, to) => {
      for (let i = from; i < to; i += 23) {
        delta(A, 'msg_a2', 'prt_t1', answer.slice(i, Math.min(i + 23, to)));
        if ((i - from) % 92 === 0) await frames(1);
      }
      await frames(2);
    };
    const middle = answer.indexOf('"days"'); // half way through the card's JSON
    await stream(0, middle);
    const md = thread.querySelector('[data-stream="text-prt_t1"]');
    const wait = md && md.querySelector('.card-wait');
    checks.placeholder = !!wait && wait.textContent === 'Getting the forecast…' && !md.textContent.includes('"type"') && !md.querySelector('.codeblock, .wx');
    checks.leadWhileStreaming = !!md && !!md.querySelector('p:first-child > strong') && !!md.querySelector('a.src');
    await window.exyle.testShot('format-streaming');
    await stream(middle, answer.length);
    checks.cardWhileRunning = !!md.querySelector('.wx') && !md.querySelector('.card-wait') && running.isConnected && running.open;

    // Someone on the keyboard is on the Activity's summary when the answer ends: the folded line keeps the focus.
    head(running).focus();
    const focusedRunning = document.activeElement === head(running);
    // Done: the part ends, the message completes, the task is idle.
    part(A, { id: 'prt_t1', messageID: 'msg_a2', type: 'text', text: answer, time: { start: 1, end: 2 } });
    message(A, 'msg_a2', 'assistant', 3000, { completed: t0 + 9000 });
    status(A, 'idle');
    await frames(3);
    const folded = thread.querySelector('details.activity.done');
    checks.focusCarried = focusedRunning && !!folded && document.activeElement === head(folded);
    document.activeElement.blur(); // no focus ring in the pictures
    checks.folded = !!folded && folded.dataset.key === 'group-prt_r1-done' && !folded.open && !thread.querySelector('details.activity:not(.done)');
    checks.foldLine = !!folded && head(folded).textContent.trim();
    checks.foldLineRight = checks.foldLine === 'Thought 8 s · Searched 2 sites · Read 3 pages';
    const answerMd = thread.querySelector('[data-stream="text-prt_t1"]');
    const lead = answerMd.querySelector('p:first-child > strong:first-child');
    checks.boldLead = !!lead && lead.textContent.startsWith('Denver today: partly cloudy') && getComputedStyle(lead).fontWeight >= 600;
    const chips = [...answerMd.querySelectorAll('a.src')];
    checks.chips = chips.length === 2 && chips.every((a) => a.target === '_blank' && a.rel === 'noopener noreferrer' && a.href.startsWith('https://forecast.weather.gov/'))
      && chips.every((a) => a.querySelector('.src-name').textContent === 'weather.gov' && a.querySelector('.src-mark').textContent === 'W')
      && getComputedStyle(chips[0]).display === 'inline-flex';
    const card = answerMd.querySelector('.wx');
    const box = card && card.getBoundingClientRect();
    checks.card = !!card && card.querySelector('.wx-place strong').textContent === 'Denver' && card.querySelector('.wx-place span').textContent === 'CO, US'
      && card.querySelector('.wx-temp').textContent === '52°F' && card.querySelector('.wx-cond').textContent === 'Partly cloudy'
      && card.querySelector('.wx-meta').textContent === 'Feels 50° · Humidity 92% · Wind 5 mph'
      && card.querySelectorAll('.wx-day').length === 5 && card.querySelectorAll('svg.wx-ico').length === 6 && !card.querySelector('img')
      && box.width > 300 && card.scrollWidth <= card.clientWidth;
    checks.dayTiles = [...card.querySelectorAll('.wx-day')].map((d) => d.textContent.replace(/High |Low /g, '').replace(/\s+/g, ' ').trim()).join(' | ');
    checks.noRawJson = !thread.textContent.includes('"type"') && !thread.textContent.includes('exyle-card');

    // The folded line opens to the full list, which later redraws leave open; then it closes again.
    head(folded).click();
    await frames(2);
    const list = folded.querySelector('.activity-list');
    checks.expands = folded.open && list.querySelectorAll(':scope > .tool, :scope > .thinking').length === 6 && list.getBoundingClientRect().height > 150;
    await sleep(300); // the chevron turns
    await window.exyle.testShot('format-expanded');
    message(A, 'msg_a2', 'assistant', 3000, { completed: t0 + 9100 });
    status(A, 'idle');
    await frames(3);
    checks.staysOpen = thread.querySelector('details.activity.done') === folded && folded.open;
    head(folded).click();
    await frames(2);
    checks.closesAgain = !folded.open;
    // No inline style, script or outside picture was refused by the page's rules (index.html).
    checks.violations = violations.slice(0, 5);

    // `panel`: the narrowest thread the window allows, 900 px wide with the Account and system panel open (which hides
    // the sidebar there). Set by its classes, as its button does, without reading the account or the system.
    const view = (theme, place, panel = false) => `(async () => {
      document.documentElement.dataset.theme = ${JSON.stringify(theme)};
      ${panel ? "document.getElementById('app').classList.remove('no-panel'); document.getElementById('app').classList.add('no-side');" : ''}
      const thread = document.getElementById('thread');
      const msg = thread.querySelector('.msg.agent');
      thread.scrollTop = 0;
      ${place === 'answer' ? 'thread.scrollTop = msg.getBoundingClientRect().top - thread.getBoundingClientRect().top - 14;' : ''}
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const card = thread.querySelector('.wx');
      const t = thread.getBoundingClientRect();
      const c = card.getBoundingClientRect();
      const tiles = [...card.querySelectorAll('.wx-day')].map((d) => d.getBoundingClientRect());
      const chip = thread.querySelector('a.src').getBoundingClientRect();
      return {
        ok: c.left >= t.left && c.right <= t.right && card.scrollWidth <= card.clientWidth && tiles.every((b) => b.right <= c.right && b.width >= 50) && chip.height <= 26,
        width: innerWidth, height: innerHeight, thread: Math.round(t.width), card: Math.round(c.width), tileRows: new Set(tiles.map((b) => Math.round(b.top))).size,
        cardBg: getComputedStyle(card).backgroundColor, text: getComputedStyle(card).color,
      };
    })()`;
    const ok = Object.entries(checks).every(([k, v]) => (k === 'violations' ? v.length === 0 : k === 'foldLine' || k === 'dayTiles' ? true : v === true));
    return {
      ok,
      ...checks,
      shots: [
        { name: 'format-matrix-1280', size: [1280, 800], script: view('matrix', 'top') },
        { name: 'format-daylight-1280', size: [1280, 800], script: view('light', 'top') },
        { name: 'format-graphite-1280', size: [1280, 800], script: view('graphite', 'top') },
        { name: 'format-ion-1280', size: [1280, 800], script: view('ion', 'top') },
        { name: 'format-ember-1280', size: [1280, 800], script: view('ember', 'top') },
        { name: 'format-matrix-960', size: [960, 640], script: view('matrix', 'answer') },
        { name: 'format-daylight-960', size: [960, 640], script: view('light', 'answer') },
        { name: 'format-matrix-panel-900', size: [900, 600], script: view('matrix', 'answer', true) },
      ],
    };
  } catch (error) {
    return { ok: false, ...checks, error: String(error && error.stack ? error.stack : error) };
  }
})();
