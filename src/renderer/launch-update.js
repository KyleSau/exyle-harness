'use strict';
/** The launch screen (src/main/launch-update.js): shows the updater's state while the new version comes in. */
(function () {
  const api = window.launch;
  const $ = (id) => document.getElementById(id);

  function render(s) {
    const version = s.version ? `Exyle ${s.version}` : 'the new version';
    const pct = Math.max(0, Math.min(100, Math.round(s.percent || 0)));
    let line = `Getting ${version}`;
    let busy = true;
    let showPct = false;
    let error = false;
    if (s.status === 'downloading') {
      line = `Downloading ${version}`;
      busy = pct === 0;
      showPct = pct > 0;
    } else if (s.status === 'ready' || s.status === 'installing') {
      line = `Installing ${version}`;
      busy = true;
    } else if (s.status === 'error') {
      line = s.error || 'The update did not work this time.';
      busy = false;
      error = true;
    }
    $('line').textContent = line;
    $('line').classList.toggle('error', error);
    $('title').textContent = error ? 'Exyle could not update' : 'Exyle is updating';
    $('note').textContent = error ? 'You can try again, or open this version and update later.' : 'Exyle opens again by itself when it is done.';
    $('pct').textContent = showPct ? `${pct}%` : s.status === 'ready' || s.status === 'installing' ? '100%' : '…';
    $('fill').style.width = `${showPct ? pct : 0}%`;
    $('bar').classList.toggle('busy', busy);
    $('bar').setAttribute('aria-valuenow', String(showPct ? pct : 0));
    $('progress').style.visibility = error ? 'hidden' : '';
    $('retry').hidden = !error;
    $('open').hidden = !(error || s.stalled);
  }

  $('retry').addEventListener('click', () => {
    render({ status: 'downloading', percent: 0, version: '' });
    api.retry().catch(() => {});
  });
  $('open').addEventListener('click', () => api.open());
  $('quit').addEventListener('click', () => api.quit());
  api.onState(render);
  api.get().then(render, () => {});
})();
