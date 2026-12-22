// Runs inside the exyle window (EXYLE_SELFTEST) for run-models-selftest.js.
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms, what) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = await fn();
      if (v) return v;
      await sleep(250);
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  const $ = (id) => document.getElementById(id);
  const x = window.__exyle;
  const api = window.exyle;
  const steps = [];
  // A picture of the window; capturing can fail before the first frame is drawn, and that is not a failed check.
  const shot = async (name) => {
    for (let i = 0; i < 4; i++) {
      await sleep(600);
      try { return await api.testShot(name); } catch {}
    }
    steps.push(`no picture: ${name}`);
  };
  const answerText = (sid) => {
    const msgs = x.state.messages.get(sid);
    let text = '';
    if (msgs) for (const m of msgs.values()) if (m.info.role === 'assistant') for (const p of m.parts.values()) if (p.type === 'text') text += p.text || '';
    return text;
  };
  const pick = (id, value) => {
    $(id).value = value;
    $(id).dispatchEvent(new Event('change'));
  };
  try {
    await until(() => !$('trust').hidden || x.state.engine.status === 'ready', 60000, 'the trust question or the agent');
    if (!$('trust').hidden) {
      steps.push('trust asked');
      $('trust-yes').click();
    }
    await until(() => x.state.engine.status === 'ready', 90000, 'the agent');
    if (document.getElementById('connect-dev') || document.getElementById('dev')) throw new Error('developer mode is still in the window');
    await until(() => [...$('model').options].length === 2, 15000, 'the Model menu from the gateway');
    if ([...$('model').options].some((o) => /^exyle/.test(o.value))) throw new Error('the menu still offers "exyle" or "exyle open"');
    const models = [...$('model').options].map((o) => `${o.value}=${o.textContent}`);
    const modes = [...$('mode').options].map((o) => {
      if (!o.querySelector('small')?.textContent) throw new Error('Missing mode description');
      return `${o.value}=${o.firstChild.textContent}`;
    });
    steps.push(`models ${models.join(', ')}; modes ${modes.join(', ')}`);
    if (modes.join(',') !== 'chat=Chat,build=Code,debug=Debug,plan=Plan,loop=Loop') throw new Error(`modes: ${modes}`);
    if ($('mode').value !== 'build') throw new Error(`the first mode is ${$('mode').value}`);
    if (models.some((m) => /paid plan/.test(m))) throw new Error('an unlimited account is told a model needs a plan');
    await until(() => $('tokens-chip').textContent === 'Unlimited', 15000, 'Unlimited in the title bar');
    await shot('1-ready');

    // Chat mode on the text model.
    pick('mode', 'chat');
    pick('model', 'text-model');
    await until(() => x.state.settings.agent === 'chat', 5000, 'the mode to be saved');
    if ($('input').placeholder !== 'Ask Exyle anything…') throw new Error(`placeholder in Chat: ${$('input').placeholder}`);
    await x.send('CHAT-MODE hi there');
    const s1 = await until(() => x.state.current, 10000, 'a task');
    await until(() => /Hello from the gateway/.test(answerText(s1)), 60000, 'the Chat answer');
    await until(() => x.state.status.get(s1) === 'idle', 30000, 'the Chat task to finish');
    await shot('2-chat');
    steps.push('chat answered');

    // Code mode, the picture model, a pasted picture.
    x.newTask();
    pick('mode', 'build');
    pick('model', 'pic-model');
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([png], 'shot.png', { type: 'image/png' }));
    $('input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    await until(() => x.state.attachments.length === 1, 10000, 'the pasted picture to be attached');
    await x.send('PICTURE-CHECK what is in this picture?');
    const s2 = await until(() => x.state.current !== s1 && x.state.current, 10000, 'the picture task');
    await until(() => /A tiny picture/.test(answerText(s2)), 60000, 'the picture answer');
    await until(() => x.state.status.get(s2) === 'idle', 30000, 'the picture task to finish');
    await shot('3-picture');
    steps.push('picture answered');

    // Steering: a message while the task works.
    await x.send('SLOW-TASK do the long thing');
    await until(() => x.state.status.get(s2) === 'busy', 10000, 'the slow task to start');
    await sleep(800);
    const busyUi = { send: !$('send').hidden && !$('send').disabled, stop: !$('stop').hidden, placeholder: $('input').placeholder, title: $('send').title };
    steps.push(`while working: ${JSON.stringify(busyUi)}`);
    if (!busyUi.send || !busyUi.stop || !/^Steer/.test(busyUi.placeholder)) throw new Error(`steering is not offered while working: ${JSON.stringify(busyUi)}`);
    $('input').value = 'STEER-7731 change course';
    await shot('4-working');
    $('composer').requestSubmit();
    await until(() => /Steered: changing course/.test(answerText(s2)), 60000, 'the steer to be read');
    await until(() => x.state.status.get(s2) === 'idle', 30000, 'the steered task to finish');
    await shot('5-steered');
    steps.push('steered');

    // Loop mode: a round that ends starts the next by itself ("Next round (2)"); Stop ends it, also between rounds.
    const userText = (sid) => {
      const msgs = x.state.messages.get(sid);
      let text = '';
      if (msgs) for (const m of msgs.values()) if (m.info.role === 'user') for (const p of m.parts.values()) if (p.type === 'text') text += (p.text || '') + '\n';
      return text;
    };
    x.newTask();
    pick('mode', 'loop');
    await until(() => x.state.settings.agent === 'loop', 5000, 'Loop to be saved');
    await x.send('LOOP-CHECK keep at it');
    const s3 = await until(() => x.state.current !== s2 && x.state.current, 10000, 'the loop task');
    await until(() => /Next round \(2\)/.test(userText(s3)), 60000, 'the second round to start by itself');
    await until(() => /Next round \(3\)/.test(userText(s3)), 60000, 'the third round');
    await shot('5b-loop');
    $('stop').click();
    await until(() => x.state.status.get(s3) === 'idle', 30000, 'the loop to stop');
    const rounds = (userText(s3).match(/Next round \(\d+\)/g) || []).length;
    await sleep(6000);
    const after = (userText(s3).match(/Next round \(\d+\)/g) || []).length;
    if (after !== rounds) throw new Error(`the loop went on after Stop: ${rounds} then ${after}`);
    steps.push(`loop ran ${rounds + 1} rounds by itself and stopped on Stop`);
    pick('mode', 'build');
    await x.openSession(s2);

    await until(() => x.state.commands.includes('init'), 10000, 'the commands in the window');
    steps.push(`commands: ${x.state.commands.join(',')}`);
    $('input').value = '/init SELFTEST-ARG-5150';
    await x.send('/init SELFTEST-ARG-5150');
    await until(() => /Init command answered/.test(answerText(s2)), 60000, 'the command to answer');
    await until(() => x.state.status.get(s2) === 'idle', 30000, 'the command to finish');
    $('quick-settings').click();
    await until(() => $('settings').open, 5000, 'settings');
    await shot('6-settings');
    $('settings').close();
    steps.push('command answered');
    return { ok: true, steps };
  } catch (e) {
    await shot('fail');
    return { ok: false, error: String((e && e.message) || e), steps, status: x.state.engine };
  }
})();
