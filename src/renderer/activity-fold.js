'use strict';
/**
 * The one line a finished answer's Activity folds into (app.js agentHtml), counted from its steps:
 * "Thought 8 s · Searched 2 sites · Read 3 pages". Only a step that finished is told in the past tense; one that
 * failed, was turned down or never finished is counted as such.
 *
 *   window.exyleFold.summary(parts) -> string        window.exyleFold.seconds(ms) -> "8 s", "1 min 15 s"
 */
(function () {
  const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const DECLINED = /^The user rejected permission\b/i;

  function seconds(ms) {
    const s = Math.max(1, Math.round(ms / 1000));
    if (s < 60) return `${s} s`;
    return s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`;
  }

  function summary(parts) {
    let thinking = false;
    let thought = 0;
    const n = { search: 0, page: 0, browser: 0, read: 0, run: 0, find: 0, app: 0, other: 0, failed: 0, declined: 0, stopped: 0 };
    const edited = new Set();
    let patches = 0;
    for (const p of parts || []) {
      if (!p || typeof p !== 'object') continue;
      if (p.type === 'reasoning') {
        // Thinking with no words is not shown in the list (app.js partHtml), so it is not counted either.
        if (!String(p.text || '').trim()) continue;
        thinking = true;
        const ms = p.time ? p.time.end - p.time.start : NaN;
        if (ms > 0) thought += ms;
        continue;
      }
      if (p.type !== 'tool') continue;
      const st = p.state || {};
      if (st.status === 'error') {
        if (DECLINED.test(String(st.error))) n.declined += 1;
        else n.failed += 1;
        continue;
      }
      if (st.status !== 'completed') {
        n.stopped += 1;
        continue;
      }
      const tool = String(p.tool || '');
      if (tool === 'search_web' || tool === 'websearch') n.search += 1;
      else if (tool === 'webfetch') n.page += 1;
      else if (tool.startsWith('web_browser_')) n.browser += 1;
      else if (tool.startsWith('computer_')) n.app += 1;
      else if (tool === 'read') n.read += 1;
      else if (tool === 'edit' || tool === 'write') {
        const file = st.input && (st.input.filePath || st.input.path);
        if (file) edited.add(String(file));
        else patches += 1;
      } else if (tool === 'apply_patch') patches += 1;
      else if (tool === 'bash') n.run += 1;
      else if (tool === 'glob' || tool === 'grep') n.find += 1;
      else n.other += 1;
    }
    const edits = edited.size + patches;
    const line = [
      thinking && (thought ? `Thought ${seconds(thought)}` : 'Thought'),
      n.search && `Searched ${count(n.search, 'site', 'sites')}`,
      n.page && `Read ${count(n.page, 'page', 'pages')}`,
      n.browser && count(n.browser, 'browser step', 'browser steps'),
      n.read && `Read ${count(n.read, 'file', 'files')}`,
      edits && `Edited ${count(edits, 'file', 'files')}`,
      n.run && `Ran ${count(n.run, 'command', 'commands')}`,
      n.find && count(n.find, 'file search', 'file searches'),
      n.app && count(n.app, 'app step', 'app steps'),
      n.other && count(n.other, 'other step', 'other steps'),
      n.failed && `${n.failed} failed`,
      n.declined && `${n.declined} declined`,
      n.stopped && `${n.stopped} stopped`,
    ].filter(Boolean);
    return line.join(' · ') || 'Activity';
  }

  window.exyleFold = { summary, seconds };
})();
