// Runs in the test window with the local layout gateway and a fresh profile.
(async () => {
  const $ = id => document.getElementById(id);
  const x = window.__exyle;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const deadline = Date.now() + 40000;
  while (!x.ready() || !x.state.me) {
    if (Date.now() > deadline) throw Error('Test engine or model list not ready');
    await sleep(125);
  }
  const check = (ok, detail) => { if (!ok) throw Error(detail); };
  const search = value => {
    $('search').value = value;
    $('search').dispatchEvent(new Event('input'));
  };
  check(!x.state.panelOpen, 'Diagnostics opened by default');
  x.newTask('chat');
  check($('task-tools').hidden && $('mode-chip').hidden && !$('exa-text').hidden, 'Chat controls');
  check($('exa-text').href === 'https://exyle.ai/#exa' && $('exa-text').target === '_blank', 'Exa destination');
  $('task-options').click();
  check(!$('task-tools').hidden && $('task-options').getAttribute('aria-expanded') === 'true', 'Task options');
  $('task-options').click();
  search('terminal');
  check(document.querySelector('[data-action="term-toggle"]'), 'Terminal search');
  search('shortcuts');
  document.querySelector('[data-setting="shortcuts-tab"]').click();
  check($('settings').open && !$('shortcuts-options').hidden, 'Settings search');
  $('settings').close();
  await sleep(150);
  document.querySelector('button[data-place="chat"][data-prompt]').click();
  check($('input').value.includes('lighthouse') && !x.state.current, 'Starter must only fill the draft');
  $('input').value = '';
  $('input').dispatchEvent(new Event('input'));
  window.checkWorkspace = () => {
    const rect = id => $(id).getBoundingClientRect();
    const { left, right, top, bottom } = rect('main');
    const composer = rect('composer');
    const elements = ['attach', 'task-options', 'mode-chip', 'model-chip', 'dictate', 'send', 'control-chip', 'swarm-chip'];
    const outside = elements.filter(id => {
      const r = rect(id);
      return r.width && (r.left < composer.left || r.right > composer.right || r.bottom > composer.bottom);
    });
    const fits = rect('empty-title').top >= top && composer.left > left && composer.right < right && composer.bottom <= bottom;
    return { ok: !outside.length && fits, outside, fits };
  };
  return {
    ok: true,
    shots: [
      { name: 'chat', size: [1320, 860], script: 'checkWorkspace()' },
      { name: 'chat-small', size: [860, 600], script: 'checkWorkspace()' },
      { name: 'project', size: [1320, 860], script: "window.__exyle.newTask('project'); checkWorkspace()" },
      { name: 'project-small', size: [860, 600], script: 'checkWorkspace()' },
      { name: 'daylight', size: [1200, 790], script: "document.querySelector('#theme-picker [data-choice=light]').click(); checkWorkspace()" },
      { name: 'general', size: [1312, 1004], script: "document.querySelector('#theme-picker [data-choice=matrix]').click(); document.getElementById('open-settings').click(); document.getElementById('general-tab').click(); true" },
      { name: 'settings-small', size: [860, 600], script: "document.getElementById('agent-tab').click(); true" },
    ],
  };
})();
