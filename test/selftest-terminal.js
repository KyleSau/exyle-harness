// Runs inside the exyle window (EXYLE_SELFTEST) for run-terminal-selftest.js: the terminal drawer, on the engine's
// own shells. Typed into the shells: echo, and exit. The clipboard is a stand-in (window.exyleTerminal.clip).
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms, what) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = await fn();
      if (v) return v;
      await sleep(200);
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  const $ = (id) => document.getElementById(id);
  const x = window.__exyle;
  const api = window.exyle;
  const T = window.exyleTerminal;
  const steps = [];
  const violations = [];
  document.addEventListener('securitypolicyviolation', (e) => violations.push(`${e.violatedDirective} ${e.blockedURI || ''} ${e.sample || ''}`.trim()));
  const shot = async (name) => {
    for (let i = 0; i < 4; i++) {
      await sleep(500);
      try {
        return await api.testShot(name);
      } catch {}
    }
    steps.push(`no picture: ${name}`);
    return false;
  };
  /** The terminal's lines, scrollback included, as text. */
  const lines = (tab) => {
    const b = tab.term.buffer.active;
    const all = [];
    for (let i = 0; i < b.length; i++) all.push(b.getLine(i).translateToString(true));
    return all;
  };
  const has = (tab, text) => lines(tab).some((l) => l.trim() === text);
  const prompts = (tab) => lines(tab).filter((l) => /^PS .+>/.test(l)).length;
  const key = (target, init, keyCode) => {
    const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    if (keyCode) Object.defineProperty(e, 'keyCode', { get: () => keyCode });
    target.dispatchEvent(e);
    return e;
  };
  const ctrlBackquote = (shift) => key(document.body, { key: shift ? '~' : '`', code: 'Backquote', ctrlKey: true, shiftKey: Boolean(shift) });
  const run = async (tab, command, expect, what) => {
    tab.term.input(`${command}\r`);
    return until(() => (typeof expect === 'function' ? expect() : has(tab, expect)), 30000, what || expect);
  };
  const myText = () => [$('term-toggle'), $('term-drawer')].map((n) => `${n.innerText} ${[...n.querySelectorAll('[title],[aria-label]')].map((m) => `${m.title} ${m.getAttribute('aria-label') || ''}`).join(' ')} ${n.title || ''}`).join(' ');

  try {
    if (!T) throw new Error('terminal.js did not install (no window.exyleTerminal)');
    await until(() => !$('trust').hidden || x.state.engine.status === 'ready', 60000, 'the trust question or the agent');
    if (!$('trust').hidden) {
      steps.push('trust asked');
      $('trust-yes').click();
    }
    await until(() => x.state.engine.status === 'ready', 90000, 'the agent');
    steps.push(`page visibility: ${document.visibilityState}`);

    // The button: in the title bar, with its name showing.
    const btn = $('term-toggle');
    if (!btn || !btn.closest('.titlebar .tb-actions')) throw new Error('no Terminal button in the title bar');
    const r = btn.getBoundingClientRect();
    if (!(r.width > 40 && r.height > 20)) throw new Error(`the Terminal button is ${r.width}x${r.height}`);
    if (btn.title !== 'Terminal (Ctrl+`)' || btn.innerText.trim() !== 'Terminal') throw new Error(`button: "${btn.innerText}" "${btn.title}"`);
    steps.push(`button "${btn.innerText.trim()}" ${Math.round(r.width)}x${Math.round(r.height)} at x=${Math.round(r.left)} of ${innerWidth}, before #${btn.nextElementSibling && btn.nextElementSibling.id}`);
    await shot('1-button');

    // Ctrl+` opens the drawer with PowerShell in the project folder.
    ctrlBackquote(false);
    await until(() => T.isOpen() && T.tabs().length === 1 && T.tabs()[0].term, 15000, 'the drawer and its terminal');
    const one = T.tabs()[0];
    await until(() => one.state === 'live' && prompts(one) >= 1, 60000, 'the PowerShell prompt');
    steps.push(`tab 1: ${one.label} in ${one.folder}, ${one.term.cols}x${one.term.rows}, drawer ${T.height()} px`);
    if (one.label !== 'PowerShell' || one.folder !== 'project' || one.cwd !== x.state.settings.workspace) throw new Error(`tab 1 is ${one.label} in ${one.cwd}`);
    if (document.activeElement !== one.term.textarea) steps.push('note: the terminal did not take focus in this unfocused window');

    await run(one, 'echo exyle-term-ok', 'exyle-term-ok');
    steps.push('echo exyle-term-ok printed');
    await run(one, 'echo "key=[$env:EXYLE_KEY]" "pw=[$env:OPENCODE_SERVER_PASSWORD]" "agent=[$env:AGENT]" "term=[$env:TERM]" "here=[$(Split-Path -Leaf (Get-Location))]"', 'here=[project]');
    for (const want of ['key=[]', 'pw=[]', 'agent=[]', 'term=[xterm-256color]']) if (!has(one, want)) throw new Error(`the shell's environment: no line ${want}`);
    steps.push('environment: no engine key or password, TERM=xterm-256color, in the project folder');

    // Ctrl+C and Escape go to the shell; Escape there leaves the side panel open. The side panel (the system monitor)
    // opens by itself on a first start in a wide window, so it is opened here only if it is not open already.
    if (!x.state.panelOpen) $('toggle-panel').click();
    await until(() => x.state.panelOpen, 3000, 'the side panel');
    one.term.focus();
    const sent = [];
    const spy = one.term.onData((d) => sent.push(d));
    const escEvent = key(one.term.textarea, { key: 'Escape', code: 'Escape' }, 27);
    key(one.term.textarea, { key: 'c', code: 'KeyC', ctrlKey: true }, 67);
    spy.dispose();
    if (!sent.includes('\x1b')) throw new Error(`Escape did not reach the shell: ${JSON.stringify(sent)}`);
    if (!sent.includes('\x03')) throw new Error(`Ctrl+C did not reach the shell: ${JSON.stringify(sent)}`);
    await sleep(300);
    if (!x.state.panelOpen) throw new Error('Escape in the terminal closed the side panel');
    steps.push(`Ctrl+C and Escape went to the shell (Escape handled there: ${escEvent.defaultPrevented})`);
    $('toggle-panel').click();
    await until(() => !x.state.panelOpen, 3000, 'the side panel to close');

    // Copy and paste, through a stand-in clipboard: Ctrl+Shift+C / Ctrl+Shift+V, then a right-click each way.
    const copied = [];
    const pasted = [];
    T.clip = {
      copy: async (text) => copied.push(text),
      paste: async (tab) => {
        pasted.push(tab.label);
        tab.term.paste('echo exyle-paste-ok\r');
      },
    };
    one.term.selectAll();
    key(one.term.textarea, { key: 'C', code: 'KeyC', ctrlKey: true, shiftKey: true }, 67);
    if (copied.length !== 1 || !copied[0].includes('exyle-term-ok')) throw new Error(`Ctrl+Shift+C copied ${JSON.stringify(copied)}`);
    one.term.clearSelection();
    key(one.term.textarea, { key: 'V', code: 'KeyV', ctrlKey: true, shiftKey: true }, 86);
    await until(() => has(one, 'exyle-paste-ok'), 30000, 'the pasted echo');
    const at = lines(one).findIndex((l) => l.trim() === 'exyle-term-ok');
    one.term.select(0, at, 13);
    const box = one.term.element.getBoundingClientRect();
    const rightClick = () => one.term.element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: box.left + 40, clientY: box.top + 20 }));
    rightClick();
    if (copied.length !== 2 || copied[1] !== 'exyle-term-ok' || one.term.hasSelection()) throw new Error(`a right-click on a selection: ${JSON.stringify(copied)}`);
    rightClick();
    await until(() => lines(one).filter((l) => l.trim() === 'exyle-paste-ok').length === 2, 30000, 'the second paste');
    steps.push(`copy (Ctrl+Shift+C, right-click) and paste (Ctrl+Shift+V, right-click): ${copied.length} copies, ${pasted.length} pastes`);

    // The top edge: dragged up 120 pixels, the terminal gets more rows and the shell learns its new size.
    const h0 = T.height();
    const rows0 = one.term.rows;
    const grip = document.querySelector('.term-grip');
    const g = grip.getBoundingClientRect();
    const pointer = (type, y) => grip.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerId: 7, isPrimary: true, clientX: g.left + 200, clientY: y }));
    pointer('pointerdown', g.top + 4);
    pointer('pointermove', g.top + 4 - 60);
    pointer('pointermove', g.top + 4 - 120);
    pointer('pointerup', g.top + 4 - 120);
    await until(() => T.height() === h0 + 120 && one.term.rows > rows0, 5000, `a taller terminal (was ${h0} px, ${rows0} rows; now ${T.height()} px, ${one.term.rows} rows)`);
    if (Number(localStorage.getItem('exyle.term.height')) !== T.height()) throw new Error('the height was not kept');
    await sleep(400);
    const size = `size=${one.term.cols}x${one.term.rows}`;
    await run(one, 'echo "size=$($Host.UI.RawUI.WindowSize.Width)x$($Host.UI.RawUI.WindowSize.Height)"', size, `the shell to see ${size}`);
    steps.push(`resized: ${h0} -> ${T.height()} px, ${rows0} -> ${one.term.rows} rows; the shell says ${size}`);

    // A second tab with "+".
    document.querySelector('.term-new').click();
    await until(() => T.tabs().length === 2 && T.tabs()[1].term, 15000, 'a second tab');
    const two = T.tabs()[1];
    await until(() => two.state === 'live' && prompts(two) >= 1, 60000, 'the second prompt');
    await run(two, 'echo exyle-tab-two', 'exyle-tab-two');
    if (T.active() !== two || !one.pane.hidden || two.pane.hidden) throw new Error('the new tab is not the one showing');
    const names = [...document.querySelectorAll('.term-tab-btn')].map((b) => b.innerText.replace(/\s+/g, ' ').trim());
    steps.push(`tabs: ${names.join(' | ')}`);
    if (names.length !== 2 || names.some((n) => n !== 'PowerShell project')) throw new Error(`tab names: ${names}`);
    await shot('2-two-tabs');

    // Ctrl+Shift+` opens a third: the colors, the cursor and a selection, in the dark, light and Matrix themes.
    ctrlBackquote(true);
    await until(() => T.tabs().length === 3 && T.tabs()[2].term, 15000, 'a third tab');
    const three = T.tabs()[2];
    await until(() => three.state === 'live' && prompts(three) >= 1, 60000, 'the third prompt');
    const E = '\x1b[';
    const ansi = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
    const palette = [
      '',
      ansi.map((n, i) => `${E}${30 + i}m${n}${E}0m`).join(' '),
      ansi.map((n, i) => `${E}${90 + i}m${n}${E}0m`).join(' '),
      `${ansi.map((n, i) => `${E}${40 + i}m   ${E}0m`).join('')} ${ansi.map((n, i) => `${E}${100 + i}m   ${E}0m`).join('')}`,
      `${Array.from({ length: 48 }, (_, i) => `${E}48;2;${Math.round((255 * i) / 47)};${Math.round(90 + (120 * i) / 47)};${255 - Math.round((255 * i) / 47)}m ${E}0m`).join('')} ${E}38;2;255;140;60mtruecolor text${E}0m`,
      `${E}1mbold${E}0m ${E}3mitalic${E}0m ${E}4munderline${E}0m ${E}2mdim${E}0m ${E}7minverse${E}0m ${E}9mstrike${E}0m`,
      '',
    ].join('\r\n');
    three.term.write(palette);
    await sleep(300);
    const row = lines(three).findIndex((l) => l.startsWith('black red green'));
    three.term.select(6, row + 1, 22);
    three.term.options.cursorInactiveStyle = 'block'; // the window never has focus here; show the cursor as it looks in use
    const tStyle = (sel) => three.term.element.querySelector(sel);
    await until(() => tStyle('.xterm-rows .xterm-fg-1'), 5000, 'a red cell');
    const css = (el, prop) => getComputedStyle(el)[prop];
    const checks = {
      redCell: css(tStyle('.xterm-rows .xterm-fg-1'), 'color'),
      rowsColor: css(tStyle('.xterm-rows'), 'color'),
      truecolorCells: three.term.element.querySelectorAll('.xterm-rows span[style*="background-color"]').length,
      styleElements: document.querySelectorAll('style').length,
      adoptedSheets: document.adoptedStyleSheets.length,
      cursor: Boolean(tStyle('.xterm-cursor')),
      selection: three.term.getSelection(),
      edge: css(three.term.element, 'backgroundColor'),
      viewport: css(tStyle('.xterm-viewport'), 'backgroundColor'),
    };
    // A new data folder starts in the redesign's Matrix theme: the terminal takes its variables.
    steps.push(`matrix: ${JSON.stringify(checks)}`);
    if (checks.redCell !== 'rgb(255, 146, 149)') throw new Error(`ANSI red is ${checks.redCell}, not the theme's --bad`);
    if (checks.rowsColor !== 'rgb(241, 244, 243)') throw new Error(`the text is ${checks.rowsColor}, not the theme's --text`);
    if (checks.truecolorCells < 40) throw new Error(`only ${checks.truecolorCells} 24-bit cells got their color`);
    if (checks.styleElements !== 0) throw new Error(`${checks.styleElements} <style> elements in the page`);
    if (checks.adoptedSheets < 9) throw new Error(`${checks.adoptedSheets} constructed sheets for three terminals`);
    if (!checks.cursor) throw new Error('no cursor');
    if (checks.selection !== 'red green yellow blue ') throw new Error(`the selection is "${checks.selection}"`);
    if (checks.edge !== 'rgb(8, 10, 11)' || checks.viewport !== 'rgba(0, 0, 0, 0)') throw new Error(`the terminal's edge is ${checks.edge} under ${checks.viewport}`);
    await shot('3-colors-matrix');

    // The other four themes, picked in the title bar's theme menu: the terminal and its button follow each one.
    const pick = (t) => document.querySelector(`#theme-picker [data-choice="${t}"]`).click();
    const BACKGROUNDS = { light: '#f7f9f8', graphite: '#1a1a1b', ion: '#0a111d', ember: '#181412', matrix: '#080a0b' };
    for (const t of ['light', 'graphite', 'ion', 'ember']) {
      pick(t);
      await until(() => document.documentElement.dataset.theme === t && three.term.options.theme.background === BACKGROUNDS[t], 5000, `the ${t} colors`);
      await sleep(300);
      const red = css(tStyle('.xterm-rows .xterm-fg-1') || tStyle('.xterm-rows span'), 'color');
      const b = $('term-toggle');
      steps.push(`${t}: background ${three.term.options.theme.background}, red ${three.term.options.theme.red} (a red cell shows ${red}); button ${getComputedStyle(b).color} on ${getComputedStyle(b).backgroundColor}`);
      await shot(`4-colors-${t}`);
    }
    pick('matrix');
    await until(() => three.term.options.theme.background === '#080a0b', 5000, 'the Matrix colors again');

    // exit closes the tab by itself.
    three.term.options.cursorInactiveStyle = 'outline';
    three.term.input('exit\r');
    await until(() => T.tabs().length === 2 && !T.tabs().includes(three), 30000, 'the tab to close after exit');
    steps.push('exit closed its tab');

    // Ctrl+` from the terminal hides the drawer; the terminals keep running; Ctrl+` brings them back.
    $('input').focus();
    ctrlBackquote(false); // from elsewhere in the window: to the terminal first
    const tookFocus = document.activeElement === two.term.textarea;
    if (T.isOpen() && tookFocus) ctrlBackquote(false); // from the terminal: hides
    else if (!tookFocus) steps.push('note: focus does not move in this unfocused window; hid it with its button');
    if (!tookFocus) document.querySelector('.term-hide').click();
    await until(() => !T.isOpen(), 3000, 'the drawer to hide');
    if (T.tabs().length !== 2) throw new Error('hiding closed terminals');
    ctrlBackquote(false);
    await until(() => T.isOpen() && T.active() === two, 3000, 'the drawer back with its tabs');
    steps.push('Ctrl+` hid and showed the drawer; its terminals kept running');

    // The engine restarts: its shells end, the tabs say so, and Enter starts a new shell in the same folder.
    const before = prompts(one);
    await api.restartEngine();
    await until(() => T.tabs().every((t) => t.state === 'ended' || t.state === 'waiting'), 60000, 'the shells to end with the engine');
    if (!lines(one).some((l) => /ended when the agent engine stopped/.test(l))) throw new Error('the tab does not say why its shell ended');
    await until(() => x.state.engine.status === 'ready', 120000, 'the agent again');
    one.btn.click();
    one.term.input('\r');
    await until(() => one.state === 'live' && prompts(one) > before, 60000, 'a new shell in tab 1');
    await run(one, 'echo exyle-again-ok', 'exyle-again-ok');
    if (!has(one, 'exyle-term-ok')) throw new Error('the old output was lost');
    if (one.cwd !== x.state.settings.workspace) throw new Error(`the new shell is in ${one.cwd}`);
    two.term.input('\r');
    await until(() => two.state === 'live', 60000, 'a new shell in tab 2');
    steps.push('after an engine restart: both tabs said so, Enter started new shells, the old output stayed');
    T.tabs()[0].btn.click();
    await shot('6-restarted');

    // The menu: a new terminal per shell, "Open in system terminal" (here it only reports what it would open), Clear.
    document.querySelector('.term-more').click();
    await until(() => !document.querySelector('.term-menu').hidden, 3000, 'the menu');
    const items = [...document.querySelectorAll('.term-menu button')].map((b) => b.textContent);
    steps.push(`menu: ${items.join(' | ')}`);
    if (!items.includes('Open in system terminal') || !items.includes('New PowerShell')) throw new Error(`menu: ${items}`);
    await shot('7-menu');
    [...document.querySelectorAll('.term-menu button')].find((b) => b.textContent === 'Open in system terminal').click();
    await until(() => T.lastSystem, 5000, 'what the system terminal would be');
    const plan = T.lastSystem;
    if (!plan.test || plan.plan.cwd !== one.cwd) throw new Error(`system terminal: ${JSON.stringify(plan)}`);
    steps.push(`system terminal (not opened): ${plan.app}: ${plan.plan.command} ${plan.plan.args.map((a) => JSON.stringify(a)).join(' ')} in the tab's folder`);

    // While the window drives another computer, terminals are local: the button says so and stays shut.
    $('app').classList.add('on-other');
    await sleep(100);
    const b2 = $('term-toggle');
    if (T.isOpen()) throw new Error('the drawer stayed open while driving another computer');
    if (b2.getAttribute('aria-disabled') !== 'true' || !/Terminals are local/.test(b2.title)) throw new Error(`button while away: ${b2.title}`);
    ctrlBackquote(false);
    await sleep(200);
    if (T.isOpen()) throw new Error('Ctrl+` opened the drawer while driving another computer');
    const awayTitle = b2.title;
    $('app').classList.remove('on-other');
    await until(() => T.isOpen() && b2.getAttribute('aria-disabled') === 'false', 3000, 'the drawer back on this computer');
    steps.push(`driving another computer: button "${awayTitle}", drawer hidden; back again afterwards`);

    if (/credit/i.test(myText())) throw new Error('the terminal shows the word credit');

    // Both closed with their x: the drawer goes, and the engine lists no terminal.
    for (const t of T.tabs()) t.tabEl.querySelector('.term-tab-close').click();
    await until(() => !T.isOpen() && T.tabs().length === 0, 5000, 'the drawer to go with its last tab');
    const left = await until(async () => {
      const l = await api.term.list();
      return l.length === 0 ? 'none' : null;
    }, 15000, 'the engine to list no terminal');
    steps.push(`GET /pty after closing: ${left}`);
    if (document.adoptedStyleSheets.length !== 0) throw new Error(`${document.adoptedStyleSheets.length} style sheets left after the terminals closed`);
    if (violations.length) throw new Error(`CSP violations: ${violations.join('; ')}`);
    steps.push('no CSP violations');

    // Pictures of the drawer in the redesign, under a task's message box: Matrix and Daylight, at two window sizes.
    await T.open();
    await until(() => T.tabs().length === 1 && T.tabs()[0].state === 'live' && prompts(T.tabs()[0]) >= 1, 60000, 'a terminal for the pictures');
    await run(T.tabs()[0], 'echo exyle-drawer-picture', 'exyle-drawer-picture');
    const look = (theme) => `(async () => {
      document.querySelector('#theme-picker [data-choice="${theme}"]').click();
      await new Promise((r) => setTimeout(r, 400));
      const d = document.getElementById('term-drawer').getBoundingClientRect();
      const c = document.getElementById('composer').getBoundingClientRect();
      const m = document.getElementById('main').getBoundingClientRect();
      return { theme: document.documentElement.dataset.theme, drawer: [Math.round(d.top), Math.round(d.height)], composerBottom: Math.round(c.bottom), mainBottom: Math.round(m.bottom), ok: c.bottom <= d.top && Math.round(d.bottom) <= Math.round(m.bottom) };
    })()`;
    const shots = [];
    for (const size of [[1280, 800], [960, 640]]) for (const theme of ['matrix', 'light']) shots.push({ name: `drawer-${theme}-${size[0]}x${size[1]}`, size, script: look(theme), wait: 600 });
    return { ok: true, steps, shots };
  } catch (e) {
    await shot('fail');
    return { ok: false, error: String((e && e.message) || e), steps, violations, status: x && x.state.engine };
  }
})();
