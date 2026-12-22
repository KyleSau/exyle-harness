'use strict';
/**
 * A voice call inside the conversation, the way ChatGPT and Claude do it. Talk (or the "Talk with Exa" starter)
 * starts a call in the open chat, or in a new chat when none is open. The thread stays where it is: what each side
 * says lands in it as ordinary messages (the person's words as their bubble, Exa's as an answer), and so do pictures
 * and videos made during the call. The turns are kept with the chat (app.js voiceTurn, main/voice-log.js), so the
 * call is part of the conversation when the chat is opened again. While the call lasts, the message box gives way
 * to a small bar: an orb that moves with the sound, what is happening (Listening, Thinking, Speaking), the time,
 * Mute and End. "Show Exa" puts her 3D character (avatar.js) in a small card above the bar; it is off unless the
 * person turns it on, and nothing of it is loaded until then.
 *
 * The conversation itself is voice-core.js (the website's voice.js). This file gives it what the website's page gave
 * it: a way to ask for the voice address (window.exyle.voiceStart, in the main process, which holds the key), a
 * socket (window.exyleVoiceSocket: the main process holds the real one) and the agent's tools (window.exyleVoiceTools:
 * create_image, make_video and web_search, run by the main process against exyle's /v1 routes).
 *
 * The 18+ voice notice is shown once (settings.voiceConsent, 'voice-v2': asked again of whoever accepted the older
 * notice, which said nothing of a call is kept), as the website asks for it before the first call. The
 * line under the bar says on every call that this is an AI, where the voice goes and that the words are kept.
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const api = window.exyle;
  const core = window.exyleVoiceCore;
  const lib = window.exyleAvatar;
  const thread = window.exyleVoiceThread;
  const app = () => window.__exyle;
  if (!api || !core || !thread) return;

  const ENDED = {
    silence: 'The call ended after 3 minutes without speech.',
    time_up: 'That is as long as one call can be. Start another to keep talking.',
    no_connection: 'The voice service could not be reached. Try again in a moment.',
    mic_denied: 'The microphone is blocked. Allow Exyle to use it in your system\'s privacy settings, then try again.',
    no_mic: 'No microphone was found.',
    mic_failed: 'The microphone could not be opened.',
    format: 'The voice service sent sound this app cannot play.',
    voice_off: 'Voice is not on for this account.',
    voice_limit: 'That is today\'s voice for this account.',
    voice_consent_required: 'Confirm the voice notice first.',
  };
  const MOODS = { listening: 'LISTENING', thinking: 'THINKING', speaking: 'SPEAKING' };
  const newId = () => `v${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  function tell(message) {
    $('composer-error').textContent = message;
    $('composer-error').hidden = !message;
  }

  // ---------- the socket, held by the main process ----------
  let socket = null;
  window.exyleVoiceSocket = function () {
    const ws = { readyState: 0, bufferedAmount: 0, onopen: null, onmessage: null, onclose: null, onerror: null };
    ws.send = (text) => {
      if (ws.readyState === 1) api.voiceSend(text);
    };
    ws.close = () => {
      if (ws.readyState === 3) return;
      ws.readyState = 3;
      if (socket === ws) socket = null;
      api.voiceClose();
    };
    socket = ws;
    return ws;
  };
  api.onVoiceSocket((ev) => {
    const ws = socket;
    if (!ws) return;
    if (ev.type === 'open') {
      ws.readyState = 1;
      if (ws.onopen) ws.onopen({});
    } else if (ev.type === 'message') {
      if (ws.onmessage) ws.onmessage({ data: ev.data });
    } else if (ev.type === 'close' || ev.type === 'error') {
      ws.readyState = 3;
      socket = null;
      if (ws.onclose) ws.onclose({ code: ev.code || 1006 });
    }
  });

  /** What voice-core asks of the server: only the start, answered by the main process. */
  async function door() {
    const r = await api.voiceStart();
    if (r && r.error) throw Object.assign(new Error(r.error.message || ''), { code: r.error.code });
    return r;
  }

  // ---------- the call's turns, in its chat ----------
  // talk: the call now, { id, sid, made, asking, error, held, firstWords, startedAt, header, live: { you, exa },
  // lastExa, seconds }. sid is the chat it is kept in: the one open when it started, else one made for its first turn.
  let talk = null;
  let call = null; // voice-core's handle: end(), mute(on), state(), levels()
  let last = null; // the last state voice-core told

  /**
   * A turn into the call's chat, where the thread draws it at once. A call with no chat gets one with its first turn
   * (chatFor), and its turns are held for the moment until the chat exists.
   */
  function file(c, turn) {
    if (c.sid) return app().voiceTurn(c.sid, turn);
    c.held.push(turn);
    if (!c.asking) chatFor(c);
  }
  /** A turn of the call, after the call's own line ("Call with Exa"), which its first turn brings. */
  function put(c, turn) {
    if (!c.header && turn.kind !== 'call') {
      c.header = { id: c.id, call: c.id, kind: 'call', at: c.startedAt }; // its length is added when it ends
      file(c, c.header);
    }
    file(c, turn);
    return turn;
  }

  /**
   * A call started with no chat open gets a chat of its own once something is said in it, so a call that never got
   * going (a blocked microphone, no voice left today, ended before a word) leaves no empty chat behind.
   */
  async function chatFor(c) {
    c.asking = true;
    let r;
    try {
      r = await app().voiceChat({ fresh: true });
    } catch (e) {
      c.error = String((e && e.message) || e);
      if (talk === c) end();
      else tell(c.error);
      return;
    }
    c.sid = r.sid;
    c.made = r.made;
    for (const t of c.held.splice(0)) app().voiceTurn(c.sid, t);
    if (c.made && c.firstWords) app().voiceTitle(c.sid, c.firstWords);
  }

  /** A line of the call. A partial line is shown live and replaced; a final one settles in its place and is kept. */
  function line(c, { who, text, raw, replace, partial }) {
    const kind = who === 'you' ? 'you' : 'exa';
    const words = String(text || '').trim();
    if (!words) return;
    if (kind === 'exa') cue(raw || words);
    const open = c.live[kind];
    if (replace && kind === 'exa' && !open && c.lastExa) {
      // Exa was cut off: her last line is corrected where it is.
      c.lastExa = put(c, { ...c.lastExa, text: words });
      return;
    }
    const turn = open ? { ...open, text: words, live: Boolean(partial) } : { id: newId(), call: c.id, kind, at: Date.now(), text: words, live: Boolean(partial) };
    c.live[kind] = partial ? turn : null;
    put(c, turn);
    if (partial) return;
    if (kind === 'exa') c.lastExa = turn;
    else if (!c.firstWords) {
      c.firstWords = words;
      if (c.made && c.sid) app().voiceTitle(c.sid, words); // a chat the call made is named by the person's first words
    }
  }

  // ---------- the agent's tools: a picture or video made during the call goes in the thread ----------
  const tool = (name) => async (params) => {
    const c = talk;
    const media = c && (name === 'create_image' || name === 'make_video');
    const waiting = media ? put(c, { id: newId(), call: c.id, kind: 'media', at: Date.now(), live: true, video: name === 'make_video' }) : null;
    let r = null;
    try {
      r = await api.voiceTool(name, params);
    } catch {}
    if (waiting) file(c, r && r.media ? { id: waiting.id, call: c.id, kind: 'media', at: waiting.at, media: r.media } : { id: waiting.id, remove: true });
    return r || { ok: false, text: 'That did not work.' };
  };
  window.exyleVoiceTools = { create_image: tool('create_image'), make_video: tool('make_video'), web_search: tool('web_search') };

  // ---------- Show Exa: her character in a small card above the bar (avatar.js), off unless chosen ----------
  let avatar = null;
  let making = null;
  let exaOn = false;
  let sound = null; // the call's sound ('audio' event), for her mouth
  let characterHere = false; // this computer has the character file (asked at each call until it has, never read)

  async function hasCharacter() {
    if (characterHere || !lib) return characterHere;
    try {
      characterHere = (await fetch(lib.CHARACTER.model, { method: 'HEAD', cache: 'no-store' })).ok;
    } catch {}
    return characterHere;
  }
  function companion() {
    if (!making) {
      making = (async () => {
        try {
          if (!lib || !lib.webgl()) return null;
          const blob = await lib.fetchModel(lib.CHARACTER.model);
          const made = await lib.create($('voice-canvas'));
          try {
            await made.load(blob);
          } catch (e) {
            made.dispose();
            throw e;
          }
          avatar = made;
          if (lib.CHARACTER.credit) {
            $('voice-credit').textContent = lib.CHARACTER.credit;
            $('voice-credit').hidden = false;
          }
          return made;
        } catch (e) {
          window.__exyleVoiceAvatarError = String((e && (e.code || e.message)) || e);
          return null;
        }
      })();
    }
    return making;
  }
  const mood = (s) => (!s ? 'IDLE' : s.phase === 'ended' ? (['you', 'host_ended'].includes(s.reason) ? 'IDLE' : 'ERROR') : MOODS[s.mode] || 'IDLE');
  function cue(words) {
    if (!avatar || !exaOn) return;
    try {
      avatar.cue(words);
    } catch {}
  }
  async function showExa(on, keep = true) {
    exaOn = on;
    $('voice-exa').setAttribute('aria-pressed', String(on));
    $('voice-card').hidden = !on;
    if (keep) api.setSettings({ voiceShowExa: on }).catch(() => {});
    if (!on) {
      if (avatar) {
        try {
          avatar.quiet();
          avatar.pause();
        } catch {}
      }
      return;
    }
    const a = await companion();
    if (!exaOn || !talk) return;
    $('voice-canvas').hidden = !a;
    $('voice-card-note').hidden = Boolean(a);
    if (!a) {
      $('voice-card-note').textContent = 'Exa could not be shown on this computer.';
      return;
    }
    try {
      a.play();
      a.resize();
      a.state(mood(last));
      if (sound) a.listen(sound.context, sound.node);
      a.wave && a.wave(1600);
    } catch {}
  }

  // ---------- the bar ----------
  let raf = 0;
  let level = -1;
  function show(c, s) {
    if (talk !== c) return;
    last = s;
    if (s.phase === 'ended') return finish(c, s);
    const word = s.phase === 'asking' ? 'Starting' : s.phase === 'connecting' ? 'Connecting' : s.mode === 'speaking' ? 'Speaking' : s.mode === 'thinking' ? 'Thinking' : s.muted ? 'Muted' : 'Listening';
    // Only a change is written: the state is a live region, read out when it changes.
    if ($('voice-state').textContent !== word) $('voice-state').textContent = word;
    $('voice-time').textContent = s.phase === 'live' ? thread.clock(s.seconds) : '';
    $('voice').dataset.phase = s.phase;
    $('voice').dataset.mode = s.mode || '';
    $('voice-mute').setAttribute('aria-pressed', String(Boolean(s.muted)));
    $('voice-mute').title = s.muted ? 'Unmute' : 'Mute';
    if (s.phase === 'live') c.seconds = s.seconds || 0;
    if (avatar && exaOn) {
      try {
        avatar.state(mood(s));
      } catch {}
    }
  }
  function event(c, ev) {
    if (talk !== c || ev.type !== 'audio') return;
    sound = ev;
    if (avatar && exaOn) {
      try {
        avatar.listen(ev.context, ev.node);
      } catch {}
    }
  }
  /** The orb follows the sound: Exa's voice, or the person's (a little less). Still with Reduce motion on. */
  function pulse() {
    if (!call || !talk) return;
    let now = 0;
    if (!document.documentElement.classList.contains('still')) {
      try {
        const l = call.levels();
        now = Math.min(1, Math.max(l.agent || 0, (l.you || 0) * 0.6));
      } catch {}
    }
    if (Math.abs(now - level) > 0.01) {
      level = now;
      $('voice-orb').style.setProperty('--level', now.toFixed(2));
    }
    raf = requestAnimationFrame(pulse);
  }

  /** The bar in place of the message box, or the message box back. */
  function bar(on) {
    const inside = $('voice').contains(document.activeElement);
    $('app').classList.toggle('in-call', on);
    $('voice').hidden = !on;
    // During a call her words are heard; the state above is what a screen reader is told.
    $('thread').setAttribute('aria-live', on ? 'off' : 'polite');
    if (on) {
      const from = document.activeElement;
      if (!from || from === document.body || from.closest('#composer, #starters')) $('voice-mute').focus({ preventScroll: true });
    } else if (inside || document.activeElement === document.body) {
      if (!$('composer').hidden) $('input').focus({ preventScroll: true });
    }
  }

  function finish(c, s) {
    cancelAnimationFrame(raf);
    // Words still being said are kept as they are; the call's own line gets its length.
    for (const kind of ['you', 'exa']) {
      if (c.live[kind]) put(c, { ...c.live[kind], live: false });
      c.live[kind] = null;
    }
    if (c.header) file(c, { ...c.header, seconds: Math.max(0, Math.round(c.seconds)) });
    talk = null;
    call = null;
    sound = null;
    bar(false);
    if (avatar) {
      try {
        avatar.state(mood(s));
        avatar.quiet();
        avatar.pause();
      } catch {}
    }
    const why = c.error || (s.reason === 'you' || s.reason === 'host_ended' ? '' : s.text || ENDED[s.reason] || '');
    if (why) tell(why);
  }

  async function begin(settings) {
    if (talk) return;
    const x = app();
    if (!x) return;
    // With no chat open, the agent makes one for the call with its first words: it has to be running.
    if (!x.state.current && !x.ready()) return tell('The agent is still starting. Try again in a moment.');
    tell('');
    const c = { id: newId(), sid: x.state.current || null, made: false, asking: false, error: '', held: [], firstWords: '', startedAt: Date.now(), header: null, live: { you: null, exa: null }, lastExa: null, seconds: 0 };
    talk = c;
    last = null;
    level = -1;
    exaOn = false;
    $('voice-exa').setAttribute('aria-pressed', 'false');
    $('voice-state').textContent = 'Starting';
    $('voice-time').textContent = '';
    $('voice').dataset.phase = 'asking';
    $('voice').dataset.mode = '';
    $('voice-mute').setAttribute('aria-pressed', 'false');
    $('voice-card').hidden = true;
    $('voice-exa').hidden = true;
    bar(true);
    const handle = core.start({ api: door, onState: (s) => show(c, s), onLine: (l) => talk === c && line(c, l), onEvent: (ev) => event(c, ev) });
    if (talk !== c) return; // it ended as it started
    call = handle;
    raf = requestAnimationFrame(pulse);
    // "Show Exa" is offered where her character is on this computer, and on at once if the person left it on.
    if (await hasCharacter()) {
      if (talk !== c) return;
      $('voice-exa').hidden = false;
      if (settings && settings.voiceShowExa) showExa(true, false);
    }
  }

  async function talkClicked() {
    if (talk) return;
    const st = await api.state();
    if (st.settings.voiceConsent !== 'voice-v2') {
      $('voice-consent').showModal();
      return;
    }
    begin(st.settings);
  }
  function end() {
    if (call) call.end();
  }

  $('talk').addEventListener('click', talkClicked);
  $('voice-consent-yes').addEventListener('click', async () => {
    await api.voiceConsent();
    $('voice-consent').close();
    begin((await api.state()).settings);
  });
  $('voice-end').addEventListener('click', end);
  // From the first moment: voice-core keeps the choice and opens the microphone muted (before it told any state).
  $('voice-mute').addEventListener('click', () => {
    const s = call && call.state();
    if (s && s.phase !== 'ended') call.mute(!s.muted);
  });
  $('voice-exa').addEventListener('click', () => showExa(!exaOn));
  window.addEventListener('resize', () => avatar && exaOn && avatar.resize && avatar.resize());

  window.exyleVoicePanel = {
    talk: talkClicked,
    end,
    state: () => (talk ? { sid: talk.sid, call: talk.id, made: talk.made, ...(call ? call.state() : {}), exa: exaOn, avatar: Boolean(avatar), avatarError: window.__exyleVoiceAvatarError || '' } : null),
  };
})();
