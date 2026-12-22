// Runs inside the Electron window (run-linked-selftest.js): linked accounts with stand-in CLIs.
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (id) => document.getElementById(id);
  const X = window.__exyle;
  const until = async (fn, ms = 10000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await sleep(50);
    }
    return null;
  };
  const threadText = () => $('thread').innerText;
  window.__steps = {
    async settings() {
      $('open-settings').click();
      await sleep(300);
      $('account-tab').click(); // coding agents are under Account
      $('linked-box').scrollIntoView({ block: 'start' });
      const rowText = (key) => {
        const r = document.querySelector(`.agent-row[data-agent="${key}"]`);
        return r ? r.innerText.replace(/\s+/g, ' ').trim() : '';
      };
      const names = [...document.querySelectorAll('.agent-row strong')].map((s) => s.textContent);
      const before = { claude: rowText('claude-code'), codex: rowText('codex') };
      // Not checked at start: each says Connected until Check is clicked.
      const unchecked = /Work · Connected/.test(before.claude) && /Plus · Connected/.test(before.codex);
      for (const id of ['lp_aaaaaaaaaaaa', 'lp_bbbbbbbbbbbb']) document.querySelector(`[data-lk-check="${id}"]`).click();
      const checked = await until(() => window.exyleLinked.profiles.every((p) => p.status) && /Signed in/.test(rowText('claude-code')) && /Signed in/.test(rowText('codex')));
      // Connect is the way in: OpenCode (the stand-in agent here) is linked on this computer's sign-in and checked once.
      document.querySelector('[data-lk-connect="acp:opencode"]').click();
      const connected = await until(() => window.exyleLinked.profiles.length === 3 && window.exyleLinked.profiles.every((p) => p.status) && /Installed/.test(rowText('acp:opencode')));
      const after = { claude: rowText('claude-code'), codex: rowText('codex'), opencode: rowText('acp:opencode') };
      const order = names.join(' | ') === 'Claude Code | Codex | OpenCode | Grok Build | Gemini CLI | Qwen Code | Goose | Kiro CLI | Antigravity CLI | Other agent (ACP)';
      return { ok: order && unchecked && Boolean(checked) && Boolean(connected) && /Disconnect/.test(after.opencode), names, before, after };
    },
    async disconnect() {
      window.confirm = () => true; // "Disconnect OpenCode? Its own sign-in on this computer stays as it is."
      const p = window.exyleLinked.profiles.find((x) => x.vendor === 'acp');
      document.querySelector(`[data-lk-disconnect="${p.id}"]`).click();
      const gone = await until(() => window.exyleLinked.profiles.length === 2 && document.querySelector('[data-lk-connect="acp:opencode"]'));
      return { ok: Boolean(gone), rows: [...document.querySelectorAll('.agent-row')].slice(0, 4).map((r) => r.innerText.replace(/\s+/g, ' ').trim()) };
    },
    async claudeAsks() {
      $('settings').close();
      const options = [...$('model').querySelectorAll('optgroup option')].map((o) => o.textContent);
      X.newTask('project');
      await X.send('BASH: check the site builds');
      const card = await until(() => document.querySelector('.perm'));
      const title = card ? card.querySelector('.perm-title').innerText : '';
      return { ok: options.length === 2 && /Claude · Work wants to run a command/.test(title) && /echo hi/.test(card.innerText), options, title, chip: $('model-chip').title };
    },
    async claudeAllowed() {
      document.querySelector('.perm [data-reply="once"]').click();
      const done = await until(() => /Ran it\./.test(threadText()) && !document.querySelector('.working:not([hidden])'));
      return { ok: Boolean(done) && !document.querySelector('.perm') && /Ran (\d+ )?commands?/.test(threadText()), text: threadText().slice(0, 300) };
    },
    async codexAnswers() {
      $('model').value = 'linked:lp_bbbbbbbbbbbb';
      $('model').dispatchEvent(new Event('change'));
      X.newTask('project');
      await X.send('hello from the window');
      const done = await until(() => /Hello from fake Codex/.test(threadText()) && !document.querySelector('.working:not([hidden])'));
      const tags = [...document.querySelectorAll('.lk-tag')].map((t) => t.textContent);
      return { ok: Boolean(done) && tags.includes('Claude') && tags.includes('ChatGPT') && /exyle does not see or bill it/.test($('model-chip').title), tags, text: threadText().slice(0, 200), chip: $('model-chip').title };
    },
  };
  try {
    await sleep(1500); // the app's own start (no exyle account here) has run
    const loaded = await until(() => window.exyleLinked.profiles.length === 2);
    await sleep(1500); // time enough for a check at start to have answered: there must be none
    const quiet = window.exyleLinked.profiles.every((p) => p.status === null);
    const quietUntil = Date.now();
    // No exyle account in this test: the message box is shown as if the agent were ready. Linked tasks do not use it.
    X.state.engine = { status: 'ready', error: '' };
    X.renderEngine();
    X.renderModel();
    return {
      ok: Boolean(loaded) && quiet,
      quiet,
      quietUntil,
      profiles: window.exyleLinked.profiles.map((p) => [p.label, p.status && p.status.signedIn, p.status && p.status.version]),
      shots: [
        { name: 'linked-1-settings', size: [1320, 860], script: 'window.__steps.settings()' },
        { name: 'linked-1b-disconnect', script: 'window.__steps.disconnect()' },
        { name: 'linked-2-claude-asks', script: 'window.__steps.claudeAsks()' },
        { name: 'linked-3-claude-allowed', script: 'window.__steps.claudeAllowed()' },
        { name: 'linked-4-codex', script: 'window.__steps.codexAnswers()' },
      ],
    };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
})();
