// Runs inside the exyle window (EXYLE_SELFTEST) for run-dictation-selftest.js: dictation in the message box. The
// microphone is Chromium's stand-in device, which plays the same recorded sentence (about five seconds) each time a
// recording starts; the model's files come from a stand-in host on this computer.
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms, what) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = await fn();
      if (v) return v;
      await sleep(150);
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
  const shown = (el) => Boolean(el) && !el.hidden && getComputedStyle(el).display !== 'none';
  const strip = () => document.querySelector('#composer .dictation');
  const phase = () => (strip() && !strip().hidden ? strip().dataset.phase : 'idle');
  const part = (name) => strip().querySelector(`.dict-${name}`);
  const theme = (choice) => (document.querySelector(`#theme-picker [data-choice="${choice}"]`) || { click() {} }).click();
  /** How many of the waveform's pixels are drawn. */
  const painted = () => {
    const c = part('wave');
    if (!c.width || !c.height) return 0;
    const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < px.length; i += 4) if (px[i] > 0) n++;
    return n;
  };
  const SENTENCE_MS = 5600; // the recorded sentence, and a little silence after it
  try {
    await until(() => x.state.engine.status === 'ready', 90000, 'the engine');
    await sleep(600);
    x.newTask('chat');
    await sleep(300);
    theme('matrix');
    await sleep(200);

    const btn = $('dictate');
    check('the microphone button sits in the message box beside the voice chat button', shown(btn) && Boolean(btn.querySelector('svg')) && shown($('talk')),
      { dictate: shown(btn), talk: shown($('talk')) });
    const before = await api.dictation.status();
    check('the speech model is not on this computer yet', !before.ready && !before.installing, before);

    // 1. The first time it asks, and "Not now" downloads nothing.
    btn.click();
    await until(() => phase() === 'asking', 5000, 'the question');
    check('the first time, it asks before downloading and says how large the model is', /about 80 MB/.test(part('note').textContent) && shown(part('go')) && shown(part('later')),
      { note: part('note').textContent });
    await api.testShot('dictation-1-asking-dark');
    part('later').click();
    await sleep(150);
    const after = await api.dictation.status();
    check('"Not now" closes it and downloads nothing', phase() === 'idle' && !$('composer').classList.contains('dictating') && !after.installing && !after.ready, after);

    // 2. "Download and start": it records while the model downloads, then ✓ puts the words in the box.
    btn.click();
    await until(() => phase() === 'asking', 5000, 'the question again');
    const t0 = performance.now();
    part('go').click();
    await until(() => phase() === 'recording', 5000, 'the recording');
    check('it records at once, and the box takes no typing meanwhile', $('input').readOnly && btn.getAttribute('aria-pressed') === 'true' && $('composer').classList.contains('dictating'));
    await sleep(1800);
    const midNote = part('note').textContent;
    await api.testShot('dictation-2-recording-dark');
    await sleep(SENTENCE_MS - 1800);
    const bars = painted();
    const clock = part('time').textContent;
    check('the waveform moves with the voice and the time runs', bars > 50 && /^0:0[4-9]$/.test(clock), { bars, time: clock, note: midNote });
    check('while it downloads, it says how far it is', /Getting dictation ready…( \d+%)?/.test(midNote) || (await api.dictation.status()).ready, { note: midNote });
    part('ok').click();
    await until(() => phase() === 'finishing' || phase() === 'idle', 3000, 'the finish');
    await until(() => phase() === 'idle' || phase() === 'failed', 180000, 'the text');
    const first = $('input').value;
    steps.transcript = { text: first, ms: Math.round(performance.now() - t0) };
    // Nothing sent: run-dictation-selftest.js checks that the stand-in gateway was asked for no answer.
    check('what was said is in the box', phase() === 'idle' && first.trim().length > 10 && !$('input').readOnly,
      { text: first, note: strip() && part('note').textContent });
    check('with words in the box, Send shows where the voice chat button was', shown($('send')) && !shown($('talk')));
    const ready = await api.dictation.status();
    check('the model is on this computer now', ready.ready && !ready.installing, ready);
    const warm = await api.dictation.warm();
    check('the model runs on several threads (its hidden window is cross-origin isolated)', warm.threads > 1, warm);

    // 3. Once downloaded it records straight away, and the words go in where the cursor was.
    theme('light');
    $('input').value = 'Note:';
    $('input').dispatchEvent(new Event('input'));
    $('input').setSelectionRange(5, 5);
    btn.click();
    await until(() => phase() === 'recording', 5000, 'the second recording');
    check('once the model is here, the microphone records straight away', true);
    await sleep(2400);
    await api.testShot('dictation-3-recording-light');
    await sleep(SENTENCE_MS - 2400);
    const t1 = performance.now();
    // Enter in the box finishes the recording; it does not send the message.
    $('input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await until(() => phase() === 'idle' || phase() === 'failed', 60000, 'the second text');
    const second = $('input').value;
    steps.second = { text: second, ms: Math.round(performance.now() - t1) };
    check('Enter finishes; the words go in after what was there, with a space', second.startsWith('Note: ') && second.length > 16, { text: second });

    // 4. Esc throws a recording away.
    const kept = $('input').value;
    btn.click();
    await until(() => phase() === 'recording', 5000, 'the third recording');
    await sleep(900);
    $('input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await sleep(250);
    check('Esc throws the recording away and leaves the box as it was', phase() === 'idle' && $('input').value === kept && !$('input').readOnly && btn.getAttribute('aria-pressed') === 'false');

    return {
      ok: !failed.length,
      steps,
      shots: [
        { name: 'dictation-4-inserted-light', size: [1320, 860], wait: 600 },
        { name: 'dictation-5-inserted-dark', size: [1320, 860], wait: 600, script: `(document.querySelector('#theme-picker [data-choice="matrix"]') || { click() {} }).click(); ({ ok: true })` },
        { name: 'dictation-6-narrow-dark', size: [700, 820], wait: 600 },
      ],
    };
  } catch (e) {
    return { ok: false, steps, error: String((e && e.message) || e), engine: x && x.state.engine };
  }
})();
