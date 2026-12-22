'use strict';
/**
 * The tasks list (left) and the side panel (right: the account and the system monitor) can be made wider or
 * narrower. Drag the thin grip on the inner edge of either one, or focus the grip and use the arrow keys (Shift for
 * bigger steps, Home and End for the least and the most); a double-click puts back the standard width. Widths are
 * kept in localStorage. The main column keeps at least 480 px where the window has room for it, and a closed list or
 * panel keeps its width for when it opens again (the grid's --sidebar and --panel, styles.css).
 */
(function () {
  const LIMITS = { side: { min: 200, max: 480 }, panel: { min: 240, max: 560 } };
  const MAIN_MIN = 480;
  /** The standard widths, as styles.css has them: clamp(224px, 19.6vw, 288px) and 292px. */
  const standard = (k, inner) => (k === 'side' ? Math.min(288, Math.max(224, inner * 0.196)) : 292);

  /**
   * The widths to use. `wanted` holds the chosen widths (null: the standard one), `shown` which of the two are open.
   * While the window is too narrow for both and the main column, a chosen width gives way (the panel's first) down
   * to its least. A standard width is left alone: the window's own rules already make room in narrow windows.
   */
  function fit({ inner, wanted, shown }) {
    const w = { side: wanted.side ?? standard('side', inner), panel: wanted.panel ?? standard('panel', inner) };
    let over = (shown.side ? w.side : 0) + (shown.panel ? w.panel : 0) + MAIN_MIN - inner;
    for (const k of ['panel', 'side']) {
      if (over <= 0 || !shown[k] || wanted[k] == null) continue;
      const cut = Math.min(over, Math.max(0, w[k] - LIMITS[k].min));
      w[k] -= cut;
      over -= cut;
    }
    return { side: Math.round(w.side), panel: Math.round(w.panel) };
  }

  /** The widest `k` may be now: its own limit, and room for the main column beside the other one if it is open. */
  function widest(k, { inner, fitted, shown }) {
    const other = k === 'side' ? 'panel' : 'side';
    return Math.max(LIMITS[k].min, Math.min(LIMITS[k].max, Math.floor(inner - MAIN_MIN - (shown[other] ? fitted[other] : 0))));
  }

  const clamp = (k, px, most) => Math.round(Math.min(most, Math.max(LIMITS[k].min, Number(px) || 0)));

  window.exylePanels = { LIMITS, MAIN_MIN, standard, fit, widest, clamp };
  if (typeof document === 'undefined') return;

  const $ = (id) => document.getElementById(id);
  const app = $('app');
  if (!app) return;
  const PARTS = {
    side: { box: 'sidebar', grip: 'side-grip', key: 'exyle.sideWidth', prop: '--side-w', closed: 'no-side', grows: 1 },
    panel: { box: 'panel', grip: 'panel-grip', key: 'exyle.panelWidth', prop: '--panel-w', closed: 'no-panel', grows: -1 },
  };
  const wanted = { side: null, panel: null };
  for (const k of Object.keys(PARTS)) {
    try {
      const saved = Number(localStorage.getItem(PARTS[k].key));
      if (saved > 0) wanted[k] = clamp(k, saved, LIMITS[k].max);
    } catch {}
  }
  let fitted = { side: 0, panel: 0 };
  const shownNow = () => {
    const c = app.classList;
    return { side: !c.contains('no-side') && !c.contains('connecting'), panel: !c.contains('no-panel') && !c.contains('connecting') };
  };
  const room = (k) => widest(k, { inner: window.innerWidth, fitted, shown: shownNow() });

  /** Puts the widths in use on the grid and says them on the grips. */
  function apply() {
    const inner = window.innerWidth;
    const shown = shownNow();
    fitted = fit({ inner, wanted, shown });
    for (const [k, part] of Object.entries(PARTS)) {
      if (wanted[k] == null) app.style.removeProperty(part.prop);
      else app.style.setProperty(part.prop, `${fitted[k]}px`);
      const grip = $(part.grip);
      grip.setAttribute('aria-valuenow', String(fitted[k]));
      grip.setAttribute('aria-valuemin', String(LIMITS[k].min));
      grip.setAttribute('aria-valuemax', String(widest(k, { inner, fitted, shown })));
    }
  }
  function remember(k) {
    try {
      if (wanted[k] == null) localStorage.removeItem(PARTS[k].key);
      else localStorage.setItem(PARTS[k].key, String(wanted[k]));
    } catch {}
  }
  function setWidth(k, px, save) {
    wanted[k] = clamp(k, px, room(k));
    apply();
    if (save) remember(k);
  }

  for (const [k, part] of Object.entries(PARTS)) {
    const grip = $(part.grip);
    grip.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault(); // no text selection starts under the pointer
      const startX = e.clientX;
      const startW = $(part.box).getBoundingClientRect().width;
      let moved = false;
      try {
        grip.setPointerCapture(e.pointerId);
      } catch {}
      grip.classList.add('dragging');
      document.documentElement.classList.add('col-resizing');
      const move = (ev) => {
        moved = true;
        setWidth(k, startW + part.grows * (ev.clientX - startX), false);
      };
      const end = (ev) => {
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', end);
        grip.removeEventListener('pointercancel', end);
        grip.classList.remove('dragging');
        document.documentElement.classList.remove('col-resizing');
        try {
          grip.releasePointerCapture(ev.pointerId);
        } catch {}
        if (moved) remember(k);
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', end);
      grip.addEventListener('pointercancel', end);
    });
    grip.addEventListener('dblclick', () => {
      wanted[k] = null;
      remember(k);
      apply();
    });
    // As a window splitter: the arrows move the grip (the list grows to the right, the panel to the left).
    grip.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 64 : 16;
      let next;
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') next = fitted[k] + (e.key === 'ArrowRight' ? step : -step) * part.grows;
      else if (e.key === 'Home') next = LIMITS[k].min;
      else if (e.key === 'End') next = room(k);
      else return;
      e.preventDefault();
      setWidth(k, next, true);
    });
  }
  window.addEventListener('resize', apply);
  // The window opens and closes the list and the panel by their classes on #app (app.js).
  new MutationObserver(apply).observe(app, { attributes: true, attributeFilter: ['class'] });
  apply();
})();
