// Runs inside the exyle window (EXYLE_SELFTEST) for run-everything-selftest.js.
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms, what) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = await fn();
      if (v) return v;
      await sleep(250);
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  const $ = (id) => document.getElementById(id);
  const x = window.__exyle;
  const api = window.exyle;
  const steps = [];
  const shot = async (name) => {
    for (let i = 0; i < 4; i++) {
      await sleep(700);
      try { return await api.testShot(name); } catch {}
    }
    steps.push(`no picture: ${name}`);
  };
  const answerText = (sid) => {
    const msgs = x.state.messages.get(sid);
    let text = '';
    if (msgs) for (const m of msgs.values()) if (m.info.role === 'assistant') for (const p of m.parts.values()) if (p.type === 'text') text += p.text || '';
    return text;
  };
  const visible = (el) => Boolean(el) && !el.hidden && el.getClientRects().length > 0;
  try {
    await until(() => !$('trust').hidden || x.state.engine.status === 'ready', 60000, 'the trust question or the agent');
    if (!$('trust').hidden) {
      steps.push('trust asked (home folder)');
      $('trust-yes').click();
    }
    await until(() => x.state.engine.status === 'ready', 90000, 'the agent');

    // 1. A new chat, no folder: no folder chip, no mode menu, voice entry points hidden.
    if (x.state.settings.workspace) throw new Error(`a folder is open at start: ${x.state.settings.workspace}`);
    if ($('title').textContent !== 'New chat') throw new Error(`title: ${$('title').textContent}`);
    const chatUi = { folder: visible($('folder')), mode: visible($('mode-chip')), talk: visible($('talk')), starters: [...document.querySelectorAll('.starter')].filter(visible).map((b) => b.textContent.trim()) };
    steps.push(`new chat: ${JSON.stringify(chatUi)}`);
    if (chatUi.folder || chatUi.mode || chatUi.talk || chatUi.starters.includes('Talk with Exa') || !chatUi.starters.includes('Make a picture')) throw new Error(`the new chat offers the wrong things: ${JSON.stringify(chatUi)}`);
    if (!/Open folder/.test($('open-folder').textContent)) throw new Error('no Open folder button');
    await shot('1-new-chat');

    await x.send('PICTURE-PLEASE make me a picture of a lighthouse at dusk');
    const s1 = await until(() => x.state.current, 10000, 'the chat');
    const ses1 = x.state.sessions.find((s) => s.id === s1);
    if (!ses1 || ses1._where !== 'chat') throw new Error(`the chat is not a chat: ${JSON.stringify(ses1 && ses1._where)}`);
    const img = await until(() => {
      const el = document.querySelector('#thread figure.media-card img');
      // The card's picture loads lazily, and an off-screen window (as on a virtual screen) never starts a lazy load.
      if (el && el.loading === 'lazy') el.loading = 'eager';
      return el && el.complete && el.naturalWidth > 0 ? el : null;
    }, 90000, 'the picture in the conversation').catch((e) => {
      // Say what the conversation showed instead, so a failure on another system can be read from its log.
      const cards = [...document.querySelectorAll('#thread .media-card')].map((c) => c.outerHTML.replace(/\s+/g, ' ').slice(0, 400));
      const im = document.querySelector('#thread figure.media-card img');
      const seen = im ? { src: im.getAttribute('src'), complete: im.complete, naturalWidth: im.naturalWidth } : null;
      const tail = (document.querySelector('#thread') || document.body).innerText.replace(/\s+/g, ' ').slice(-400);
      throw new Error(`${e.message}. Cards: ${JSON.stringify(cards)}. Image: ${JSON.stringify(seen)}. Thread ends: ${JSON.stringify(tail)}`);
    });
    await until(() => /Here is your lighthouse/.test(answerText(s1)), 60000, 'the answer after the picture');
    await until(() => x.state.status.get(s1) === 'idle', 30000, 'the chat to finish');
    steps.push(`picture shown ${img.naturalWidth}x${img.naturalHeight} from ${img.src.split('/').pop()}`);
    if (!/^exyle-media:\/\/file\/img-/.test(img.src)) throw new Error(`picture address: ${img.src}`);
    const buttons = [...document.querySelectorAll('#thread figure.media-card [data-media-do]')].map((b) => b.dataset.mediaDo);
    if (buttons.join(',') !== 'save,open,show') throw new Error(`picture buttons: ${buttons}`);
    await shot('2-chat-picture');

    // 2. Voice: the notice once, then the call inside the conversation (its bar with the orb in place of the message
    //    box, what is said in the thread), and a voice tool whose picture lands in the thread too.
    // Exercise the hidden call flow programmatically against the stand-in service.
    $('talk').click();
    await until(() => $('voice-consent').open, 5000, 'the voice notice');
    if (!/18 or older/.test($('voice-consent').textContent)) throw new Error('the notice does not ask about age');
    await shot('3-voice-consent');
    $('voice-consent-yes').click();
    await until(() => !$('voice').hidden, 5000, 'the voice bar');
    await until(() => (window.exyleVoicePanel.state() || {}).phase === 'live', 20000, 'the call to be live');
    const exaSaid = () => [...document.querySelectorAll('#thread .msg.agent.voice')].map((el) => el.textContent).join(' ');
    await until(() => /I'm Exa\./.test(exaSaid()), 10000, 'Exa to speak').catch((error) => {
      const call = window.exyleVoicePanel.state();
      const turns = (x.state.voice.get(s1) || []).map((turn) => turn.kind);
      throw new Error(`${error.message}. Phase: ${call?.phase}. Same chat: ${call?.sid === s1}. Turns: ${turns}. Visibility: ${document.visibilityState}.`);
    });
    const voicePic = await until(() => {
      const el = document.querySelector('#thread .msg.agent.voice figure[data-media] img');
      if (el && el.loading === 'lazy') el.loading = 'eager'; // an off-screen window never starts a lazy load
      return el && el.complete && el.naturalWidth > 0 ? el : null;
    }, 30000, 'the picture made by the voice tool');
    const told = await until(async () => {
      const t = await api.testVoice();
      return t && t.lastResult ? t.lastResult : null;
    }, 10000, 'the tool result sent back to the voice service');
    const vs = window.exyleVoicePanel.state();
    const companion = vs.avatar ? 'character' : 'orb';
    if (!visible($('voice-orb'))) throw new Error('the orb is not shown in the call bar');
    if (vs.avatar && !visible($('voice-canvas'))) throw new Error('the character is loaded but not shown');
    steps.push(`voice live with the ${companion}${vs.avatarError ? ` (no character: ${vs.avatarError})` : ''}; heard ${JSON.stringify(exaSaid().slice(0, 120))}; tool result ${JSON.stringify(told)}; voice picture ${voicePic.naturalWidth}px`);
    if (told.is_error) throw new Error(`the voice tool failed: ${told.result}`);
    await sleep(vs.avatar ? 2500 : 800);
    await shot('4-voice-call');
    $('voice-end').click();
    await until(() => !window.exyleVoicePanel.state() && $('voice').hidden, 10000, 'the call to end');
    if (!visible($('input'))) throw new Error('the message box did not come back after the call');
    const kept = (await api.voiceLog(x.state.current)).map((t) => t.kind);
    if (!kept.includes('exa') || !kept.includes('media')) throw new Error(`the call was not kept with the chat: ${JSON.stringify(kept)}`);
    const consentKept = (await api.state()).settings.voiceConsent;
    if (consentKept !== 'voice-v2') throw new Error('the voice notice was not remembered');

    // 3. A project: a folder opened before, a Code task there, the chat still listed.
    const dir = x.state.settings.projects && x.state.settings.projects[0];
    if (!dir) throw new Error('no recent project in the sidebar');
    const listed = document.querySelector(`#tasks [data-project]`);
    if (!listed) throw new Error('recent projects are not in the sidebar');
    await x.switchProject(dir);
    await until(() => !$('trust').hidden || (x.state.engine.status === 'ready' && x.state.settings.workspace), 90000, 'the project or the trust question');
    if (!$('trust').hidden) $('trust-yes').click();
    await until(() => x.state.engine.status === 'ready' && x.state.settings.workspace, 90000, 'the agent in the project');
    await until(() => x.state.sessions.some((s) => s.id === s1), 15000, 'the chat to be listed while a project is open');
    const projUi = { folder: visible($('folder')), mode: visible($('mode-chip')), modeValue: $('mode').value, title: $('title').textContent, label: document.querySelector('.side-project') && document.querySelector('.side-project').textContent.trim() };
    steps.push(`project: ${JSON.stringify(projUi)}`);
    if (!projUi.folder || !projUi.mode || projUi.modeValue !== 'build') throw new Error(`the project offers the wrong things: ${JSON.stringify(projUi)}`);
    await x.send('PROJECT-HELLO look at this folder');
    const s2 = await until(() => x.state.current && x.state.current !== s1 && x.state.current, 10000, 'the project task');
    await until(() => /Working in the folder now/.test(answerText(s2)), 60000, 'the project answer');
    await until(() => x.state.status.get(s2) === 'idle', 30000, 'the project task to finish');
    const ses2 = x.state.sessions.find((s) => s.id === s2);
    if (!ses2 || ses2._where !== 'project') throw new Error('the task is not in the project');
    await shot('5-project');

    // Back to the chat from the sidebar, while the project stays open: the picture is still there.
    document.querySelector(`#tasks [data-session="${s1}"]`).click();
    await until(() => x.state.current === s1 && document.querySelector('#thread figure.media-card img'), 15000, 'the chat with its picture again');
    if (visible($('mode-chip'))) throw new Error('a chat shows the mode menu');
    // A follow-up in the chat while the project is open: its answer streams in from the chats folder's events.
    await x.send('CHAT-AGAIN one more thing');
    await until(() => /Hello from the gateway/.test(answerText(s1)), 60000, 'the chat answer while a project is open');
    await until(() => x.state.status.get(s1) === 'idle', 30000, 'the chat to finish again');
    steps.push('chat answered while the project is open');
    await shot('6-chat-again');
    return { ok: true, steps, companion };
  } catch (e) {
    await shot('fail');
    return { ok: false, error: String((e && e.message) || e), steps, status: x.state.engine };
  }
})();
