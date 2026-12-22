'use strict';
/**
 * A spoken conversation with exyle's voice agent, for the desktop app: the conversation part of the website's
 * web/public/js/voice.js (start() and spoken()), copied with four changes so the two stay easy to compare:
 *   - the microphone worklet is this folder's voice-worklet.js
 *   - the one-time voice address is asked for by the main process (api('voice/start') -> window.exyle.voiceStart),
 *     which holds the account key; the window never sees the key or the address
 *   - the WebSocket to the voice service is opened by the main process too (window.exyleVoiceSocket, voice-panel.js):
 *     this page keeps connect-src 'none', so it can reach nothing on the network itself
 *   - the end of a conversation is told through window.exyle.voiceEnd()
 * The panel around it (the character, the transcript, the buttons) is voice-panel.js.
 */
(function () {
  const WORKLET = 'voice-worklet.js';
  const PCM = /^pcm_(\d{4,5})$/;
  const CONNECT_MS = 15_000;
  // The first words of each call, picked at random and sent as the agent's {{greeting}}; the agent adds who she is.
  const GREETINGS = ['Oh, hey.', 'Well, hello there.', 'Look who showed up.', 'Hey, you.', 'Hi there.'];
  /** Sound waiting to be sent while the network is stuck: past this, new pieces are dropped, not piled up. */
  const BACKLOG = 400_000;

  const supported = () => Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.AudioContext && window.AudioWorkletNode && window.WebSocket);
  const DAY_UP = 'That is today\'s voice time for this account. You can talk again after midnight UTC.';

  /** Tells the server a conversation ended. Sent even while the page is being closed, and never waited for. */
  function saidEnded() {
    try {
      Promise.resolve(window.exyle.voiceEnd()).catch(() => {});
    } catch {}
  }

  function toBase64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  /** 16-bit samples, as the service sends them, into the numbers the browser plays. Null for anything else. */
  function toSamples(base64) {
    let bin;
    try {
      bin = atob(base64);
    } catch {
      return null;
    }
    const n = bin.length >> 1;
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let v = bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8);
      if (v >= 0x8000) v -= 0x10000;
      out[i] = v / 0x8000;
    }
    return out;
  }

  /**
   * One conversation. It must be started from a click, so the browser lets it play sound.
   *   onState({ phase, mode, seconds, muted, reason, text })
   *     phase: 'asking' (for the microphone) -> 'connecting' -> 'live' -> 'ended'
   *     mode while live: 'listening' | 'thinking' (the person finished, the answer has not started) | 'speaking'
   *     reason, once ended: 'you' (hung up), 'time_up', 'host_ended', 'no_connection', 'mic_denied', 'no_mic',
   *     'mic_failed', 'format', or the server's own word with its sentence in `text` ('voice_limit' ...)
   *   onLine({ who: 'you' | 'agent', text, raw, replace })   replace: the agent's last line, cut short
   *   onEvent(ev)   'audio' and 'interrupted', as exyleVoice.on() hands them on
   * Returns { end(), mute(on), state(), levels() }.
   */
  function start({ api, onState = () => {}, onLine = () => {}, onEvent = () => {} }) {
    const s = { phase: 'asking', mode: 'listening', seconds: 0, muted: false, reason: '', text: '' };
    const counts = { sent: 0, played: 0, dropped: 0, pongs: 0, interruptions: 0 };
    let over = false;
    let stream = null;
    let ctx = null;
    let source = null;
    let node = null;
    let ws = null;
    let out = null; // where the agent's sound goes; replaced at each interruption so the old sound can fade
    let mix = null; // every out's sound, joined to nothing that is heard: what the character's mouth and the meter read
    let meterOut = null;
    let meterIn = null;
    let thinking = 0; // how long 'thinking' may last without an answer
    let playing = new Set();
    let playAt = 0;
    let cut = 0; // sound older than this was interrupted and is not played
    let rateOut = 16000;
    let startedAt = 0;
    let lastSpeechAt = 0;
    const silenceMs = 180_000;
    let maxSeconds = 0;
    let lastOfDay = false; // this conversation was given all that was left of the account's day
    let begun = false; // the server handed out an address, so it is told when this ends
    let ticker = 0;
    let waiting = 0;
    const tell = () => onState({ ...s });

    function cleanup() {
      clearInterval(ticker);
      clearTimeout(waiting);
      clearTimeout(thinking);
      if (ws) {
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        try {
          ws.close(1000);
        } catch {}
      }
      if (node) node.port.onmessage = null;
      for (const src of playing) {
        try {
          src.stop();
        } catch {}
      }
      playing.clear();
      try {
        if (source) source.disconnect();
        if (node) node.disconnect();
        if (mix) mix.disconnect();
      } catch {}
      if (stream) for (const t of stream.getTracks()) t.stop(); // the browser's microphone light goes off here
      if (ctx) ctx.close().catch(() => {});
    }

    function finish(reason, text = '') {
      if (over) return;
      over = true;
      if (begun) saidEnded();
      s.phase = 'ended';
      s.reason = reason;
      s.text = text;
      cleanup();
      tell();
    }

    const setMode = (mode) => {
      if (s.mode === mode) return;
      s.mode = mode;
      tell();
    };

    function newOut() {
      const g = ctx.createGain();
      g.connect(ctx.destination);
      if (mix) g.connect(mix);
      return g;
    }

    /** How loud a meter's sound is now, 0..1 (the root of the mean square, scaled so speech reaches about 1). */
    const buf = new Float32Array(512);
    function loudness(an) {
      if (!an || over) return 0;
      an.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      return Math.min(1, Math.sqrt(sum / buf.length) * 4);
    }

    function play(base64) {
      const samples = toSamples(base64);
      if (!samples || !samples.length) return;
      const buf = ctx.createBuffer(1, samples.length, rateOut);
      buf.getChannelData(0).set(samples);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(out);
      const at = Math.max(ctx.currentTime + 0.03, playAt);
      src.start(at);
      playAt = at + buf.duration;
      const mine = playing;
      mine.add(src);
      src.onended = () => {
        mine.delete(src);
        if (mine === playing && !playing.size && !over) setMode('listening');
      };
      counts.played += 1;
      clearTimeout(thinking);
      setMode('speaking');
    }

    /** The person spoke over the agent: what is playing fades out quickly, and what was queued is dropped. */
    function interrupt(eventId) {
      counts.interruptions += 1;
      if (Number.isFinite(eventId)) cut = eventId;
      const old = out;
      const olds = playing;
      playing = new Set();
      playAt = 0;
      out = newOut();
      try {
        old.gain.setValueAtTime(old.gain.value, ctx.currentTime);
        old.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.05);
      } catch {}
      setTimeout(() => {
        for (const src of olds) {
          try {
            src.stop();
          } catch {}
        }
        try {
          old.disconnect();
        } catch {}
      }, 90);
      clearTimeout(thinking);
      setMode('listening');
      onEvent({ type: 'interrupted' });
    }

    const say = (obj) => {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
    };

    function hear(buffer) {
      if (over || s.phase !== 'live' || !ws || ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount > BACKLOG) return;
      ws.send(JSON.stringify({ user_audio_chunk: toBase64(new Uint8Array(buffer)) }));
      counts.sent += 1;
    }

    function begin(meta) {
      const speaks = PCM.exec(String((meta && meta.agent_output_audio_format) || ''));
      const hears = PCM.exec(String((meta && meta.user_input_audio_format) || ''));
      if (!speaks || !hears) return finish('format');
      rateOut = Number(speaks[1]);
      clearTimeout(waiting);
      try {
        mix = ctx.createGain();
        meterOut = ctx.createAnalyser();
        meterOut.fftSize = 512;
        mix.connect(meterOut);
      } catch {
        mix = meterOut = null;
      }
      out = newOut();
      node = new AudioWorkletNode(ctx, 'exyle-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, processorOptions: { rate: Number(hears[1]), ms: 100 } });
      node.port.onmessage = (e) => hear(e.data);
      if (s.muted) node.port.postMessage({ muted: true });
      source = ctx.createMediaStreamSource(stream);
      source.connect(node); // the node is connected to nothing: the microphone is never played back
      try {
        meterIn = ctx.createAnalyser();
        meterIn.fftSize = 512;
        source.connect(meterIn);
      } catch {
        meterIn = null;
      }
      s.phase = 'live';
      lastSpeechAt = startedAt = Date.now();
      ticker = setInterval(() => {
        const at = Date.now();
        const now = Math.floor((at - startedAt) / 1000);
        if (maxSeconds > 0 && now >= maxSeconds) return finish('time_up', lastOfDay ? DAY_UP : '');
        if (at - lastSpeechAt >= silenceMs) return finish('silence');
        const remaining = Math.ceil((silenceMs - (at - lastSpeechAt)) / 1000);
        s.idleLeft = remaining <= 20 ? remaining : 0;
        if (now !== s.seconds) {
          s.seconds = now;
          tell();
        }
      }, 250);
      tell();
      if (mix) onEvent({ type: 'audio', context: ctx, node: mix });
    }

    function got(m) {
      if (!m || typeof m !== 'object') return;
      if (m.type === 'conversation_initiation_metadata') return void (s.phase === 'connecting' && begin(m.conversation_initiation_metadata_event));
      if (m.type === 'ping') {
        const id = m.ping_event && m.ping_event.event_id;
        say({ type: 'pong', event_id: id });
        counts.pongs += 1;
        return;
      }
      if (s.phase !== 'live') return;
      if (m.type === 'audio') {
        const a = m.audio_event || {};
        if (Number(a.event_id) < cut) {
          counts.dropped += 1;
          return;
        }
        return play(String(a.audio_base_64 || ''));
      }
      if (m.type === 'interruption') return interrupt(Number(m.interruption_event && m.interruption_event.event_id));
      if (m.type === 'user_transcript') {
        const t = String((m.user_transcription_event && m.user_transcription_event.user_transcript) || '').trim();
        if (t) {
          const id = m.user_transcription_event.event_id;
          if (id != null && speechIds.has(id)) return;
          if (id != null) speechIds.add(id);
          // Only fresh user speech resets the clock. An agent's own voice,
          // keepalives, tools and a muted microphone never extend a silent call.
          if (!s.muted && s.phase === 'live') {
            lastSpeechAt = Date.now();
            s.idleLeft = 0;
          }
          awaitSpeech = false;
          onLine({ who: 'you', text: t, raw: t });
          if (s.mode !== 'speaking') {
            // The answer is being made. If no sound comes, back to listening.
            clearTimeout(thinking);
            thinking = setTimeout(() => s.mode === 'thinking' && !over && setMode('listening'), 8000);
            setMode('thinking');
          }
        }
        return;
      }
      if (m.type === 'agent_response') {
        const raw = String((m.agent_response_event && m.agent_response_event.agent_response) || '').trim();
        const t = spoken(raw);
        if (t) onLine({ who: 'agent', text: t, raw });
        return;
      }
      if (m.type === 'agent_response_correction') {
        const raw = String((m.agent_response_correction_event && m.agent_response_correction_event.corrected_agent_response) || '').trim();
        const t = spoken(raw);
        if (t) onLine({ who: 'agent', text: t, raw, replace: true });
        return;
      }
      // The agent asked this page to run a tool.
      if (m.type === 'client_tool_call' && m.client_tool_call && m.client_tool_call.tool_call_id) void runTool(m.client_tool_call);
    }

    /**
     * A tool the agent asked for (client_tool_call): run it on this page (window.exyleVoiceTools, set by chat.js) and
     * send back the words the agent answers with, so it does not wait. Only the tools named here are run, one at a
     * time; anything else is answered with an error.
     */
    // make_video starts a video from the newest picture and answers at once (the video takes minutes); it is a
    // client tool on the agent only once the owner adds it there.
    const TOOLS = ['create_image', 'write_text', 'make_video', 'web_search'];
    const toolIds = new Set();
    const speechIds = new Set();
    let awaitSpeech = false;
    let tooling = false;
    async function runTool(call) {
      const id = call.tool_call_id;
      const name = String(call.tool_name || '');
      const search = name === 'web_search';
      if (typeof id !== 'string' || toolIds.has(id)) return;
      toolIds.add(id); // Retransmission must never initiate a second action.
      const reply = (text, error) => {
        let result = String(text);
        // Preserve JSON boundaries. Only search needs more space than a status message.
        if (search && result.length > 2500) {
          result = 'Search result too long. Do not retry.';
          error = true;
        }
        say({ type: 'client_tool_result', tool_call_id: id, result: search ? result : result.slice(0, 400), is_error: Boolean(error) });
      };
      if (awaitSpeech) return reply('Wait for a new request from the person before using another tool.', true);
      const run = window.exyleVoiceTools && window.exyleVoiceTools[name];
      if (!TOOLS.includes(name) || typeof run !== 'function') return reply('This tool is not available here.', true);
      if (tooling) return reply('One thing at a time. Wait for the first one to finish.', true);
      tooling = true;
      // Consume before awaiting. A new utterance during a slow request belongs to the next turn.
      awaitSpeech = true;
      onEvent({ type: 'tool', name, phase: 'start' });
      clearTimeout(thinking); // a picture takes longer than the wait for a first sound
      if (s.mode !== 'speaking') setMode('thinking');
      let out;
      try {
        out = await run(call.parameters && typeof call.parameters === 'object' ? call.parameters : {});
      } catch {
        out = { ok: false, text: 'That did not work.' };
      }
      tooling = false;
      if (over) return;
      onEvent({ type: 'tool', name, phase: 'end', ok: Boolean(out && out.ok) });
      reply((out && out.text) || 'Done.', !(out && out.ok));
    }

    async function run() {
      // Made inside the click, before anything is waited for, so the browser lets it play.
      ctx = new AudioContext();
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
      } catch (e) {
        const name = e && e.name;
        return finish(name === 'NotAllowedError' || name === 'SecurityError' ? 'mic_denied' : name === 'NotFoundError' || name === 'OverconstrainedError' ? 'no_mic' : 'mic_failed');
      }
      if (over) return void stream.getTracks().forEach((t) => t.stop());
      try {
        await ctx.audioWorklet.addModule(WORKLET);
        if (ctx.state === 'suspended') await ctx.resume();
      } catch {
        return finish('mic_failed');
      }
      if (over) return;
      s.phase = 'connecting';
      tell();
      let door;
      try {
        door = await api('voice/start', { adult: true, consent: 'voice-v1' });
      } catch (e) {
        return finish(e.code || 'no_connection', e.code ? e.message : '');
      }
      begun = true;
      if (over) return void saidEnded();
      maxSeconds = Number(door.max_seconds) || 0;
      lastOfDay = Boolean(door.exyle && door.exyle.last_of_day);
      try {
        ws = window.exyleVoiceSocket(door);
      } catch {
        return finish('no_connection');
      }
      waiting = setTimeout(() => finish('no_connection'), CONNECT_MS);
      ws.onopen = () => say({ type: 'conversation_initiation_client_data', dynamic_variables: { greeting: GREETINGS[Math.floor(Math.random() * GREETINGS.length)] } });
      ws.onmessage = (e) => {
        let m = null;
        try {
          m = JSON.parse(e.data);
        } catch {
          return;
        }
        got(m);
      };
      ws.onclose = () => finish(s.phase === 'live' ? 'host_ended' : 'no_connection');
    }

    run().catch(() => finish('mic_failed'));

    return {
      end: () => finish('you'),
      mute(on) {
        s.muted = Boolean(on);
        if (node) node.port.postMessage({ muted: s.muted });
        if (!over) tell();
      },
      state: () => ({ ...s, counts: { ...counts }, rateOut, context: ctx ? ctx.state : 'none', mic: stream ? stream.getTracks().map((t) => t.readyState).join(',') : 'none' }),
      levels: () => ({ agent: loudness(meterOut), you: s.muted ? 0 : loudness(meterIn) }),
    };
  }

  /**
   * The words of a line without its stage directions: the agent writes how a line is said in brackets
   * ("[warmly] Hi there") for the voice to act, and they are not shown. Short bracketed words only, so a line
   * that talks about brackets keeps them.
   */
  function spoken(text) {
    return String(text || '')
      .replace(/\[[a-z][a-z' -]{0,28}\]\s*/gi, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  // ---------------------------------------------------------------- the panel

  window.exyleVoiceCore = { start, spoken, supported };
})();
