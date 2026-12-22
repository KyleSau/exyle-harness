// Runs in the off-screen Electron window. The runner creates a local saved task and edits the
// sample project after the second dialog opens. Use the same buttons and IPC as a normal restore.
(async () => {
  const $ = id => document.getElementById(id);
  const x = window.__exyle;
  const api = window.exyle;
  const sid = 'ses_lkcheckpoint';
  const steps = [];
  const until = async (check, label) => {
    const end = Date.now() + 10000;
    while (Date.now() < end) {
      if (await check()) return;
      await new Promise(r => setTimeout(r, 80));
    }
    throw new Error(label + ' failed. ' + $('composer-error').textContent);
  };
  const open = async action => {
    const button = () => document.querySelector('#thread button[data-' + action + ']:enabled');
    await until(button, action + ' button');
    button().click();
    await until(() => $('restore-box').open, action + ' dialog');
    if (document.activeElement !== $('restore-cancel')) throw new Error('Cancel must be focused.');
    await new Promise(resolve => setTimeout(resolve, 350)); // let the dialog finish opening for the screenshots
    return [...$('restore-files').querySelectorAll('li')].map(row => row.firstChild.textContent + ' ' + row.lastChild.textContent);
  };
  try {
    await until(() => x.state.settings.workspace && x.state.engine.status === 'needs-key', 'startup');
    // The saved task is local. Render it without starting an engine or signing in.
    x.state.engine = { status: 'ready', error: '' };
    x.renderEngine();
    const info = await api.engine('GET', '/session/' + sid, undefined, 'project');
    x.state.sessions = [{ ...info, _where: 'project' }];
    await x.openSession(sid);
    const rows = await open('undo');
    if (rows.join('|') !== 'Modify notes.txt|Add removed.txt|Delete unrelated & personal.txt' ||
        !$('restore-folder').textContent.endsWith('sample-project') || $('restore-warning').hidden) throw new Error('Incorrect folder preview.');
    steps.push('whole folder');
    await api.testShot('restore-preview');
    $('restore-cancel').click();
    await until(() => !$('restore-box').open, 'cancel');
    if ((await open('undo')).join('|') !== rows.join('|')) throw new Error('Cancel changed the project.');
    steps.push('cancel');
    await api.testShot('restore-stale-' + info.time.created);
    const files = async () => (await api.turnChanges(sid, [{ id: 'msg_user', created: info.time.created }])).msg_user;
    await until(async () => (await files())?.includes('another-edit.txt'), 'external edit');
    $('restore-apply').click();
    await until(() => /changed.*preview again/i.test($('composer-error').textContent), 'stale rejection');
    if (document.querySelector('[data-redo]')) throw new Error('Stale restore advanced the session.');
    steps.push('stale preview rejected');
    if (!(await open('undo')).includes('Delete another-edit.txt')) throw new Error('New file missing from refreshed preview.');
    $('restore-apply').click();
    const redo = await open('redo');
    if (!$('composer-error').hidden) throw new Error('A stale warning remained after successful Undo.');
    if (!redo.includes('Add another-edit.txt') || !redo.includes('Delete removed.txt')) throw new Error('Incorrect redo preview.');
    steps.push('undo');
    await api.testShot('restore-redo');
    $('restore-apply').click();
    await until(() => document.querySelector('#thread [data-undo]') && !document.querySelector('#thread [data-redo]'), 'redo');
    steps.push('redo');
    return { ok: true, steps };
  } catch (error) {
    return { ok: false, error: error.message, steps };
  }
})();
