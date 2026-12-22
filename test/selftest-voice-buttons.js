// Runs inside the exyle window (EXYLE_SELFTEST) for run-voice-buttons-selftest.js: the message box's round button.
// Empty (no text, no file), it is the voice chat button (#talk, the waveform), where Send sits; text typed or set by
// code, or a file, brings Send back; where voice is not offered (Code mode in a project) Send always shows.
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
  const steps = {};
  const failed = [];
  const check = (name, ok, detail) => {
    steps[name] = { ok: Boolean(ok), ...(detail || {}) };
    if (!ok) failed.push(name);
  };
  const shown = (el) => Boolean(el) && !el.hidden && getComputedStyle(el).display !== 'none';
  const bar = () => ({ talk: shown($('talk')), send: shown($('send')), empty: $('composer').classList.contains('empty'), talkHidden: $('talk').hidden });
  try {
    await until(() => x.state.engine.status === 'ready', 90000, 'the engine');
    await sleep(600);

    x.newTask('chat');
    await sleep(300);
    const empty = bar();
    check('an empty message box offers a voice chat where Send sits', empty.talk && !empty.send && empty.empty, empty);
    const r = $('talk').getBoundingClientRect();
    check('the voice chat button is a round button with the waveform', Math.round(r.width) === Math.round(r.height) && r.width >= 36 && Boolean($('talk').querySelector('svg path')), { w: r.width, h: r.height });

    $('input').value = 'hello there'; // set by code, as drafts and skills do
    await sleep(50);
    const typed = bar();
    check('text set by code brings Send back', !typed.talk && typed.send && !typed.empty, typed);

    $('input').value = '';
    $('input').dispatchEvent(new Event('input'));
    await sleep(50);
    check('emptied again, it offers the voice chat again', bar().talk && !bar().send, bar());

    $('input').value = '   ';
    $('input').dispatchEvent(new Event('input'));
    await sleep(50);
    check('spaces alone count as empty', bar().talk && !bar().send, bar());
    $('input').value = '';

    x.state.attachments.push({ path: 'C:\\exyle-test\\notes.txt', name: 'notes.txt', size: 12 });
    x.renderAttachments();
    await sleep(50);
    check('a file alone brings Send back', !bar().talk && bar().send, bar());
    x.state.attachments.length = 0;
    x.renderAttachments();
    await sleep(50);
    check('without the file, the voice chat is back', bar().talk && !bar().send, bar());

    // While a task works (Stop showing), an empty box offers neither: Stop stands alone; typed text can still be sent.
    $('stop').hidden = false;
    await sleep(50);
    const working = { ...bar(), stop: shown($('stop')) };
    $('input').value = 'one more thing';
    await sleep(50);
    const steer = bar();
    $('input').value = '';
    $('stop').hidden = true;
    check('while a task works, Stop stands alone; typing brings Send to steer it', working.stop && !working.talk && !working.send && steer.send && !steer.talk, { working, steer });

    x.newTask('project');
    $('mode').value = 'build';
    $('mode').dispatchEvent(new Event('change'));
    await sleep(300);
    const code = bar();
    check('in Code mode, where voice is not offered, Send shows', code.talkHidden && code.send, code);

    $('mode').value = 'chat';
    $('mode').dispatchEvent(new Event('change'));
    x.newTask('chat');
    await sleep(300);
    const theme = (choice) => `(document.querySelector('#theme-picker [data-choice="${choice}"]') || { click() {} }).click()`;
    const typeIt = (t) => `(() => { const i = document.getElementById('input'); i.value = ${JSON.stringify(t)}; i.dispatchEvent(new Event('input')); })()`;
    return {
      ok: !failed.length,
      steps,
      shots: [
        { name: 'voice-buttons-1-empty-matrix', size: [1320, 860], wait: 600, script: `${theme('matrix')}; ${typeIt('')}; ({ ok: true })` },
        { name: 'voice-buttons-2-typed-matrix', size: [1320, 860], wait: 600, script: `${typeIt('Plan a weekend in Lisbon')}; ({ ok: true })` },
        { name: 'voice-buttons-3-empty-light', size: [1320, 860], wait: 600, script: `${theme('light')}; ${typeIt('')}; ({ ok: true })` },
        { name: 'voice-buttons-4-narrow-light', size: [700, 820], wait: 600, script: `${typeIt('')}; ({ ok: true })` },
      ],
    };
  } catch (e) {
    return { ok: false, steps, error: String((e && e.message) || e), engine: x && x.state.engine };
  }
})();
