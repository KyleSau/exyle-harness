// Runs inside the Electron window (run-acp-selftest.js): linked ACP agents with the stand-in agent.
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
      const before = { gemini: rowText('acp:gemini'), kiro: rowText('acp:kiro'), other: rowText('acp:other') };
      // Not checked at start: each says Connected until Check is clicked.
      const unchecked = /Work · Connected/.test(before.gemini) && /Team · Connected/.test(before.kiro) && /Mine · Connected/.test(before.other);
      for (const p of window.exyleLinked.profiles) document.querySelector(`[data-lk-check="${p.id}"]`).click();
      const checked = await until(() => window.exyleLinked.profiles.every((p) => p.status) && /Installed · Gemini CLI 1\.2\.3/.test(rowText('acp:gemini')) && /Installed/.test(rowText('acp:other')), 30000);
      document.querySelector('[data-lk-form="acp:other"]').click(); // Add agent…: its command and a name
      const form = Boolean($('linked-command')) && Boolean($('linked-name'));
      const after = { gemini: rowText('acp:gemini'), kiro: rowText('acp:kiro'), other: rowText('acp:other') };
      return { ok: names.length === 10 && unchecked && Boolean(checked) && form, names, before, after };
    },
    async geminiAsks() {
      $('settings').close();
      const options = [...$('model').querySelectorAll('optgroup option')].map((o) => o.textContent);
      X.newTask('project');
      await X.send('EDIT site.txt hello world');
      const card = await until(() => document.querySelector('.perm'));
      const title = card ? card.querySelector('.perm-title').innerText : '';
      return { ok: options.length === 3 && options.includes('Gemini · Work') && /Gemini · Work/.test(title), options, title, card: card && card.innerText, chip: $('model-chip').title };
    },
    async geminiAllowed() {
      document.querySelector('.perm [data-reply="once"]').click();
      const done = await until(() => /Wrote site\.txt/.test(threadText()) && !document.querySelector('.working:not([hidden])'));
      const who = [...document.querySelectorAll('.msg.agent[data-who]')].map((m) => m.dataset.who);
      return { ok: Boolean(done) && !document.querySelector('.perm') && /Edited (\d+ )?files?/.test(threadText()) && who.includes('Gemini · Work'), who, text: threadText().slice(0, 300) };
    },
    async kiroAnswers() {
      $('model').value = 'linked:lp_bbbbbbbbbbbb';
      $('model').dispatchEvent(new Event('change'));
      X.newTask('project');
      await X.send('hello from the window');
      const done = await until(() => /Hello from fake ACP/.test(threadText()) && !document.querySelector('.working:not([hidden])'));
      const tags = [...document.querySelectorAll('.lk-tag')].map((t) => t.textContent);
      return { ok: Boolean(done) && tags.includes('Gemini') && tags.includes('Kiro') && /Kiro CLI on this computer\. exyle does not see or bill it/.test($('model-chip').title), tags, text: threadText().slice(0, 300), chip: $('model-chip').title };
    },
  };
  try {
    await sleep(1500); // the app's own start (no exyle account here) has run
    const loaded = await until(() => window.exyleLinked.profiles.length === 3);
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
        { name: 'acp-1-settings', size: [1320, 860], script: 'window.__steps.settings()' },
        { name: 'acp-2-gemini-asks', script: 'window.__steps.geminiAsks()' },
        { name: 'acp-3-gemini-allowed', script: 'window.__steps.geminiAllowed()' },
        { name: 'acp-4-kiro', script: 'window.__steps.kiroAnswers()' },
      ],
    };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
})();
