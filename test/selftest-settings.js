// Runs inside the exyle window (EXYLE_SELFTEST) for run-settings-selftest.js: Settings > General (notices, sound,
// Quick Ask), Shortcuts, and Connectors > "Find in my other apps" with stand-in configs. No notice is shown: that
// would appear on the real desktop. Pictures go to EXYLE_SELFTEST_OUT.
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (id) => document.getElementById(id);
  const x = window.__exyle;
  const api = window.exyle;
  const steps = [];
  const shot = async (n) => {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await sleep(300);
    return api.testShot(n).catch(() => {});
  };
  const until = async (what, fn, ms = 60000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      try {
        if (await fn()) return true;
      } catch {}
      await sleep(250);
    }
    throw new Error(`timed out: ${what}`);
  };
  const check = (what, ok) => {
    steps.push({ what, ok: Boolean(ok) });
    if (!ok) throw new Error(`failed: ${what}`);
  };
  const out = { steps };
  try {
    await until('engine ready', () => x.state.engine.status === 'ready', 90000);
    $('open-settings').click();
    await until('settings open', () => $('settings').open);
    check('Save starts disabled', $('settings-save').disabled);
    check('Connectors has a separate tab', $('connectors-options').hidden && $('connectors-options').contains($('connectors-box')));
    await shot('agent');
    const original = document.documentElement.dataset.theme;
    const originalBrowser = $('show-browser').checked;
    $('show-browser').click();
    $('appearance-tab').click();
    const preview = original === 'light' ? 'matrix' : 'light';
    document.querySelector(`#theme-gallery [data-choice="${preview}"]`).click();
    check('Settings previews the theme and shows pending changes', document.documentElement.dataset.theme === preview && !$('settings-save').disabled);
    await shot('appearance');
    $('settings-cancel').click();
    await until('cancel restored the theme', () => !$('settings').open && document.documentElement.dataset.theme === original);
    // Simulate a live incoming controller while viewing a different computer.
    const local = { settings: x.state.settings, remote: x.state.remote };
    x.state.settings = { ...local.settings, remote: true, remoteTarget: { id: 'other', name: 'Other computer', control: 'ask' } };
    x.state.remote = { on: true, linked: true, phones: 1 };
    $('open-settings').click();
    check('the incoming controller stays visible and identifies this computer',
      !$('remote-mark').hidden && $('remote-mark').classList.contains('live') &&
      $('remote-mark').getAttribute('aria-label').includes('this computer') && $('remote-count').textContent === '1');
    Object.assign(x.state, local);
    $('settings-cancel').click();
    await sleep(50);
    $('open-settings').click();
    check('Cancel discards changes in every preference pane', $('show-browser').checked === originalBrowser && $('settings-save').disabled);
    // A simulated busy task exercises the actual restart confirmation without
    // starting work, making a model request, or stopping an actual task.
    const busyTask = { id: 'ses_settings_test', title: 'Still running' };
    x.state.sessions.push(busyTask);
    x.state.status.set(busyTask.id, 'busy');
    $('show-browser').click();
    $('settings-save').click();
    await until('restart confirmation', () => $('confirm-box').open, 5000);
    $('confirm-no').click();
    await until('restart declined', () => !$('confirm-box').open && !$('settings-save').disabled, 5000);
    check('declining a restart leaves the task settings untouched', (await api.state()).settings.showBrowser === originalBrowser);
    $('show-browser').click();
    x.state.sessions = x.state.sessions.filter(s => s.id !== busyTask.id);
    x.state.status.delete(busyTask.id);
    $('general-tab').click();
    // Inject a bad key, exercising the same validation path as an occupied system shortcut.
    const bad = new Option('Not a shortcut', 'invalid');
    $('quick-ask').append(bad);
    $('quick-ask').value = bad.value;
    $('notify-done').click();
    $('agent-tab').click();
    $('settings-save').click();
    await until('invalid shortcut', () => !$('quick-ask-error').hidden, 5000);
    const after = (await api.state()).settings;
    check('a failed shortcut keeps the previous preferences and shows the error in General',
      $('settings').open && !$('general-options').hidden && after.notifyDone && !after.quickAsk);
    bad.remove();
    $('settings-cancel').click();
    await until('closed', () => !$('settings').open);
    await sleep(50);
    $('open-settings').click();
    $('general-tab').click();
    check('General shows the saved switches', $('notify-done').checked && $('notify-ask').checked && $('quick-ask').value === '');
    check('Sound starts on Chime', document.querySelector('#chime [data-chime="default"]').getAttribute('aria-checked') === 'true');
    document.querySelector('#chime [data-chime="soft"]').click();
    $('notify-ask').checked = false;
    $('quick-ask').value = 'Control+Shift+Space';
    await shot('general');
    $('shortcuts-tab').click();
    await shot('shortcuts');
    $('connectors-tab').click();
    await shot('connectors');
    $('connectors-box').scrollIntoView();
    $('connector-find').click();
    await until('found list', () => !$('connectors-found').hidden && $('connectors-found').querySelectorAll('[data-conn-import]').length >= 3);
    const rows = [...$('connectors-found').querySelectorAll('.linked-row')].map((r) => r.textContent.replace(/\s+/g, ' ').trim());
    out.found = rows;
    check('values never reach the window', !document.body.innerHTML.includes('stand-in-secret'));
    $('connectors-found').scrollIntoView({ block: 'center' });
    await shot('connectors-found');
    $('connectors-found').querySelector('[data-conn-import="Codex/github"]').click();
    await until('imported', () => [...$('connectors-list').querySelectorAll('[data-connector]')].length === 1, 90000);
    await until('agent back', () => x.state.engine.status === 'ready', 90000);
    check('the imported row names its settings', $('connectors-list').textContent.includes('uses GITHUB_TOKEN'));
    check('the found row now says Added', $('connectors-found').textContent.includes('Added'));
    $('connectors-box').scrollIntoView();
    await shot('connectors-imported');
    $('settings-save').click();
    await until('saved and closed', () => !$('settings').open, 30000);
    check('saved', x.state.settings.chime === 'soft' && x.state.settings.notifyAsk === false && x.state.settings.quickAsk === 'Control+Shift+Space');
    check('Shortcuts shows the Quick Ask key', $('shortcut-quick-key').textContent.startsWith('Ctrl + Shift + Space'));
    out.shots = [{
      name: 'settings-compact',
      size: [960, 640],
      script: `(() => {
        document.getElementById('open-settings').click();
        const dialog = document.getElementById('settings');
        const clipped = [];
        for (const tab of dialog.querySelectorAll('[role=tab]')) {
          tab.click();
          const panel = document.getElementById(tab.getAttribute('aria-controls'));
          if (panel.scrollWidth > panel.clientWidth || !panel.clientHeight) clipped.push(panel.id);
        }
        document.getElementById('agent-tab').click();
        const bounds = dialog.getBoundingClientRect();
        return { ok: dialog.open && !clipped.length && bounds.top >= 0 && bounds.bottom <= innerHeight, clipped };
      })()`,
    }];
    out.ok = true;
  } catch (e) {
    out.ok = false;
    out.error = String(e && e.message ? e.message : e);
    await shot('failed');
  }
  return out;
})();
