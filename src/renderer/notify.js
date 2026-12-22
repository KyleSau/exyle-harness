'use strict';
/*
 * Settings > General (main/desk-extras.js): a notice when a task finishes or needs the person's OK, shown by main only
 * while Exyle is not in front, and the chime played here when one was shown. The chime is made with Web Audio, so
 * there is no sound file. Also the Sound choice in General (#chime) and its Play button.
 */
(function () {
  const api = window.exyle;
  if (!api || !api.notify) return;
  const $ = (id) => document.getElementById(id);
  let ctx = null;

  /** 'default': two rising notes; 'soft': one quiet note; 'off': nothing. */
  function play(kind) {
    if (kind === 'off') return;
    try {
      ctx = ctx || new AudioContext();
      const t = ctx.currentTime + 0.02;
      const notes = kind === 'soft' ? [[660, 0, 0.4, 0.045]] : [[784, 0, 0.2, 0.08], [1047, 0.12, 0.36, 0.08]];
      for (const [freq, at, len, vol] of notes) {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = 'sine';
        o.frequency.value = freq;
        g.gain.setValueAtTime(0, t + at);
        g.gain.linearRampToValueAtTime(vol, t + at + 0.015);
        g.gain.exponentialRampToValueAtTime(0.0001, t + at + len);
        o.connect(g).connect(ctx.destination);
        o.start(t + at);
        o.stop(t + at + len + 0.05);
      }
    } catch {}
  }

  /** o: { kind: 'done' | 'error' | 'ask', sessionId, title, detail }. The chime sounds only when main showed a notice. */
  async function fire(o, chime) {
    try {
      if (await api.notify(o)) play(chime || 'default');
    } catch {}
  }

  let choice = 'default';
  function setChoice(v) {
    choice = ['default', 'soft', 'off'].includes(v) ? v : 'default';
    for (const b of document.querySelectorAll('#chime .seg-btn')) b.setAttribute('aria-checked', String(b.dataset.chime === choice));
    if ($('chime-try')) $('chime-try').disabled = choice === 'off';
  }
  if ($('chime')) {
    $('chime').addEventListener('click', (e) => {
      const b = e.target.closest('[data-chime]');
      if (b) setChoice(b.dataset.chime);
    });
    $('chime-try').addEventListener('click', () => play(choice));
  }

  window.exyleNotify = { fire, play, setChoice, choice: () => choice };
})();
