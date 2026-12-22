'use strict';
/**
 * The hidden dictation window's page (main/dictation.js): passes the app's requests to the speech model's worker
 * (dictation-worker.js) and its answers back. The worker reports how many threads it got: several only when this
 * page is cross-origin isolated, which its address (exyle-dictation://app) is.
 */
(function () {
  const worker = new Worker('dictation-worker.js', { type: 'module' });
  worker.onmessage = (e) => {
    const m = e.data || {};
    if (m.type === 'progress') return; // the model's files are already on this computer
    window.dictationHost.reply(m);
  };
  worker.onerror = (e) => {
    window.dictationHost.reply({ type: 'error', id: null, message: (e && e.message) || 'The speech model stopped.' });
  };
  window.dictationHost.onRequest((req) => {
    if (req && req.audio && req.audio.buffer) worker.postMessage(req, [req.audio.buffer]);
    else worker.postMessage(req);
  });
})();
