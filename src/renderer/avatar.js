'use strict';
/**
 * exyle desktop: a copy of the website's web/public/js/avatar.js. Changed only where it finds things: the libraries
 * are this folder's vendor copies, and the character file is the one the app keeps on this computer, served by the
 * main process (<userData>/avatars/default.vrm, never in the repository: its licence is for local use). With no
 * file there the voice panel shows the orb, as the website does without one.
 *
 * The voice companion's character: a 3D model (a VRM file, 1.0 or 0.x) drawn by LivLiv Player on a transparent
 * canvas, from the head to the hips. LivLiv, three.js and three-vrm are copies in /vendor (see /vendor/README.txt),
 * loaded only when a character is first shown, so the chat page costs nothing more until someone talks.
 *
 * Kept apart, so that each can change alone:
 *   CHARACTER   what it is: the model file, its credit line, the largest file taken            (appearance)
 *   RENDER      how hard the computer works: pixel density and frames a second                 (rendering)
 *   MOODS       how each state looks: an expression, where it looks, a small move              (animation)
 *   FEELINGS    a passing feeling over the state: happy, surprised, puzzled ...                 (expressions)
 *   LIPS        how the mouth follows the voice                                                 (lip sync)
 *   CUES        which stage directions and words in the agent's lines bring a feeling           (personality)
 * The conversation is voice.js; where the character sits and what the person chose is companion.js.
 *
 * window.exyleAvatar:
 *   CHARACTER, RENDER, MOODS, FEELINGS, LIPS, CUES     the tables above (companion.js and the test page read them)
 *   webgl()                     whether this browser can draw it at all (WebGL2)
 *   libraries()                 loads LivLiv, three.js and three-vrm now (create() does it when needed)
 *   fetchModel(url)             the model file as a Blob, kept in the browser's cache after the first download
 *   create(canvas, options)     -> Promise of a character:
 *     load(source)              a URL, File or Blob; -> { name, meta, expressions }. meta is the file's own words:
 *                               show it with textContent only
 *     state(name)               IDLE, LISTENING, THINKING, SPEAKING or ERROR: the look it rests in
 *     feel(name, strength, ms)  HAPPY, SURPRISED, CONFUSED, SAD, SHY or WARM for a moment, over the state. This is
 *                               where feelings from the model's own answers (a future `emotion` field) go in too
 *     wave(ms)                  she waves her right hand for a moment (a hello)
 *     cue(line)                 the feeling an agent line asks for, if any, shown (returns its name or '')
 *     listen(context, node)     the mouth follows the sound at node, read in the audio context that plays it
 *     quiet()                   the mouth closes smoothly and stops following
 *     pause(), play(), resize(), dispose()
 *     info()                    for the test page: frames a second, sizes, expressions, mouth shapes, the file's terms
 *     player                    the LivLiv player itself, for the test page
 */
