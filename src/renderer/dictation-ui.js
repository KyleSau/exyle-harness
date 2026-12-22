'use strict';
/**
 * Dictation in the message box, as in ChatGPT: the microphone button records, ✓ turns what was said into text in the
 * box (it is not sent), ✕ throws the recording away. Enter finishes, Esc cancels.
 *
 * The speech is turned into text on this device by a Whisper model. How the page reaches the model is its adapter:
 *   desktopAdapter(window.exyle.dictation)  the app downloads it once and runs it in a hidden window (main/dictation.js)
 *   webAdapter({...})                       the browser loads it into a worker (dictation-worker.js) and keeps it cached
 * The same file is in the desktop app (desktop/src/renderer) and on the website (web/public/js); keep them the same.
 *
 * ExyleDictation.attach({ composer, input, button, adapter, worklet }) -> { cancel } | null (null: not supported here)
 *   composer gets the class "dictating" while the strip is shown; the page's CSS hides its own bar then.
 *   worklet: the address of voice-worklet.js (its 'exyle-capture' processor records the microphone).
 */
(function () {
  const RATE = 16000;
  const MAX_SECONDS = 600;
  // The languages the model knows, by their two- or three-letter codes.
  const LANGS = new Set(('en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms cs ro da hu ta no th ur hr bg lt ' +
    'la mi ml cy sk te fa lv bn sr az sl kn et mk br eu is hy ne mn bs kk sq sw gl mr pa si km sn yo so af oc ka be tg sd ' +
    'gu am yi lo uz fo ht ps tk nn mt sa lb my bo tl mg as tt haw ln ha ba jw su').split(' '));
  const SAME = { nb: 'no', iw: 'he', in: 'id', fil: 'tl', jv: 'jw' };

  function supported() {
    return Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.AudioContext &&
      window.AudioWorkletNode && window.Worker && window.WebAssembly);
  }

  /** The person's language for the model, from the browser's or the computer's own setting; English otherwise. */
  function language() {
    const tags = navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language || 'en'];
    for (const tag of tags) {
      let c = String(tag || '').toLowerCase().split('-')[0];
      c = SAME[c] || c;
      if (LANGS.has(c)) return c;
    }
    return 'en';
  }

  const mb = (bytes) => `about ${Math.max(10, Math.round(bytes / 1e7) * 10)} MB`;

  // ------------------------------------------------------------------ the microphone

  /**
   * The microphone at 16,000 samples a second, kept until stop(). Make it inside a click: the browser lets an
   * audio context made there run. The context asks for 16,000 a second itself, so the browser converts the rate;
   * a browser that will not join a microphone to a context at another rate gets its own rate, and the worklet
   * brings it down.
   */
  function recorder(worklet) {
    let ctx = null;
    try {
      ctx = new AudioContext({ sampleRate: RATE });
    } catch {
      ctx = new AudioContext();
    }
    let stream = null;
    let source = null;
    let node = null;
    let meter = null;
    let wave = null;
    let ended = false;
    const pieces = [];
    let count = 0;

    async function start() {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
      if (ended) return void stream.getTracks().forEach((t) => t.stop());
      try {
        source = ctx.createMediaStreamSource(stream);
      } catch {
        ctx.close().catch(() => {});
        ctx = new AudioContext();
        source = ctx.createMediaStreamSource(stream);
      }
      await ctx.audioWorklet.addModule(worklet);
      if (ctx.state === 'suspended') await ctx.resume();
      if (ended) return;
      node = new AudioWorkletNode(ctx, 'exyle-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, processorOptions: { rate: RATE, ms: 100 } });
      node.port.onmessage = (e) => {
        if (ended) return;
        const s = new Int16Array(e.data);
        pieces.push(s);
        count += s.length;
      };
      source.connect(node); // connected to nothing else: the microphone is never played back
      meter = ctx.createAnalyser();
      meter.fftSize = 1024;
      wave = new Float32Array(meter.fftSize);
      source.connect(meter);
    }

    /** How loud it is right now, 0 to 1 on a decibel scale (-60 dB is 0, -12 dB is 1). */
    function level() {
      if (!meter) return 0;
      meter.getFloatTimeDomainData(wave);
      let sum = 0;
      for (let i = 0; i < wave.length; i++) sum += wave[i] * wave[i];
      const db = 20 * Math.log10(Math.sqrt(sum / wave.length) + 1e-9);
      return Math.max(0, Math.min(1, (db + 60) / 48));
    }

    function end() {
      if (ended) return;
      ended = true;
      try {
        if (source) source.disconnect();
        if (node) node.disconnect();
      } catch {}
      if (stream) stream.getTracks().forEach((t) => t.stop());
      ctx.close().catch(() => {});
    }

    /** The whole recording as numbers from -1 to 1, and whether anything in it was louder than room noise. */
    function stop() {
      end();
      const audio = new Float32Array(count);
      let o = 0;
      let loudest = 0;
      for (const p of pieces) {
        let sum = 0;
        for (let i = 0; i < p.length; i++) {
          const v = p[i] / 32768;
          audio[o++] = v;
          sum += v * v;
        }
        loudest = Math.max(loudest, Math.sqrt(sum / (p.length || 1)));
      }
      return { audio, heard: loudest > 0.01 };
    }

    return { start, stop, cancel: end, level, seconds: () => count / RATE, started: () => Boolean(node) };
  }

  // ------------------------------------------------------------------ the strip in the message box

  const ICON_X = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
  const ICON_OK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';

  function attach({ composer, input, button, adapter, worklet }) {
    if (!supported() || !composer || !input || !button || !adapter) {
      if (button) button.hidden = true;
      return null;
    }
    const strip = document.createElement('div');
    strip.className = 'dictation';
    strip.hidden = true;
    strip.setAttribute('role', 'group');
    strip.setAttribute('aria-label', 'Dictation');
    strip.innerHTML =
      `<button type="button" class="dict-x" aria-label="Cancel dictation" title="Cancel (Esc)">${ICON_X}</button>` +
      '<canvas class="dict-wave" aria-hidden="true"></canvas>' +
      '<span class="dict-note" role="status" aria-live="polite"></span>' +
      '<span class="dict-time" aria-label="Recording time">0:00</span>' +
      '<button type="button" class="dict-later">Not now</button>' +
      '<button type="button" class="dict-go">Download and start</button>' +
      `<button type="button" class="dict-ok" aria-label="Done: put the words in the message" title="Done (Enter)">${ICON_OK}</button>`;
    input.insertAdjacentElement('afterend', strip);
    const part = (name) => strip.querySelector(`.dict-${name}`);
    const [x, canvas, note, time, later, go, ok] = ['x', 'wave', 'note', 'time', 'later', 'go', 'ok'].map(part);

    let phase = 'idle'; // asking | recording | finishing | failed
    let rec = null;
    let raf = 0;
    let bars = [];
    let lastBar = 0;
    let selection = null;
    let progress = -1; // how far the model's download or loading is (0..1), -1 when there is nothing to wait for
    let failTimer = 0;
    let wasReadOnly = false;

    const PARTS = {
      asking: [note, later, go],
      recording: [x, canvas, note, time, ok],
      finishing: [x, canvas, note, time, ok],
      failed: [x, note],
    };
    function show(next) {
      phase = next;
      clearTimeout(failTimer);
      const on = new Set(PARTS[next] || []);
      for (const el of [x, canvas, note, time, later, go, ok]) el.hidden = !on.has(el);
      strip.dataset.phase = next;
      strip.hidden = next === 'idle';
      composer.classList.toggle('dictating', next !== 'idle');
      ok.disabled = next !== 'recording';
      // The words go in where the cursor was, so the box takes no typing while it records.
      input.readOnly = next === 'recording' || next === 'finishing' ? true : wasReadOnly;
    }
    function say(text) {
      note.textContent = text || '';
    }
    /** While the model downloads: how far, beside the recording. Once downloaded it still loads, without a number. */
    function sayProgress() {
      const pct = progress >= 0 && progress < 1 ? ` ${Math.floor(progress * 100)}%` : '';
      if (phase === 'recording') say(pct ? `Getting dictation ready…${pct}` : '');
      else if (phase === 'finishing' && progress >= 0) say(`Getting dictation ready…${pct}`);
    }

    function close() {
      cancelAnimationFrame(raf);
      raf = 0;
      if (rec) rec.cancel();
      rec = null;
      bars = [];
      show('idle');
      say('');
      button.setAttribute('aria-pressed', 'false');
      input.focus();
      if (selection) {
        try {
          input.setSelectionRange(selection[0], selection[1]);
        } catch {}
      }
    }
    function fail(text) {
      cancelAnimationFrame(raf);
      raf = 0;
      if (rec) rec.cancel();
      rec = null;
      show('failed');
      say(text);
      x.focus();
      failTimer = setTimeout(() => phase === 'failed' && close(), 6000);
    }

    // The model: downloaded or loaded once, while the first recording runs.
    let preparing = null;
    function prepare() {
      if (!preparing) {
        progress = 0;
        preparing = adapter.prepare((f) => {
          progress = Math.max(progress, Math.min(1, Number(f) || 0));
          sayProgress();
        }).then(() => {
          progress = -1;
          sayProgress();
        }, (e) => {
          preparing = null;
          progress = -1;
          throw e;
        });
        preparing.catch(() => {});
      }
      return preparing;
    }

    async function begin() {
      if (phase !== 'idle' || input.disabled) return;
      wasReadOnly = input.readOnly;
      selection = [input.selectionStart, input.selectionEnd];
      const mine = recorder(worklet); // inside the click
      rec = mine;
      let ask;
      try {
        ask = await adapter.consented();
      } catch {
        ask = { ok: false, text: '' };
      }
      if (rec !== mine) return;
      if (!ask.ok) {
        mine.cancel();
        rec = null;
        show('asking');
        say(ask.text);
        go.focus();
        return;
      }
      record(mine);
    }

    async function record(mine) {
      rec = mine || recorder(worklet); // inside the click on "Download and start"
      const r = rec;
      bars = [];
      progress = -1;
      show('recording');
      say('');
      time.textContent = '0:00';
      button.setAttribute('aria-pressed', 'true');
      prepare().catch(() => {}); // the model gets ready while the person speaks
      sayProgress();
      ok.focus();
      try {
        await r.start();
      } catch (e) {
        if (rec !== r) return;
        const name = e && e.name;
        return fail(name === 'NotAllowedError' || name === 'SecurityError'
          ? 'Microphone access is off. Allow it, then try again.'
          : name === 'NotFoundError' || name === 'OverconstrainedError' ? 'No microphone was found.' : 'The microphone did not start.');
      }
      if (rec !== r) return;
      draw();
    }

    async function done() {
      if (phase !== 'recording' || !rec) return;
      const r = rec;
      rec = null;
      cancelAnimationFrame(raf);
      raf = 0;
      if (!r.started()) {
        r.cancel();
        return close();
      }
      const { audio, heard } = r.stop();
      if (!heard || audio.length < RATE / 4) return fail('Nothing was heard. Check the microphone and try again.');
      show('finishing');
      if (progress >= 0) sayProgress();
      else say('Turning speech into text…');
      try {
        await prepare();
        if (phase !== 'finishing') return;
        say('Turning speech into text…');
        const text = clean(await adapter.transcribe(audio, language()));
        if (phase !== 'finishing') return;
        if (!text) return fail('No words were recognized. Try again a little closer to the microphone.');
        close();
        insert(text);
      } catch (e) {
        if (phase === 'finishing') fail(String((e && e.message) || 'Dictation did not work. Try again.').replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
      }
    }

    function clean(text) {
      const s = String(text || '').replace(/\s+/g, ' ').trim();
      return /^[[(][^\])]*[\])]$/.test(s) ? '' : s; // "[BLANK_AUDIO]", "(music)": nothing said
    }

    function insert(text) {
      const v = input.value;
      let [s, e] = selection || [v.length, v.length];
      if (typeof s !== 'number' || s > v.length) s = v.length;
      if (typeof e !== 'number' || e > v.length || e < s) e = s;
      const before = v.slice(0, s);
      const after = v.slice(e);
      const lead = before && !/\s$/.test(before) ? ' ' : '';
      const trail = after && !/^\s/.test(after) ? ' ' : '';
      input.value = before + lead + text + trail + after;
      const at = (before + lead + text).length;
      input.focus();
      try {
        input.setSelectionRange(at, at);
      } catch {}
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }

    function draw() {
      const r = rec;
      if (!r || phase !== 'recording') return;
      const dpr = window.devicePixelRatio || 1;
      const w = Math.round(canvas.clientWidth * dpr);
      const h = Math.round(canvas.clientHeight * dpr);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      const now = performance.now();
      if (now - lastBar > 60) {
        bars.push(r.level());
        lastBar = now;
      }
      const g = canvas.getContext('2d');
      const step = 5 * dpr;
      const bw = 3 * dpr;
      const max = Math.max(1, Math.floor(w / step));
      if (bars.length > max) bars = bars.slice(bars.length - max);
      g.clearRect(0, 0, w, h);
      g.fillStyle = getComputedStyle(canvas).color;
      for (let i = 0; i < bars.length; i++) {
        const bh = Math.max(bw, bars[i] * h);
        const bx = w - (bars.length - i) * step;
        const by = (h - bh) / 2;
        if (g.roundRect) {
          g.beginPath();
          g.roundRect(bx, by, bw, bh, bw / 2);
          g.fill();
        } else {
          g.fillRect(bx, by, bw, bh);
        }
      }
      const secs = Math.floor(r.seconds());
      time.textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
      if (secs >= MAX_SECONDS) return done();
      raf = requestAnimationFrame(draw);
    }

    button.addEventListener('click', () => begin());
    go.addEventListener('click', () => record());
    later.addEventListener('click', () => close());
    x.addEventListener('click', () => close());
    ok.addEventListener('click', () => done());
    composer.addEventListener('keydown', (e) => {
      if (phase === 'idle') return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
      } else if (e.key === 'Enter' && !e.shiftKey && e.target === input) {
        // Enter in the box finishes instead of sending; on the strip's own buttons it presses them as usual.
        e.preventDefault();
        e.stopPropagation();
        if (phase === 'recording') done();
      }
    }, true);
    composer.addEventListener('submit', (e) => {
      if (phase === 'idle') return;
      e.preventDefault();
      e.stopImmediatePropagation();
    }, true);

    return { cancel: () => phase !== 'idle' && close(), phase: () => phase, strip };
  }

  // ------------------------------------------------------------------ how the page reaches the model

  /** The desktop app: window.exyle.dictation (main/dictation.js) downloads the model once and runs it. */
  function desktopAdapter(api) {
    let onProgress = null;
    api.onProgress((p) => onProgress && p && p.total && onProgress(p.got / p.total));
    return {
      async consented() {
        const s = await api.status();
        return { ok: Boolean(s.ready || s.installing), text: `Dictation runs on this computer. The first time, Exyle downloads a speech model (${mb(s.bytes)}).` };
      },
      async prepare(fn) {
        onProgress = fn;
        try {
          const s = await api.status();
          if (!s.ready) await api.install();
        } finally {
          onProgress = null;
        }
        fn(1); // downloaded; loading it takes a few seconds more
        await api.warm();
      },
      async transcribe(audio, lang) {
        const r = await api.transcribe(audio, lang);
        return (r && r.text) || '';
      },
    };
  }

  /** A worker that runs the model in this page (dictation-worker.js), stopped after ten idle minutes. */
  function workerEngine({ url, config }) {
    let worker = null;
    let ready = null;
    let idle = 0;
    let nextId = 1;
    const waiting = new Map();
    const listeners = new Set();
    const files = new Map();

    function stop(message) {
      clearTimeout(idle);
      if (worker) worker.terminate();
      worker = null;
      ready = null;
      files.clear();
      for (const [, w] of waiting) w.reject(new Error(message || 'Dictation stopped.'));
      waiting.clear();
    }
    function touch() {
      clearTimeout(idle);
      idle = setTimeout(() => stop('Dictation was closed.'), 10 * 60_000);
    }
    function ask(msg, transfer) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        worker.postMessage({ ...msg, id }, transfer || []);
      });
    }
    function start(onProgress) {
      if (onProgress) listeners.add(onProgress);
      if (ready) return ready;
      worker = new Worker(url, { type: 'module' });
      worker.onmessage = (e) => {
        const m = e.data || {};
        if (m.type === 'progress') {
          files.set(m.file, Number(m.loaded) || 0);
          let got = 0;
          files.forEach((n) => (got += n));
          listeners.forEach((fn) => fn(config.total ? got / config.total : 0));
          return;
        }
        if (m.type === 'error' && m.id == null) return stop(m.message);
        const w = waiting.get(m.id);
        if (!w) return;
        waiting.delete(m.id);
        if (m.type === 'error') w.reject(new Error(m.message || 'Dictation did not work.'));
        else w.resolve(m);
      };
      worker.onerror = (e) => stop((e && e.message) || 'Dictation stopped.');
      ready = ask({ type: 'load', ...config });
      ready.then(() => listeners.clear(), () => {
        listeners.clear();
        stop();
      });
      touch();
      return ready;
    }
    async function transcribe(audio, language) {
      await start();
      touch();
      const r = await ask({ type: 'transcribe', audio, language }, [audio.buffer]);
      touch();
      return r.text || '';
    }
    return { start, transcribe, stop };
  }

  /**
   * The website (the chat and /remote): the browser loads the model from huggingface.co at a fixed revision and keeps
   * it cached. The defaults are the site's own files (web/public) and Whisper base, 80 MB, which loads in a few seconds.
   */
  function webAdapter({
    worker = '/js/dictation-worker.js?v=1', runtime = '/vendor/transformers-4.3.2/', model = 'onnx-community/whisper-base',
    revision = '27a07b4b52b3a4c5886134bb4320e93e1a4bbc7c', bytes = 79664191, key = 'exyle.dictation',
  } = {}) {
    const engine = workerEngine({
      url: worker,
      config: {
        runtime, wasm: `${runtime}ort-wasm-simd-threaded.asyncify.wasm`, host: 'https://huggingface.co/',
        template: '{model}/resolve/{revision}/', cache: true, model, revision, dtype: 'q8', threads: 4, total: bytes,
      },
    });
    return {
      async consented() {
        let ok = false;
        try {
          ok = localStorage.getItem(key) === 'ok';
        } catch {}
        return { ok, text: `Dictation runs in this browser. The first time, it downloads a speech model (${mb(bytes)}).` };
      },
      async prepare(fn) {
        try {
          localStorage.setItem(key, 'ok');
        } catch {}
        await engine.start(fn);
      },
      transcribe: (audio, lang) => engine.transcribe(audio, lang),
    };
  }

  window.ExyleDictation = { supported, language, recorder, attach, desktopAdapter, webAdapter, workerEngine };
})();
