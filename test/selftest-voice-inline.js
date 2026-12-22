// Runs inside the Electron window (run-voice-inline-selftest.js). A voice call happens inside the conversation.
// The call is pretend: voice-core's start is replaced, so nothing opens the microphone, plays sound or reaches the
// voice service (getUserMedia, AudioContext and media play are blocked and counted, as a second guard), and its
// events are made up here and handed to the panel the way voice-core hands them. The agent engine does not run in a
// self-test, so the two calls that need it (making a chat, naming it) are stand-ins too; the rest is the app's own:
// the bar, the thread, the voice log in the main process, the picture tool through the stand-in server.
//   Call 1: no chat open. Talk asks the voice notice first. An agent still starting: no call. A call whose chat cannot
//           be made ends with the reason; a call that fails before it is on, or is on but ended before anything is
//           said, makes no chat. Then a call that gets a chat of its own with its first words: Mute from the start,
//           states, the timer, a partial line settling, a picture, a correction, Mute, Esc, Tab, End; the turns are
//           saved, and come back when the chat is opened again after memory is cleared.
//   Call 2: in an open chat with typed messages: the turns go in after them, survive the typed answer streaming on,
//           and "Show Exa" (offered now that a character file is here) loads nothing until it is turned on.
// Screenshots of call 2 in every theme and two sizes follow (result.shots); the last ends the call.
(async () => {
  const $ = (id) => document.getElementById(id);
  const frames = (n = 3) => new Promise((resolve) => {
    const step = () => (n-- <= 0 ? resolve() : requestAnimationFrame(step));
    step();
  });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 4000) => {
    const end = Date.now() + ms;
    for (;;) {
      let v = null;
      try {
        v = fn();
      } catch {}
      if (v || Date.now() > end) return v;
      await sleep(30);
    }
  };
  const checks = {};
  const failed = [];
  const check = (name, value) => {
    checks[name] = Boolean(value);
    if (!value) failed.push(name);
  };
  const shown = (el) => Boolean(el) && !el.closest('[hidden]') && getComputedStyle(el).display !== 'none' && el.getClientRects().length > 0;

  // No microphone, no sound: anything that would is refused and counted.
  const blocked = { mic: 0, audio: 0, play: 0 };
  navigator.mediaDevices.getUserMedia = () => {
    blocked.mic++;
    return Promise.reject(Object.assign(new Error('No microphone in a self-test.'), { name: 'NotAllowedError' }));
  };
  window.AudioContext = function () {
    blocked.audio++;
    throw new Error('No sound in a self-test.');
  };
  HTMLMediaElement.prototype.play = function () {
    blocked.play++;
    return Promise.resolve();
  };

  try {
    const x = window.__exyle;
    const thread = $('thread');
    const ev = (type, properties) => x.onEvent({ type, properties, where: 'chat' });
    const vendorLoaded = () => performance.getEntriesByType('resource').some((r) => /vendor\/|\.vrm\b/i.test(r.name) && !/avatar\/default\.vrm$/.test(r.name));
    // The character file is read into this cache (avatar.js fetchModel) the first time she is shown, and only then.
    const modelRead = () => caches.has('exyle-character');

    // ---------- the pretend voice service ----------
    let fake = null;
    let starts = 0;
    window.exyleVoiceCore.start = ({ onState, onLine, onEvent }) => {
      starts++;
      const s = { phase: 'asking', mode: 'listening', seconds: 0, muted: false, reason: '', text: '' };
      const me = { ended: 0, over: false, levels: { agent: 0, you: 0 } };
      me.set = (patch) => {
        if (me.over) return;
        Object.assign(s, patch);
        if (s.phase === 'ended') me.over = true;
        onState({ ...s });
      };
      me.line = (l) => !me.over && onLine(l);
      me.event = (e) => !me.over && onEvent(e);
      fake = me;
      return {
        end: () => {
          if (me.over) return;
          me.ended++;
          me.over = true;
          Object.assign(s, { phase: 'ended', reason: 'you' });
          onState({ ...s });
        },
        mute: (on) => {
          s.muted = Boolean(on);
          if (!me.over) onState({ ...s });
        },
        state: () => ({ ...s }),
        levels: () => me.levels,
      };
    };

    // The window as when signed in with the agent ready (it is not started in a self-test).
    await until(() => x.state.engine.status === 'needs-key', 5000);
    await sleep(200);
    x.state.engine = { status: 'ready', error: '' };
    x.renderEngine();
    await frames();

    // ---------- call 1: no chat open ----------
    const starter = document.querySelector('.starter[data-voice]');
    check('starterShown', shown(starter));
    starter.click();
    await until(() => $('voice-consent').open);
    check('voiceNoticeFirst', $('voice-consent').open && starts === 0);
    check('noticeSaysWordsAreKept', /kept as text in the chat on this computer/.test($('voice-consent').textContent) && !/Nothing of the call is saved/.test($('voice-consent').textContent));
    $('voice-consent-yes').click();
    await until(() => starts === 1);
    // The window was started as someone who accepted the older notice: they were asked again, and the new one is kept.
    check('olderNoticeAskedAgain', (await window.exyle.state()).settings.voiceConsent === 'voice-v2');
    // No chat is open: the call starts at once, and its chat is made only once it is on.
    check('callStartsBeforeItsChat', starts === 1 && shown($('voice')) && !x.state.current && thread.hidden);
    check('noStartersDuringCall', !shown(starter));
    await frames(4);
    await sleep(250); // the capture is of the last painted frame
    await window.exyle.testShot('call-connecting-no-chat-matrix');
    fake.set({ phase: 'connecting' });
    fake.set({ phase: 'live', mode: 'listening', seconds: 0 });
    // Its chat is made with the first words said (a call that is on but silent makes none: below), here Exa's hello.
    fake.line({ who: 'agent', text: 'Hi there.' });
    // The real voiceChat: the agent does not run here, so the chat cannot be made and the call ends with the reason.
    await until(() => $('voice').hidden && !$('composer-error').hidden);
    check('noChatEndsTheCall', fake.ended === 1 && $('voice').hidden && !$('composer-error').hidden && !x.state.current);
    const noChatMessage = $('composer-error').textContent;
    check('noChatMessagePlain', /^No chat could be made for this call\. The agent engine is not running\.$/.test(noChatMessage));

    // An agent still starting: a call with no chat open does not start.
    x.state.engine.status = 'starting';
    starter.click();
    await until(() => /still starting/.test($('composer-error').textContent));
    check('agentStartingNoCall', starts === 1 && $('voice').hidden && /still starting/.test($('composer-error').textContent));
    x.state.engine.status = 'ready';

    // From here the agent "makes" chats: a stand-in for the engine's POST /session and PATCH /session/:id.
    const titles = [];
    let chats = 0;
    x.voiceChat = async ({ fresh = false } = {}) => {
      if (x.state.current && !fresh) return { sid: x.state.current, made: false };
      chats++;
      const sid = `ses_selftestcall${chats}`;
      const now = Date.now();
      ev('session.created', { info: { id: sid, title: 'Call with Exa', time: { created: now, updated: now } } });
      if (!x.state.current) {
        x.state.current = sid;
        x.renderPlace();
        ev('session.status', { sessionID: sid, status: { type: 'idle' } }); // draws the chat, empty for now
      }
      return { sid, made: true };
    };

    // A call that fails before it is on (the microphone is blocked) leaves no chat behind.
    starter.click();
    await until(() => starts === 2);
    fake.set({ phase: 'ended', reason: 'mic_denied' });
    await frames();
    check('failedCallMakesNoChat', chats === 0 && !x.state.current && $('voice').hidden && /microphone is blocked/.test($('composer-error').textContent));
    x.voiceTitle = async (sid, words) => {
      titles.push([sid, words]);
    };

    // A call that gets on and is ended before anything is said leaves no empty chat either.
    starter.click();
    await until(() => starts === 3 && !$('voice').hidden);
    fake.set({ phase: 'connecting' });
    fake.set({ phase: 'live', mode: 'listening', seconds: 0 });
    fake.set({ seconds: 1 });
    await sleep(100);
    $('voice-end').click();
    await sleep(100);
    check('silentCallMakesNoChat', chats === 0 && !x.state.current && $('voice').hidden && !x.state.sessions.length);

    starter.click();
    await until(() => starts === 4 && !$('voice').hidden);
    check('barReplacesComposer', shown($('voice')) && $('app').classList.contains('in-call') && getComputedStyle($('composer')).display === 'none');
    check('errorCleared', $('composer-error').hidden);
    check('focusOnMute', document.activeElement === $('voice-mute'));
    check('aiNotice', shown($('voice').querySelector('.voice-note')) && /^You are talking with an AI\./.test($('voice').querySelector('.voice-note').textContent));
    check('startingWord', $('voice-state').textContent === 'Starting');
    // Mute works from the first moment (the microphone then opens muted), not only once the call is on.
    $('voice-mute').click();
    check('muteWhileStarting', $('voice-mute').getAttribute('aria-pressed') === 'true' && window.exyleVoicePanel.state().muted === true && $('voice-state').textContent === 'Starting');
    $('voice-mute').click();
    check('unmuteWhileStarting', $('voice-mute').getAttribute('aria-pressed') === 'false' && window.exyleVoicePanel.state().muted === false);
    await sleep(300); // the check for a character file
    check('noShowExaWithoutCharacter', $('voice-exa').hidden && $('voice-card').hidden);

    fake.set({ phase: 'connecting' });
    check('connecting', $('voice-state').textContent === 'Connecting' && $('voice-time').textContent === '');
    fake.set({ phase: 'live', mode: 'listening', seconds: 0 });
    check('listening', $('voice-state').textContent === 'Listening' && $('voice-time').textContent === '0:00' && $('voice').dataset.phase === 'live');
    await sleep(100);
    check('noChatBeforeWords', chats === 0 && !x.state.current);

    fake.line({ who: 'agent', text: 'Oh, hey. I\'m Exa. What are we making today?', raw: 'Oh, hey. I\'m Exa. [smiles] What are we making today?' });
    const sid1 = await until(() => x.state.current);
    check('callGotAChatOfItsOwn', sid1 === 'ses_selftestcall1' && chats === 1);
    await frames();
    check('noOverlay', getComputedStyle($('voice')).position === 'static' && !thread.hidden && thread.getBoundingClientRect().bottom <= $('voice').getBoundingClientRect().top + 1);
    const callLine = thread.querySelector('.call-line');
    check('callLineFirst', Boolean(callLine) && thread.firstElementChild === callLine && callLine.textContent.trim() === 'Call with Exa');
    const greeting = thread.querySelector('.msg.agent.voice');
    check('exaAnswers', Boolean(greeting) && greeting.textContent.includes('What are we making today?') && !greeting.textContent.includes('[smiles]'));
    check('exaNamed', Boolean(greeting) && getComputedStyle(greeting, '::before').content === '"Exa"');

    fake.set({ seconds: 5 });
    check('timer', $('voice-time').textContent === '0:05');
    fake.line({ who: 'you', text: 'Draw me a light', partial: true });
    await frames();
    const bubble = thread.querySelector('.msg.user.voice');
    check('partialIsLive', Boolean(bubble) && bubble.classList.contains('live') && bubble.textContent === 'Draw me a light');
    fake.line({ who: 'you', text: 'Draw me a lighthouse at dusk.' });
    await frames();
    check('finalSettlesInPlace', bubble.isConnected && !bubble.classList.contains('live') && bubble.textContent === 'Draw me a lighthouse at dusk.' && thread.querySelectorAll('.msg.user.voice').length === 1);
    check('chatNamedByFirstWords', titles.length === 1 && titles[0][0] === sid1 && titles[0][1] === 'Draw me a lighthouse at dusk.');
    fake.set({ mode: 'thinking' });
    check('thinking', $('voice-state').textContent === 'Thinking' && $('voice').dataset.mode === 'thinking');

    // A picture made during the call: the panel's tool, through the main process, from the stand-in server.
    const making = window.exyleVoiceTools.create_image({ prompt: 'a lighthouse at dusk, oil painting', style: 'realistic' });
    check('pictureWaitsInThread', Boolean(await until(() => thread.querySelector('.msg.agent.voice .media-card.waiting'), 600)));
    const pic1 = await making;
    check('pictureMade', Boolean(pic1 && pic1.ok && /^img-/.test(pic1.media || '')));
    const fig = await until(() => thread.querySelector(`figure[data-media="${CSS.escape((pic1 && pic1.media) || '-')}"]`));
    check('pictureInThread', Boolean(fig) && !thread.querySelector('.media-card.waiting') && Boolean(fig.querySelector('[data-media-do="save"]')));
    const img = fig && fig.querySelector('img');
    await until(() => img && img.complete && img.naturalWidth > 0, 4000);
    check('pictureLoads', Boolean(img) && img.naturalWidth === 120);

    fake.set({ mode: 'speaking', seconds: 9 });
    check('speaking', $('voice-state').textContent === 'Speaking');
    fake.line({ who: 'agent', text: 'There it is: a lighthouse at dusk, with the last light on the water and' });
    fake.line({ who: 'agent', text: 'There it is: a lighthouse at dusk.', replace: true }); // cut off: corrected in place
    await frames();
    const answers = thread.querySelectorAll('.msg.agent.voice');
    check('pictureAndWordsInOneAnswer', answers.length === 2 && Boolean(answers[1].querySelector('figure[data-media]')) && answers[1].lastElementChild.textContent === 'There it is: a lighthouse at dusk.' && answers[1].querySelectorAll('.voice-line').length === 1);

    fake.levels = { agent: 0.8, you: 0 };
    await frames(4);
    const still = document.documentElement.classList.contains('still'); // Reduce motion: the orb keeps still
    const level = parseFloat($('voice-orb').style.getPropertyValue('--level')) || 0;
    check('orbFollowsTheSound', still ? level === 0 : level > 0.5);
    fake.levels = { agent: 0, you: 0 };

    $('voice-mute').click();
    check('muted', $('voice-mute').getAttribute('aria-pressed') === 'true' && $('voice-mute').title === 'Unmute');
    fake.set({ mode: 'listening' });
    check('mutedWord', $('voice-state').textContent === 'Muted');
    $('voice-mute').click();
    check('unmuted', $('voice-mute').getAttribute('aria-pressed') === 'false' && $('voice-state').textContent === 'Listening');

    check('stateForScreenReaders', $('voice-state').getAttribute('role') === 'status' && $('voice').getAttribute('aria-label') === 'Call with Exa');
    check('threadQuietDuringCall', thread.getAttribute('aria-live') === 'off');
    for (const target of [document, $('voice-mute'), $('voice-end'), thread]) target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await frames();
    check('escapeKeepsTheCall', fake.ended === 0 && !$('voice').hidden);
    const tabbable = [...document.querySelectorAll('button, [href], input, select, textarea, [tabindex]')].filter((el) => !el.disabled && el.tabIndex >= 0 && shown(el));
    check('endReachableByTab', tabbable.includes($('voice-end')) && tabbable.indexOf($('voice-end')) === tabbable.indexOf($('voice-mute')) + 1);
    check('noCreditWord', !/credit/i.test(document.body.innerText));
    check('noEmDash', !/—/.test($('voice').innerText + thread.innerText));

    fake.set({ seconds: 12 });
    $('voice-end').click();
    await frames();
    check('ended', fake.ended === 1 && starts === 4 && $('voice').hidden && !$('app').classList.contains('in-call'));
    check('composerBack', getComputedStyle($('composer')).display !== 'none' && shown($('input')) && document.activeElement === $('input'));
    check('threadPoliteAgain', thread.getAttribute('aria-live') === 'polite');
    check('callLength', (thread.querySelector('.call-line .call-time') || {}).textContent === '0:12');
    check('noMessageOnHangUp', $('composer-error').hidden);

    const want = [['call', 12], ['exa', 'Oh, hey. I\'m Exa. What are we making today?'], ['you', 'Draw me a lighthouse at dusk.'], ['media', pic1 && pic1.media], ['exa', 'There it is: a lighthouse at dusk.']];
    const saved1 = await window.exyle.voiceLog(sid1);
    check('savedWithTheChat', JSON.stringify(saved1.map((t) => [t.kind, t.text || t.media || t.seconds])) === JSON.stringify(want) && saved1.every((t) => !('live' in t) && t.call === saved1[0].id));

    // Opened again later: another chat first, then this one with nothing in memory (as after a restart).
    const view = () => [...thread.querySelectorAll('.call-line, .msg.voice, .voice-line, figure[data-media]')].map((el) => `${el.className}|${el.dataset.key || el.dataset.media}|${el.textContent.trim()}`);
    const before = view();
    x.newTask('chat');
    await frames();
    check('newChatIsEmpty', thread.hidden && !$('empty').hidden);
    x.state.voice.delete(sid1);
    x.state.voiceRead.delete(sid1);
    await x.openSession(sid1);
    await until(() => view().length === before.length);
    check('callShowsAgain', JSON.stringify(view()) === JSON.stringify(before) && before.length === 7);
    $('composer-error').hidden = true; // the engine's own read of the chat fails here: it does not run in a self-test

    // ---------- call 2: in an open chat that has typed messages ----------
    const sid2 = 'ses_selftestlisbon';
    const t0 = Date.now() - 120_000;
    ev('session.created', { info: { id: sid2, title: 'A weekend in Lisbon', time: { created: t0, updated: t0 } } });
    const message = (id, role, at) => ev('message.updated', { info: { id, sessionID: sid2, role, time: { created: at } } });
    const part = (p) => ev('message.part.updated', { part: { sessionID: sid2, ...p } });
    message('msg_u1', 'user', t0 + 1000);
    part({ id: 'prt_u1', messageID: 'msg_u1', type: 'text', text: 'Plan a weekend in Lisbon for two, mostly on foot.' });
    message('msg_a1', 'assistant', t0 + 2000);
    const plan = '**Saturday:** Alfama in the morning, the castle at noon, lunch in Mouraria.\n\n**Sunday:** Belém by tram, pastéis de nata, then the riverside walk back.';
    part({ id: 'prt_a1', messageID: 'msg_a1', type: 'text', text: plan });
    await x.openSession(sid2);
    await frames();
    check('openChatShown', x.state.current === sid2 && Boolean(thread.querySelector('[data-stream="text-prt_a1"]')));

    $('talk').click();
    await until(() => !$('voice').hidden);
    check('callInTheOpenChat', x.state.current === sid2 && chats === 1 && starts === 5);
    await until(() => !$('voice-exa').hidden, 2000);
    check('showExaOfferedWithCharacter', !$('voice-exa').hidden && $('voice-exa').getAttribute('aria-pressed') === 'false' && $('voice-card').hidden);
    check('nothingOfExaLoadedWhileOff', !vendorLoaded() && !(await modelRead()));

    fake.set({ phase: 'connecting' });
    fake.set({ phase: 'live', mode: 'listening', seconds: 0 });
    fake.line({ who: 'agent', text: 'Hey you. Still planning Lisbon?' });
    fake.set({ seconds: 6 });
    fake.line({ who: 'you', text: 'Yes. Where should we eat on Saturday night?' });
    fake.set({ mode: 'thinking', seconds: 9 });
    fake.line({ who: 'agent', text: 'Bairro Alto, for grilled sardines at a street table, then a glass of ginjinha on the walk back.' });
    fake.set({ mode: 'speaking', seconds: 14 });
    const pic2 = await window.exyleVoiceTools.create_image({ prompt: 'grilled sardines at a Lisbon street table at dusk', style: 'realistic' });
    check('secondPicture', Boolean(pic2 && pic2.ok));
    fake.line({ who: 'agent', text: 'Here is how that looks on a summer night.' });
    fake.set({ seconds: 21 });
    await frames();
    check('noRenameOfAnOpenChat', titles.length === 1);
    const kinds = () => [...thread.children].map((el) => (el.classList.contains('call-line') ? 'call' : el.matches('.msg.user.voice') ? 'you' : el.matches('.msg.agent.voice') ? 'exa' : el.matches('.msg.user') ? 'typed' : el.matches('.msg.agent') ? 'answer' : el.className));
    check('callAfterTypedMessages', JSON.stringify(kinds()) === JSON.stringify(['typed', 'answer', 'call', 'exa', 'you', 'exa']));

    // The typed answer from before the call goes on streaming, with a full redraw in between: the call stays put.
    const keep = [...thread.querySelectorAll('[data-key^="voice-"], figure[data-media]')];
    for (let i = 0; i < 12; i++) {
      ev('message.part.delta', { sessionID: sid2, messageID: 'msg_a1', partID: 'prt_a1', field: 'text', delta: ` more${i}` });
      if (i % 3 === 0) await frames(1);
    }
    ev('session.status', { sessionID: sid2, status: { type: 'idle' } });
    message('msg_a1', 'assistant', t0 + 2000);
    await frames(4);
    check('turnsSurviveStreaming', keep.length === 8 && keep.every((el) => el.isConnected) && thread.querySelector('[data-stream="text-prt_a1"]').textContent.includes('more11') && JSON.stringify(kinds()) === JSON.stringify(['typed', 'answer', 'call', 'exa', 'you', 'exa']));

    // Show Exa: on, the card shows (the file here is a placeholder, so it says she cannot be shown), the choice is kept.
    $('voice-exa').click();
    check('exaCardShown', !$('voice-card').hidden && $('voice-exa').getAttribute('aria-pressed') === 'true');
    await until(() => !$('voice-card-note').hidden, 10000);
    check('exaCardSaysWhy', !$('voice-card-note').hidden && /could not be shown/.test($('voice-card-note').textContent));
    check('showExaKept', (await window.exyle.state()).settings.voiceShowExa === true);
    $('voice-exa').click();
    check('exaCardHidden', $('voice-card').hidden && $('voice-exa').getAttribute('aria-pressed') === 'false');
    check('showExaOffKept', (await window.exyle.state()).settings.voiceShowExa === false);
    fake.set({ mode: 'listening', seconds: 23 });
    thread.scrollTop = thread.scrollHeight;
    await frames();

    check('neverMicOrSound', blocked.mic === 0 && blocked.audio === 0 && blocked.play === 0);

    const theme = (name, extra = '') => `(async () => { document.documentElement.dataset.theme = ${JSON.stringify(name)}; ${extra} const t = document.getElementById('thread'); t.scrollTop = t.scrollHeight; return { ok: true }; })()`;
    const endCall = `(async () => {
      const $ = (id) => document.getElementById(id);
      $('voice-exa').getAttribute('aria-pressed') === 'true' && $('voice-exa').click();
      $('voice-end').click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const line = [...document.querySelectorAll('#thread .call-line .call-time')].pop();
      const ok = $('voice').hidden && getComputedStyle($('composer')).display !== 'none' && Boolean(line);
      return { ok, composerBack: getComputedStyle($('composer')).display !== 'none', length: line ? line.textContent : '' };
    })()`;
    return {
      ok: failed.length === 0,
      failed,
      checks,
      noChatMessage,
      blocked,
      reduceMotion: document.documentElement.classList.contains('still'),
      pictures: [pic1 && pic1.media, pic2 && pic2.media],
      shots: [
        { name: 'call-matrix-1280x800', size: [1280, 800], script: theme('matrix'), wait: 500 },
        { name: 'call-graphite-1280x800', size: [1280, 800], script: theme('graphite') },
        { name: 'call-ion-1280x800', size: [1280, 800], script: theme('ion') },
        { name: 'call-ember-1280x800', size: [1280, 800], script: theme('ember') },
        { name: 'call-daylight-1280x800', size: [1280, 800], script: theme('light') },
        { name: 'call-daylight-960x640', size: [960, 640], script: theme('light') },
        { name: 'call-matrix-960x640', size: [960, 640], script: theme('matrix') },
        { name: 'call-show-exa-matrix-1280x800', size: [1280, 800], script: theme('matrix', "document.getElementById('voice-exa').click(); await new Promise((r) => setTimeout(r, 300));") },
        { name: 'after-call-matrix-1280x800', size: [1280, 800], script: endCall },
        { name: 'after-call-daylight-960x640', size: [960, 640], script: theme('light') },
      ],
    };
  } catch (error) {
    return { ok: false, failed, checks, error: String(error && error.stack ? error.stack : error) };
  }
})();
