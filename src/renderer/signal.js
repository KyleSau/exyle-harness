'use strict';
// A small glyph atlas keeps the idle display to image copies, even on HiDPI
// screens. The activity strip uses the same accent with much smaller pixels.
(() => {
  const root = document.documentElement;
  const displays = ['matrix', 'connect-rain', 'trace'].map(id => document.getElementById(id)).filter(Boolean);
  const noise = n => {
    const v = Math.sin(n * 12.9898 + 78.233) * 43758.5453;
    return v - Math.floor(v);
  };

  function rain(ctx, w, h, scale, accent, welcome) {
    const glyphs = '01ﾘｱｷｳｴｵｹｼﾊﾐﾔｻﾗﾆﾎﾇﾒﾐﾄﾊﾅﾓﾘﾈﾚﾂｦ+<>:01345789EXY0123';
    const atlas = document.createElement('canvas');
    const cell = Math.ceil(16 * scale);
    atlas.width = cell * glyphs.length;
    atlas.height = cell;
    const ink = atlas.getContext('2d');
    ink.fillStyle = accent;
    ink.font = '500 ' + Math.round(12 * scale) + 'px Consolas, "MS Gothic", monospace';
    ink.textAlign = 'center';
    ink.textBaseline = 'middle';
    for (let i = 0; i < glyphs.length; i++) ink.fillText(glyphs[i], (i + .5) * cell, cell / 2);
    const lanes = [];
    const pitch = welcome ? 13 : 16;
    for (let x = 0, i = 0; x < w; x += pitch, i++) {
      const center = Math.abs((x - w / 2) / (w / 2));
      const fade = welcome ? (1 - center ** 2) : .55;
      const size = noise(i + 1) > .65 ? 13 : 16;
      const length = 8 + Math.floor(noise(i + 177) * 18);
      const trail = Array.from({ length: length + 1 }, (_, j) => j ? .72 * (1 - j / length) ** 1.5 : 1);
      lanes.push({ x, size, phase: (h + 230) * noise(i + 16), rate: 19 + noise(i + 93) * 42,
        length, trail, alpha: (.41 + noise(i + 67) * .59) * fade });
    }
    return t => {
      for (const { x, size, phase, rate, length, trail, alpha } of lanes) {
        const head = (phase + t * rate) % (h + 230);
        const gap = size - 2;
        const end = Math.floor(head / gap);
        const blend = head / gap - end;
        for (let j = -1; j < length; j++) {
          const row = end - j;
          const y = row * gap;
          if (y < 0 || y > h) continue;
          const depth = Math.min(1, y / 100, (h - y) / (welcome ? 74 : 130));
          const falloff = j < 0 ? blend : trail[j] * (1 - blend) + trail[j + 1] * blend;
          const light = falloff * alpha * depth;
          if (light < .017) continue;
          const seed = x * 419 + row * 17;
          const glyph = Math.floor(noise(seed + Math.floor(t * (j > 0 ? .4 : 4))) * glyphs.length);
          ctx.globalAlpha = light;
          ctx.drawImage(atlas, cell * glyph, 0, cell, cell, x - 6, y, size, size);
        }
      }
    };
  }

  function trace(ctx, w, h, accent) {
    ctx.fillStyle = accent;
    const cols = Math.floor(w / 5);
    const rows = Math.floor((h - 3) / 8);
    const mid = Math.floor(h / 2) - 1;
    const weights = Array.from({ length: cols }, (_, i) => .2 + noise(i) * .8);
    return t => {
      const peak = ((t / 3.8) % 1) * 1.4 - .2;
      for (let i = 0; i < cols; i++) {
        const u = i / cols;
        const distance = Math.abs(u - peak);
        const pulse = Math.exp(-distance * 7);
        const ripple = .5 + .5 * Math.sin(u * 27 - t * 2.3);
        const span = (.25 + pulse + ripple * .6) * weights[i];
        for (let j = -rows; j <= rows; j++) {
          const power = span - Math.abs(j) * .29;
          ctx.globalAlpha = power > 0 ? Math.min(1, .09 + power * (.68 + pulse)) : .07;
          ctx.fillRect(i * 5, mid + j * 4, 3, 2);
        }
      }
    };
  }

  // The rain is decorative. Leave its last frame on screen after a short
  // pause in input. The trace still moves while a task is running.
  const RAIN_IDLE_MS = 3000;
  const layers = [];
  let rainUntil = performance.now() + RAIN_IDLE_MS;
  let rainTime = 1.7;
  let lastRain = null;
  let request = null;

  function stop() {
    if (request !== null) cancelAnimationFrame(request);
    request = lastRain = null;
  }

  function frame(now) {
    request = null;
    const raining = now < rainUntil;
    // Resume from the frozen frame, without skipping ahead by the time away.
    if (raining && lastRain !== null) rainTime += (now - lastRain) / 1000;
    lastRain = raining ? now : null;
    let moving = false;
    for (const layer of layers) {
      if (!layer.isTrace && !raining) continue;
      moving = true;
      if (now + .5 < layer.next) continue;
      layer.paint(layer.isTrace ? now / 1000 : rainTime);
      layer.next = (now >= layer.next + layer.interval ? now : layer.next) + layer.interval;
    }
    if (moving) request = requestAnimationFrame(frame);
  }

  function wake() {
    rainUntil = performance.now() + RAIN_IDLE_MS;
    if (request === null && layers.length && document.hasFocus()) request = requestAnimationFrame(frame);
  }

  function configure() {
    stop();
    layers.length = 0;
    if (document.hidden) return;
    const scale = Math.min(2, devicePixelRatio);
    const accent = getComputedStyle(root).getPropertyValue('--accent').trim();
    const still = root.classList.contains('still') || !!document.querySelector('dialog[open]');
    const now = performance.now();
    for (const canvas of displays) {
      const w = canvas.clientWidth, h = canvas.clientHeight;
      if (!w || !h) continue;
      canvas.width = Math.round(w * scale);
      canvas.height = Math.round(h * scale);
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;
      ctx.scale(scale, scale);
      const isTrace = canvas.id === 'trace';
      const draw = isTrace ? trace(ctx, w, h, accent) : rain(ctx, w, h, scale, accent, canvas.id === 'matrix');
      const paint = t => { ctx.clearRect(0, 0, w, h); draw(t); };
      paint(still ? 1.7 : isTrace ? now / 1000 : rainTime);
      if (still) continue;
      const interval = 1000 / (isTrace ? 60 : 24);
      layers.push({ isTrace, paint, interval, next: now + interval });
    }
    if (layers.some(layer => layer.isTrace || now < rainUntil) && document.hasFocus()) request = requestAnimationFrame(frame);
  }
  const resize = new ResizeObserver(configure);
  displays.forEach(canvas => resize.observe(canvas));
  new MutationObserver(configure).observe(root, { attributes: true, attributeFilter: ['data-theme', 'class'] });
  // Any dialog, including those other scripts add later (skills, updates), stills the display while it is open.
  new MutationObserver(changes => {
    if (changes.some(c => c.target.localName === 'dialog')) configure();
  }).observe(document.body, { subtree: true, attributeFilter: ['open'] });
  document.addEventListener('visibilitychange', configure);
  window.addEventListener('blur', stop);
  window.addEventListener('focus', wake);
  for (const type of ['pointermove', 'pointerdown', 'keydown', 'wheel']) {
    document.addEventListener(type, wake, { passive: true, capture: true });
  }
})();
