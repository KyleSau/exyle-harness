'use strict';
/**
 * A voice call inside the conversation, as ChatGPT and Claude show one: each spoken turn is an ordinary message in
 * the thread. voice-panel.js makes the turns during a call, app.js keeps them per chat (state.voice, saved by
 * main/voice-log.js) and draws them with the chat's messages. This file is the pure part, with no DOM:
 *
 *   timeline(messages, turns)  the engine's messages and a chat's call turns, in the order they happened
 *   html(run, { esc, figure, icon })
 *                              the HTML of turns that follow each other: the person's words each a bubble, Exa's
 *                              lines and pictures together in one answer, and a call's own small line ("Call with
 *                              Exa 2:13"). Every element is keyed (data-key="voice-<id>", a picture by its
 *                              data-media), so the thread's patching keeps the same nodes from one update to the next
 *   upsert(list, turn)         the list with the turn added in time order, or put in place of the one with its id;
 *                              { id, remove: true } takes one out
 *   merge(saved, mine)         turns read back from the voice log joined with the ones this window holds (its own win)
 *   clock(seconds)             m:ss
 *
 * A turn: { id, call, kind: 'call' | 'you' | 'exa' | 'media', at, text?, media?, seconds?, live?, video? }. A live
 * turn is still being said (or a picture is still being made): it is shown, not saved, and the final one replaces it.
 */
(function () {
  const clock = (n) => {
    const s = Math.max(0, Math.floor(Number(n) || 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  const created = (m) => (m && m.info && m.info.time && m.info.time.created) || 0;

  function timeline(messages, turns) {
    const items = (messages || []).map((m) => ({ at: created(m), m }));
    for (const t of turns || []) items.push({ at: Number(t.at) || 0, t });
    // A stable sort: what happened at the same moment keeps this order (messages, then turns, each in their order).
    return items.sort((a, b) => a.at - b.at);
  }

  function upsert(list, turn) {
    const out = (list || []).slice();
    const i = out.findIndex((t) => t.id === turn.id);
    if (turn.remove) {
      if (i >= 0) out.splice(i, 1);
      return out;
    }
    if (i >= 0) {
      out[i] = turn;
      return out;
    }
    let j = out.length;
    while (j > 0 && (Number(out[j - 1].at) || 0) > (Number(turn.at) || 0)) j--;
    out.splice(j, 0, turn);
    return out;
  }

  function merge(saved, mine) {
    let out = (saved || []).filter((t) => !(mine || []).some((m) => m.id === t.id));
    for (const t of mine || []) out = upsert(out, t);
    return out;
  }

  function html(run, { esc, figure, icon = '' }) {
    const out = [];
    let answer = null; // Exa's lines and pictures in a row: one answer, keyed by its first turn
    const close = () => {
      if (!answer) return;
      out.push(`<div class="msg agent voice" data-key="voice-${esc(answer.id)}"><svg class="mark" aria-hidden="true"><use href="#i-exyle"/></svg>${answer.parts.join('')}</div>`);
      answer = null;
    };
    for (const t of run) {
      const key = `voice-${esc(t.id)}`;
      const live = t.live ? ' live' : '';
      if (t.kind === 'exa' || t.kind === 'media') {
        if (!answer) answer = { id: t.id, parts: [] };
        if (t.kind === 'exa') answer.parts.push(`<p class="voice-line${live}" data-key="${key}">${esc(t.text || '')}</p>`);
        else if (t.live) answer.parts.push(`<div class="media-card waiting" data-key="${key}"><span class="spinner" aria-hidden="true"></span><span class="media-note">${t.video ? 'Making the video… this takes a few minutes.' : 'Making the picture…'}</span></div>`);
        else if (t.media) answer.parts.push(figure(t.media));
        continue;
      }
      close();
      if (t.kind === 'you') out.push(`<div class="msg user voice${live}" data-key="${key}"><div class="bubble">${esc(t.text || '')}</div></div>`);
      else if (t.kind === 'call') {
        const length = Number.isInteger(t.seconds) ? `<span class="call-time">${clock(t.seconds)}</span>` : '';
        out.push(`<div class="call-line" data-key="${key}">${icon}<span>Call with Exa</span>${length}</div>`);
      }
    }
    close();
    return out.join('');
  }

  window.exyleVoiceThread = { timeline, html, upsert, merge, clock };
})();