(function () {
  const VENDOR = './vendor/livliv-0.7.2/';

  const CHARACTER = {
    // Put an authorized model here (see docs). A site without one shows the orb instead.
    model: 'exyle-media://avatar/default.vrm',
    // Shown small under the character when not empty, for a model whose terms ask for a credit.
    credit: 'Model by reona',
    // Files larger than this are not loaded (a full VRoid character is about 10 to 30 MB).
    maxBytes: 64 * 1024 * 1024,
    // Change it when the model file changes, so browsers that kept the old one fetch the new one.
    version: 1,
  };

  const RENDER = {
    desktop: { maxPixelRatio: 2, maxFrameRate: 60 },
    phone: { maxPixelRatio: 1.5, maxFrameRate: 30 },
    // After frames come slowly for a while (an old laptop, a busy phone): fewer pixels and frames.
    slow: { maxPixelRatio: 1, maxFrameRate: 30 },
    // How slow is slow: below this share of the frame rate asked for, over two checks two seconds apart.
    slowShare: 0.6,
  };

  // expression: a VRM preset (happy, angry, sad, relaxed, surprised); smile: LivLiv's smile, 0..1;
  // look: where the eyes go, [x, y] each -1..1 from the canvas center (null: they follow the pointer).
  /**
   * The arms. LivLiv lowers them once when a model loads (69 degrees from the T-pose) and never moves them again,
   * which looks like a stiff A-pose. This is how they hang and move instead: radians from the T-pose for the upper
   * arm (about 1.57 is straight down) and a bend of the elbow, a slow sway, and a small gesture while she speaks.
   */
  // The wave: the right arm comes up and out, the forearm points up and swings, then it comes back down.
  const WAVE = { back: 0.9, down: 0.07, z: -0.25, roll: -1.15, elbow: 1.35, swing: 0.4, hertz: 2.1, ease: 5 };
  const ARMS = { down: 1.38, elbow: 0.42, sway: 0.035, swaySeconds: 5.2, gesture: 0.34, gestureElbow: 0.28, ease: 6 };

  const MOODS = {
    IDLE: { expression: null, weight: 0, smile: 0.1, look: null },
    LISTENING: { expression: 'relaxed', weight: 0.22, smile: 0.25, look: [0, 0.04] },
    THINKING: { expression: 'relaxed', weight: 0.12, smile: 0.05, look: [0.42, 0.38] },
    SPEAKING: { expression: null, weight: 0, smile: 0.28, look: [0, 0.02] },
    ERROR: { expression: 'sad', weight: 0.45, smile: 0, look: [0, -0.18], act: ['shake', 0.35] },
  };

  const FEELINGS = {
    HAPPY: { expression: 'happy', weight: 1, ms: 2600, act: ['nod', 0.45] },
    WARM: { expression: 'happy', weight: 0.35, ms: 2400 },
    SURPRISED: { expression: 'surprised', weight: 1, ms: 1800, act: ['hop', 0.45] },
    CONFUSED: { expression: 'sad', weight: 0.18, ms: 2200, act: ['tilt', 0.9] },
    SAD: { expression: 'sad', weight: 0.5, ms: 2600 },
    SHY: { expression: 'relaxed', weight: 0.4, ms: 2200, act: ['shy', 0.7] },
  };

  const LIPS = {
    gain: 1, // the mouth's sensitivity; the model's own `mouth` feel setting multiplies it
    motion: 1, // how much the voice moves the head while it talks (0: the mouth only)
    // Over a feeling while it talks, an expression is held to this, so the mouth shapes still show.
    expressionWhileTalking: 0.45,
  };

  // Each line the agent says is read once, first match wins. The agent writes how a line is said in brackets
  // ("[laughs]"); the voice acts them and the page shows the line without them.
  const CUES = [
    [/\[(?:laugh|laughs|laughing|giggles?|giggling|chuckles?|happy|excited|cheerful|playful|delighted|joyful)\]|\b(?:haha+|hehe+)\b/i, 'HAPPY'],
    [/\[(?:surprised|gasps?|shocked|amazed|astonished)\]|^(?:oh wow|wow|whoa)\b/i, 'SURPRISED'],
    [/\[(?:confused|curious|thoughtful|puzzled|unsure|hesitant|hmm+)\]/i, 'CONFUSED'],
    [/\[(?:sad|sighs?|sighing|sorry|apologetic|disappointed)\]/i, 'SAD'],
    [/\[(?:shy|embarrassed|blush|blushes|blushing)\]/i, 'SHY'],
    [/\[(?:warmly|softly|gently|smiles?|smiling|kindly)\]/i, 'WARM'],
  ];

  let webglKnown = null;
  /** Whether this browser draws WebGL2. Asked once; the test canvas is let go at once. */
  function webgl() {
    if (webglKnown !== null) return webglKnown;
    try {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl2');
      webglKnown = Boolean(gl);
      const lose = gl && gl.getExtension('WEBGL_lose_context');
      if (lose) lose.loseContext();
    } catch {
      webglKnown = false;
    }
    return webglKnown;
  }

  const CACHE = 'exyle-character';
  /**
   * The model file as a Blob. The first download is kept in the browser's cache (Cache Storage), and asked about
   * again with a HEAD request each time: a file that changed size, or a new CHARACTER.version, is fetched again.
   * Rejects with code 'no_model' when the site has none, 'too_big' past CHARACTER.maxBytes.
   * onFound(): called once the site has answered that the file is there, before it is read or downloaded (the chat
   * page starts loading the 3D libraries then, so a site without a character never downloads them).
   */
  async function fetchModel(url, { version = CHARACTER.version, onFound = null } = {}) {
    const fail = (code, message) => Object.assign(new Error(message), { code });
    const key = new URL(url, location.href);
    key.searchParams.set('character', String(version));
    let head;
    try {
      head = await fetch(url, { method: 'HEAD', credentials: 'same-origin', cache: 'no-store' });
    } catch {
      throw fail('no_connection', 'The character could not be fetched.');
    }
    if (!head.ok) throw fail('no_model', 'This site has no character file.');
    const size = Number(head.headers.get('content-length')) || 0;
    if (size > CHARACTER.maxBytes) throw fail('too_big', 'The character file is too large.');
    if (onFound) {
      try {
        onFound();
      } catch {}
    }
    let cache = null;
    try {
      cache = await caches.open(CACHE);
    } catch {
      cache = null; // no Cache Storage (an http page that is not this computer's own): download each time
    }
    if (cache) {
      try {
        const hit = await cache.match(key.href);
        if (hit && (!size || Number(hit.headers.get('x-size')) === size)) return await hit.blob();
      } catch {}
    }
    const res = await fetch(url, { credentials: 'same-origin' });
    if (!res.ok) throw fail('no_model', 'This site has no character file.');
    const blob = await res.blob();
    if (blob.size > CHARACTER.maxBytes) throw fail('too_big', 'The character file is too large.');
    if (cache) {
      try {
        // One kept copy: older versions are dropped first.
        for (const req of await cache.keys()) await cache.delete(req);
        await cache.put(key.href, new Response(blob, { headers: { 'content-type': 'model/gltf-binary', 'x-size': String(blob.size) } }));
      } catch {}
    }
    return blob;
  }

  /**
   * A phone has far less graphics memory than a computer: this file holds about 50 million pixels of pictures (about
   * 260 MB once on the graphics card), which can make a phone's browser drop the page or the drawing. So on a phone the
   * big pictures inside the file are scaled down to `maxSide` before the character is made. Nothing is sent anywhere
   * and the file on the site is not changed. The result is kept in the browser's cache, so it is done once. Any
   * surprise (an unknown layout, a picture that does not decode) hands back the file as it came.
   */
  async function lighten(blob, maxSide = 1024, version = CHARACTER.version) {
    const key = new URL(CHARACTER.model, location.href);
    key.searchParams.set('character', String(version));
    key.searchParams.set('lite', String(maxSide));
    let cache = null;
    try {
      cache = await caches.open(CACHE);
      const hit = await cache.match(key.href);
      if (hit) return await hit.blob();
    } catch {
      cache = null;
    }
    try {
      // A browser that never answers (a picture that will not decode) must not hold the character back: give it 12 s.
      let timer = 0;
      const out = await Promise.race([shrinkGlb(blob, maxSide), new Promise((res) => (timer = setTimeout(() => res(blob), 12_000)))]);
      clearTimeout(timer);
      if (out === blob) return blob;
      if (cache) {
        try {
          await cache.put(key.href, new Response(out, { headers: { 'content-type': 'model/gltf-binary' } }));
        } catch {}
      }
      return out;
    } catch {
      return blob;
    }
  }

  async function shrinkGlb(blob, maxSide) {
    const buf = await blob.arrayBuffer();
    const dv = new DataView(buf);
    if (buf.byteLength < 20 || dv.getUint32(0, true) !== 0x46546c67 || dv.getUint32(4, true) !== 2) return blob;
    const jsonLen = dv.getUint32(12, true);
    if (dv.getUint32(16, true) !== 0x4e4f534a) return blob;
    const json = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 20, jsonLen)));
    const binHead = 20 + jsonLen;
    if (binHead + 8 > buf.byteLength || dv.getUint32(binHead + 4, true) !== 0x004e4942) return blob;
    const bin = new Uint8Array(buf, binHead + 8, dv.getUint32(binHead, true));
    const views = json.bufferViews || [];
    if (!views.length || (json.buffers || []).length !== 1 || views.some((v) => (v.buffer || 0) !== 0)) return blob;
    const replaced = new Map(); // bufferView index -> new bytes
    for (const img of json.images || []) {
      if (img.bufferView === undefined || !/^image\/(png|jpeg)$/.test(img.mimeType || '')) continue;
      const v = views[img.bufferView];
      const bytes = bin.subarray(v.byteOffset || 0, (v.byteOffset || 0) + v.byteLength);
      const src = new Blob([bytes], { type: img.mimeType });
      // As stored, without a colour change, where the browser allows asking for that.
      const bmp = await createImageBitmap(src, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' }).catch(() => createImageBitmap(src));
      const big = Math.max(bmp.width, bmp.height);
      if (big <= maxSide) {
        bmp.close();
        continue;
      }
      const k = maxSide / big;
      const w = Math.max(1, Math.round(bmp.width * k));
      const h = Math.max(1, Math.round(bmp.height * k));
      const cv = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
      const g = cv.getContext('2d');
      g.imageSmoothingQuality = 'high';
      g.drawImage(bmp, 0, 0, w, h);
      bmp.close();
      const png = cv.convertToBlob ? await cv.convertToBlob({ type: 'image/png' }) : await new Promise((res) => cv.toBlob(res, 'image/png'));
      if (!png) return blob;
      img.mimeType = 'image/png';
      replaced.set(img.bufferView, new Uint8Array(await png.arrayBuffer()));
    }
    if (!replaced.size) return blob;
    // Lay the pieces out again, in their old order, each on a 4-byte boundary.
    const order = views.map((v, i) => i).sort((a, b) => (views[a].byteOffset || 0) - (views[b].byteOffset || 0));
    const parts = [];
    let at = 0;
    for (const i of order) {
      const v = views[i];
      const data = replaced.get(i) || bin.subarray(v.byteOffset || 0, (v.byteOffset || 0) + v.byteLength);
      v.byteOffset = at;
      v.byteLength = data.byteLength;
      parts.push(data);
      const pad = (4 - (data.byteLength % 4)) % 4;
      at += data.byteLength;
      if (pad) {
        parts.push(new Uint8Array(pad));
        at += pad;
      }
    }
    json.buffers[0].byteLength = at;
    const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
    const jsonPad = (4 - (jsonBytes.byteLength % 4)) % 4;
    const jsonChunk = jsonBytes.byteLength + jsonPad;
    const total = 12 + 8 + jsonChunk + 8 + at;
    const head = new ArrayBuffer(20);
    const hv = new DataView(head);
    hv.setUint32(0, 0x46546c67, true);
    hv.setUint32(4, 2, true);
    hv.setUint32(8, total, true);
    hv.setUint32(12, jsonChunk, true);
    hv.setUint32(16, 0x4e4f534a, true);
    const binHeadBytes = new ArrayBuffer(8);
    const bh = new DataView(binHeadBytes);
    bh.setUint32(0, at, true);
    bh.setUint32(4, 0x004e4942, true);
    return new Blob([head, jsonBytes, new Uint8Array(jsonPad).fill(0x20), binHeadBytes, ...parts], { type: 'model/gltf-binary' });
  }

  let libs = null;
  /** LivLiv and what its lip sync is made of, loaded once (the first character asks; the test page may ask sooner). */
  function libraries() {
    if (!libs) {
      libs = Promise.all([import(VENDOR + 'body.js'), import(VENDOR + 'vrm.js'), import(VENDOR + 'voice.js'), import(VENDOR + 'chunks/talk-D7WPm-Bp.js'), import(VENDOR + 'chunks/feel-SMCmvFPu.js')]).then(
        ([body, vrm, voice, talk, feel]) => {
          // The voice meter and the talking motion LivLiv's own startLipSync is made of (dist/voice.js imports them
          // under these names). They are read in the audio context that plays the voice (see listen()). If a newer
          // copy names them differently, startLipSync on a stream of that sound is used instead.
          const Meter = typeof talk.l === 'function' && typeof talk.l.prototype.read === 'function' ? talk.l : null;
          const Motion = typeof talk.t === 'function' && typeof talk.t.prototype.update === 'function' ? talk.t : null;
          const mouthFeel = typeof feel.t === 'function' ? feel.t : () => 1;
          return { BodyPlayer: body.BodyPlayer, VrmBody: vrm.VrmBody, startLipSync: voice.startLipSync, Meter, Motion, mouthFeel };
        },
        (e) => {
          libs = null; // a failed download can be tried again later
          throw e;
        },
      );
    }
    return libs;
  }

  const clamp01 = (n) => Math.max(0, Math.min(1, Number(n) || 0));

  async function create(canvas, { phone = false, follow = 'page' } = {}) {
    const L = await libraries();
    const ratio = Math.max(1, window.devicePixelRatio || 1);
    let render = phone ? RENDER.phone : RENDER.desktop;
    const body = new L.VrmBody();
    const player = new L.BodyPlayer(canvas, body, {
      maxPixelRatio: Math.min(render.maxPixelRatio, ratio),
      maxFrameRate: render.maxFrameRate,
      followPointer: follow,
      renderWhenHidden: false,
    });

    let mood = 'IDLE';
    let feeling = null; // { name, until }
    let feelTimer = 0;
    let expressionNow = { id: null, weight: 0 };
    let smileTarget = MOODS.IDLE.smile;
    let mouth = null; // the lip sync now: { stop(), close() }
    let speaking = false;
    let disposed = false;
    let onLost = null;

    // Frames a second, and fewer pixels when they come slowly.
    let frames = 0;
    let fps = 0;
    let slowChecks = 0;
    let lastCount = performance.now();
    player.onFrame = () => {
      frames += 1;
      const now = performance.now();
      if (now - lastCount < 2000) return;
      fps = (frames * 1000) / (now - lastCount);
      frames = 0;
      lastCount = now;
      if (render !== RENDER.slow && player.playing && !document.hidden && fps < render.maxFrameRate * RENDER.slowShare) {
        slowChecks += 1;
        if (slowChecks >= 2) {
          render = RENDER.slow;
          player.maxPixelRatio = Math.min(render.maxPixelRatio, ratio);
          player.maxFrameRate = render.maxFrameRate;
        }
      } else slowChecks = 0;
    };
    player.onContextLost = () => {
      if (onLost) onLost();
    };

    // The arms hang closer to the body, sway a little, and lift a little with the voice. Written every frame, before
    // the frame is drawn (the library moves only the head, neck and spine).
    let gesture = 0;
    let waveUntil = 0;
    let waveAmount = 0;
    let camBase = null; // the camera's own place, kept while the view is drawn back to show the hand
    const armsDriver = player.use({
      order: 5,
      update(frame) {
        const vrm = body.vrm;
        if (!vrm || !vrm.humanoid) return;
        const node = (n) => vrm.humanoid.getNormalizedBoneNode(n);
        const lu = node('leftUpperArm');
        const ru = node('rightUpperArm');
        if (!lu || !ru) return;
        const talk = mouth ? Math.min(1, mouth.level() * 1.6) : 0;
        gesture += (talk - gesture) * Math.min(1, frame.dt * ARMS.ease);
        const t = performance.now() / 1000;
        const f = body.flip || 1;
        const sway = Math.sin((t / ARMS.swaySeconds) * Math.PI * 2) * ARMS.sway;
        const swayR = Math.sin((t / ARMS.swaySeconds) * Math.PI * 2 + 1.9) * ARMS.sway;
        const lift = gesture * ARMS.gesture;
        waveAmount += ((performance.now() < waveUntil ? 1 : 0) - waveAmount) * Math.min(1, frame.dt * WAVE.ease);
        const w = waveAmount;
        // The framing is the head and shoulders: draw the camera back while she waves, so the hand is in the picture.
        const cam = body.camera;
        if (cam) {
          if (w > 0.002 && !camBase) camBase = { y: cam.position.y, z: cam.position.z };
          if (camBase) {
            const k = w > 0.002 ? w : 0;
            cam.position.z = camBase.z * (1 + WAVE.back * k);
            cam.position.y = camBase.y - WAVE.down * k;
            if (!k) camBase = null;
          }
        }
        lu.rotation.set(0, 0, -f * (ARMS.down - lift - sway));
        ru.rotation.set(WAVE.roll * w * f, 0, f * ((ARMS.down - lift * 0.8 - swayR) * (1 - w) + WAVE.z * w));
        const ll = node('leftLowerArm');
        const rl = node('rightLowerArm');
        if (ll) ll.rotation.set(0, -(ARMS.elbow + gesture * ARMS.gestureElbow + sway * 2), 0);
        if (rl) rl.rotation.set(0, (ARMS.elbow + gesture * ARMS.gestureElbow * 0.8 + swayR * 2) * (1 - w) + (WAVE.elbow + Math.sin((performance.now() / 1000) * WAVE.hertz * Math.PI * 2) * WAVE.swing) * w, 0);
      },
    });

    // The smile eases toward the mood's own, and holds back while a feeling shows.
    const easeSmile = player.use({
      order: 0,
      update(frame) {
        const p = player.params;
        p.smile += (smileTarget - p.smile) * Math.min(1, frame.dt * 4);
      },
    });

    function express(id, weight) {
      const w = speaking ? Math.min(weight, LIPS.expressionWhileTalking) : weight;
      if (expressionNow.id === id && Math.abs(expressionNow.weight - w) < 0.02) return;
      expressionNow = { id, weight: w };
      if (!id || w <= 0) return void player.setExpression(null);
      if (!player.setExpression(id, w)) player.setExpression(null); // a model without it rests neutral
    }

    function showMood() {
      const m = MOODS[mood] || MOODS.IDLE;
      smileTarget = m.smile;
      if (!feeling) express(m.expression, m.weight);
      if (m.look) player.lookAt(m.look[0], m.look[1]);
      else player.lookAt(null);
    }

    function state(name) {
      const next = MOODS[name] ? name : FEELINGS[name] ? null : 'IDLE';
      if (next === null) return feel(name);
      speaking = next === 'SPEAKING';
      const changed = next !== mood;
      mood = next;
      showMood();
      if (changed && MOODS[next].act) player.act(MOODS[next].act[0], MOODS[next].act[1]);
      return mood;
    }

    function feel(name, strength = 1, ms) {
      const f = FEELINGS[name];
      if (!f) return '';
      clearTimeout(feelTimer);
      feeling = { name };
      express(f.expression, f.weight * clamp01(strength));
      if (f.act) player.act(f.act[0], f.act[1] * clamp01(strength));
      feelTimer = setTimeout(() => {
        feeling = null;
        if (!disposed) showMood();
      }, Number.isFinite(ms) ? ms : f.ms);
      return name;
    }

    function cue(line) {
      const text = String(line || '');
      for (const [re, name] of CUES) if (re.test(text)) return feel(name);
      // A question tilts the head a little.
      if (/\?\s*$/.test(text)) player.act('tilt', 0.35);
      return '';
    }

    /**
     * The mouth follows the sound at `node`, read in `context`, the audio context that plays it. Reading it there
     * opens nothing new: no second audio context, no microphone, no copy of the sound, and LivLiv's meter delays
     * the mouth by exactly the time the sound takes to reach the speakers, so the two match.
     */
    async function listen(context, node) {
      stopMouth(true);
      if (!context || !node || disposed) return false;
      if (L.Meter && L.Motion) {
        const meter = new L.Meter();
        // The analysis LivLiv's own start() builds for a stream (a band around the voice's loudest part, and the
        // spectrum for the vowel's shape), here joined to the voice where it is played.
        meter.ctx = context;
        meter.played = true;
        const band = context.createBiquadFilter();
        band.type = 'bandpass';
        band.frequency.value = 650;
        band.Q.value = 0.55;
        meter.an = context.createAnalyser();
        meter.an.fftSize = 1024;
        meter.spec = context.createAnalyser();
        meter.spec.fftSize = 1024;
        meter.spec.smoothingTimeConstant = 0;
        node.connect(band);
        node.connect(meter.spec);
        band.connect(meter.an);
        meter.tap = { src: node, to: [band, meter.spec] }; // so stop() lets go of these and leaves the context alone
        const motion = new L.Motion();
        let closing = false;
        let level = 0;
        let remove = null;
        remove = player.use({
          order: 10,
          update(frame, host) {
            let open;
            if (closing) {
              level *= Math.exp(-frame.dt * 14);
              open = level < 0.004 ? 0 : level;
              if (!open && remove) {
                const r = remove;
                remove = null;
                setTimeout(r);
              }
            } else {
              meter.gain = LIPS.gain * L.mouthFeel(player.tuning && player.tuning.mouth);
              open = level = meter.read();
            }
            const p = frame.params;
            p.mouthOpen = Math.max(p.mouthOpen, open);
            if (!closing) p.vowel = meter.vowel;
            if (!frame.tracked && LIPS.motion > 0) {
              motion.amount = LIPS.motion;
              motion.bounce = false;
              motion.grounded = frame.grounded;
              frame.add(motion.update(open, frame.dt, p));
              if (motion.pauseBlink) host.blink();
              frame.talk += motion.hop;
            } else if (motion.act || motion.hop) motion.reset();
          },
          dispose() {
            try {
              meter.stop();
            } catch {}
          },
        });
        mouth = {
          level: () => level,
          close() {
            closing = true;
          },
          stop() {
            if (remove) {
              const r = remove;
              remove = null;
              r();
            }
          },
        };
        return true;
      }
      // Fallback: LivLiv's public lip sync on a stream of the same sound (its own audio context, analysis only).
      try {
        const dest = context.createMediaStreamDestination();
        node.connect(dest);
        const sync = await L.startLipSync(player, dest.stream, { motion: LIPS.motion });
        sync.gain = LIPS.gain;
        mouth = {
          level: () => sync.level,
          close() {
            this.stop();
          },
          stop() {
            try {
              sync.stop();
              node.disconnect(dest);
            } catch {}
          },
        };
        return true;
      } catch {
        return false;
      }
    }

    function stopMouth(now) {
      if (!mouth) return;
      if (now) mouth.stop();
      else mouth.close();
      mouth = null;
    }

    return {
      player,
      /** She waves with her right hand for a moment (a hello), whatever else she is doing. */
      wave(ms = 2600) {
        waveUntil = performance.now() + ms;
      },
      async load(source) {
        let file = source;
        if (source instanceof Blob && !(source instanceof File)) file = new File([source], 'character.vrm', { type: 'model/gltf-binary' });
        if (file instanceof Blob && file.size > CHARACTER.maxBytes) throw Object.assign(new Error('The character file is too large.'), { code: 'too_big' });
        const got = await player.load(file);
        showMood();
        return { name: got && got.name, meta: (got && got.meta) || null, expressions: player.expressions.map((e) => e.id) };
      },
      state,
      feel,
      cue,
      listen,
      quiet: () => stopMouth(false),
      level: () => (mouth ? mouth.level() : 0),
      get mood() {
        return mood;
      },
      set onLost(fn) {
        onLost = typeof fn === 'function' ? fn : null;
      },
      pause: () => player.pause(),
      play: () => player.play(),
      resize: () => player.resize(),
      dispose() {
        if (disposed) return;
        disposed = true;
        clearTimeout(feelTimer);
        stopMouth(true);
        try {
          easeSmile();
          armsDriver();
        } catch {}
        player.onFrame = null;
        player.dispose({ release: true });
      },
      info() {
        const vrm = player.body && player.body.vrm;
        const em = vrm && vrm.expressionManager;
        const names = em ? (em.expressions || []).map((e) => e.expressionName) : [];
        return {
          fps: Math.round(fps * 10) / 10,
          canvas: [canvas.width, canvas.height],
          pixelRatio: player.maxPixelRatio,
          maxFrameRate: player.maxFrameRate,
          slow: render === RENDER.slow,
          playing: player.playing,
          contextLost: Boolean(player.contextLost),
          mood,
          feeling: feeling ? feeling.name : null,
          expressions: player.expressions.map((e) => e.id),
          modelExpressions: names,
          mouthShapes: ['aa', 'ih', 'ou', 'ee', 'oh'].filter((n) => names.includes(n)),
          mouth: em ? Object.fromEntries(['aa', 'ih', 'ou', 'ee', 'oh'].map((n) => [n, Math.round((em.getValue(n) || 0) * 1000) / 1000])) : null,
          lips: mouth ? Math.round(mouth.level() * 1000) / 1000 : null,
          meta: player.model ? player.model.meta || null : null,
        };
      },
    };
  }

  window.exyleAvatar = { CHARACTER, RENDER, MOODS, FEELINGS, LIPS, CUES, webgl, fetchModel, lighten, create, libraries };
})();
