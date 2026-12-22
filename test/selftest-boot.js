// Runs inside the exyle window (EXYLE_SELFTEST, with EXYLE_TEST_MODE=boot in run-selftest.js). The short check for
// an installed copy of the app on each system, with no real model behind it: if the app starts signed out it signs
// in through the browser-code flow (the runner approves the code on the server), then it waits for the agent engine,
// sends one message and waits for the answer. Where the working folder brings agent settings of its own (the runner's
// EXYLE_TEST_PLANT), the app must ask first: the question is read, left open for a moment, and answered with yes.
// It then reads what the window says about the account: an allowance in tokens, never in credits, and the open
// model as a choice only where the server says there is one.
// Resolves to a result object; screenshots go to the out folder.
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
  // Seconds since the window loaded, beside each step: where the time went when a system is slow.
  const began = Date.now();
  const mark = (what) => log.push(`${what} (${((Date.now() - began) / 1000).toFixed(1)} s)`);
  let asked = null;
  let trustedAt = null;
  try {
    const st = await api.state();
    await sleep(500);
    if (x.state.engine.status === 'needs-key') {
      await until(() => !$('connect').hidden, 10000, 'sign-in screen');
      await api.testShot('0-signin');
      $('signin').click();
      await until(() => !$('connect-wait').hidden, 15000, 'the wait for the browser');
      mark('waiting for the browser');
      await api.testShot('0a-waiting');
    }
    await until(() => ['ready', 'crashed', 'needs-trust'].includes(x.state.engine.status), 150000, 'the agent engine');
    if (x.state.engine.status === 'needs-trust') {
      await until(() => !$('trust').hidden, 5000, 'the question about the folder');
      asked = [...document.querySelectorAll('#trust-list li')].map((li) => li.textContent);
      mark('asked about the folder');
      await api.testShot('0b-folder');
      await sleep(2500); // long enough for anything in the folder to have run, had the agent been started
      if ($('composer').offsetParent !== null) throw new Error('a message can be written while the folder question is open');
      trustedAt = Date.now();
      $('trust-yes').click();
      await until(() => ['ready', 'crashed'].includes(x.state.engine.status), 150000, 'the agent engine');
    }
    if (x.state.engine.status !== 'ready') throw new Error(`the agent engine stopped: ${x.state.engine.error || ''}`);
    mark('engine ready');
    await sleep(1000);
    await api.testShot('1-ready');

    await x.send('Say hello in one short sentence.');
    mark('sent');
    let answer = '';
    let errors = [];
    const end = Date.now() + 120000;
    while (Date.now() < end) {
      const agents = [...document.querySelectorAll('.msg.agent')];
      const last = agents[agents.length - 1];
      errors = [...document.querySelectorAll('.error')].filter((e) => e.offsetParent !== null).map((e) => e.textContent.trim()).filter(Boolean);
      answer = last ? last.textContent.replace(/\s+/g, ' ').trim() : '';
      const busy = ['busy', 'retry'].includes(x.state.status.get(x.state.current));
      if (errors.length || (answer && answer !== '…' && !busy)) break;
      await sleep(300);
    }
    mark(errors.length ? 'an error was shown' : answer && answer !== '…' ? 'answer read' : 'no answer in time');
    const sys = await api.sysinfo();

    // The account, as the window shows it.
    await until(() => !$('tokens-chip').hidden, 20000, 'the allowance in the title bar');
    // Open the optional monitor the same way a person would.
    if (!x.state.panelOpen) $('toggle-panel').click();
    mark(`monitor open=${x.state.panelOpen} visibility=${document.visibilityState}`);
    await until(() => /Tokens left/.test($('account').textContent), 15000, 'the account panel');
    const offered = Boolean(x.state.me && x.state.me.open_model === true);
    const account = {
      chip: $('tokens-chip').textContent,
      panel: $('account').innerText.replace(/\s+/g, ' ').trim(),
      openModelOffered: offered,
      // The Model menu lists only real models now (no "exyle open" entry), so this is for information.
      modelSwitchShown: [...$('model').options].some((o) => o.value === 'exyle-open'),
      openSettingShown: !$('allow-open-row').hidden,
      saysCredits: /credit/i.test(document.body.innerText),
    };
    // The System panel: the computer's memory is called RAM, and the disk with the user's folder has a row.
    await until(() => [...$('system').querySelectorAll('.sys-row')].length > 0, 15000, 'the System panel');
    const diskRow = $('system').querySelector('.sys-metric.disk');
    const system = {
      ram: [...$('system').querySelectorAll('.sys-row')].some((r) => /^RAM(?![A-Za-z])/.test(r.textContent.trim())), // the row reads "RAM83%"
      oldLabel: /PC memory|Mac memory/.test($('system').textContent),
      disk: diskRow ? diskRow.innerText.replace(/\s+/g, ' ').trim() : null,
      diskClass: diskRow ? diskRow.className : null,
      diskRead: sys.disk || null,
    };
    if (!system.ram || system.oldLabel || (sys.disk && !system.disk)) errors.push(`the System panel is off: ${JSON.stringify(system)}`);
    const wording = (/^[\d,.]+[MB]? tokens$/.test(account.chip) || account.chip === 'Unlimited') && !account.saysCredits && !account.modelSwitchShown && account.openSettingShown === offered;
    if (!wording) errors.push(`the window's account wording is off: ${JSON.stringify(account)}`);
    return {
      ok: Boolean(answer) && answer !== '…' && !errors.length,
      log,
      version: st.version,
      platform: st.platform,
      titleBarPlatform: document.documentElement.dataset.platform,
      asked,
      trustedAt,
      answer: answer.slice(0, 240),
      errors,
      account,
      system,
      engineMemory: sys.exyle.engineBytes,
      engineProcesses: sys.exyle.engineProcesses,
      shots: [
        { name: '2-answer', wait: 600 },
        { name: '2-system', wait: 600, script: `document.getElementById('system').scrollIntoView({ block: 'end' }); undefined` },
        { name: '3-settings', wait: 600, script: `document.getElementById('quick-settings').click(); undefined` },
        { name: '4-composer', wait: 600, script: `document.getElementById('settings').close(); document.getElementById('new-task').click(); undefined` },
      ],
    };
  } catch (e) {
    return { ok: false, log, asked, trustedAt, error: String(e.message || e), engine: x && x.state.engine,
      visibility: document.visibilityState, panelOpen: x?.state?.panelOpen, systemRows: $('system')?.querySelectorAll('.sys-row').length,
      connectError: $('connect-error') && $('connect-error').textContent };
  }
})();
