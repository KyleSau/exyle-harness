'use strict';
/**
 * Terminals in a drawer at the bottom of the main column, on the agent engine's own shells (src/main/terminal.js).
 * Self-contained, like updater-ui.js: it builds its own elements and loads terminal.css, so index.html needs only its
 * script tag. xterm.js and its style sheet (vendor/) load the first time a terminal opens.
 *
 * Ctrl+` shows and hides the drawer on every system (on a Mac, Cmd+` switches windows), Ctrl+Shift+` opens another
 * terminal. In a terminal Ctrl+Shift+C copies and Ctrl+Shift+V pastes; a right-click copies what is selected, or
 * pastes when nothing is. Every other key goes to the shell: Ctrl+C, Escape and the app's own shortcuts too.
 *
 * The page's CSP takes style sheets only from the app's files: no <style> elements and no style attributes. xterm.js
 * writes its colors and sizes into three <style> elements of its own and sets a style attribute for 24-bit colors.
 * Here it gets a stand-in for each <style> element, whose text goes into a constructed style sheet
 * (document.adoptedStyleSheets), and 24-bit colors are set through the element's style object. The CSP allows both.
 */

/** Helpers without the page, for the window below and for test/terminal-ui.test.js. */
window.exyleTerminalKit = (() => {
  const num = (s) => Math.max(0, Math.min(255, Math.round(Number(s))));
  const alpha = (s) => {
    if (s === undefined) return 1;
    const v = String(s).endsWith('%') ? parseFloat(s) / 100 : parseFloat(s);
    return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1;
  };

  /** A CSS color as getComputedStyle gives it (or #hex) -> [r, g, b, a]; null when it is in another form. */
  function parseColor(input) {
    const s = String(input || '').trim().toLowerCase();
    let m = /^#([0-9a-f]{3,8})$/.exec(s);
    if (m) {
      let h = m[1];
      if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join('');
      if (h.length !== 6 && h.length !== 8) return null;
      const n = (i) => parseInt(h.slice(i, i + 2), 16);
      return [n(0), n(2), n(4), h.length === 8 ? Math.round((n(6) / 255) * 1000) / 1000 : 1];
    }
    m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)\s*(?:[,/]\s*([\d.]+%?)\s*)?\)$/.exec(s);
    if (m) return [num(m[1]), num(m[2]), num(m[3]), alpha(m[4])];
    m = /^color\(srgb\s+([-\d.e]+)\s+([-\d.e]+)\s+([-\d.e]+)\s*(?:\/\s*([\d.]+%?)\s*)?\)$/.exec(s);
    if (m) return [num(m[1] * 255), num(m[2] * 255), num(m[3] * 255), alpha(m[4])];
    return null;
  }

  /** a and b blended: t = 0 is a, t = 1 is b. */
  const mix = (a, b, t) => [0, 1, 2].map((i) => Math.round(a[i] + (b[i] - a[i]) * t));

  /** Relative luminance (WCAG), 0 for black to 1 for white. */
  function luminance(c) {
    const f = (x) => {
      const v = x / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  }

  const hex2 = (n) => num(n).toString(16).padStart(2, '0');
  /** [r, g, b] -> #rrggbb, or #rrggbbaa with an opacity below 1. */
  const hex = (c, a = 1) => `#${hex2(c[0])}${hex2(c[1])}${hex2(c[2])}${a < 1 ? hex2(a * 255) : ''}`;

  /**
   * The terminal's colors from the app's theme. v holds [r, g, b] for the theme's variables: bg (--bg), text (--text),
   * dim (--dim), accent (--accent), line2 (--line-2), bad, ok, warn, and fn, kw, type (--hl-fn, --hl-kw, --hl-type,
   * the code colors). The 16 ANSI colors map onto them; the bright ones are lighter (darker on a light theme).
   */
  function themeFrom(v) {
    const light = luminance(v.bg) > 0.4;
    const lift = (c) => (light ? mix(c, v.text, 0.22) : mix(c, [255, 255, 255], 0.3));
    return {
      background: hex(v.bg),
      foreground: hex(v.text),
      cursor: hex(v.accent),
      cursorAccent: hex(v.bg),
      selectionBackground: hex(v.accent, light ? 0.24 : 0.3),
      selectionInactiveBackground: hex(v.accent, light ? 0.12 : 0.16),
      scrollbarSliderBackground: hex(v.dim, 0.22),
      scrollbarSliderHoverBackground: hex(v.dim, 0.38),
      scrollbarSliderActiveBackground: hex(v.accent, 0.45),
      overviewRulerBorder: hex(v.bg),
      black: hex(light ? v.text : v.line2),
      red: hex(v.bad),
      green: hex(v.ok),
      yellow: hex(v.warn),
      blue: hex(v.fn),
      magenta: hex(v.kw),
      cyan: hex(v.type),
      white: hex(light ? mix(v.dim, v.bg, 0.2) : v.dim),
      brightBlack: hex(mix(v.dim, v.bg, light ? 0.15 : 0.35)),
      brightRed: hex(lift(v.bad)),
      brightGreen: hex(lift(v.ok)),
      brightYellow: hex(lift(v.warn)),
      brightBlue: hex(lift(v.fn)),
      brightMagenta: hex(lift(v.kw)),
      brightCyan: hex(lift(v.type)),
      brightWhite: hex(light ? mix(v.dim, v.bg, 0.45) : v.text),
    };
  }

  const backquote = (e) => e.code === 'Backquote' || e.key === '`' || e.key === '~';
  /** A key anywhere in the window: 'toggle' (Ctrl+`), 'new' (Ctrl+Shift+`) or null. */
  function keyAction(e) {
    if (!e || e.type !== 'keydown' || !e.ctrlKey || e.altKey || e.metaKey || !backquote(e)) return null;
    return e.shiftKey ? 'new' : 'toggle';
  }
  /** A key in a terminal that is not the shell's: 'copy' (Ctrl+Shift+C), 'paste' (Ctrl+Shift+V) or null. */
  function termKey(e) {
    if (!e || !e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return null;
    if (e.code === 'KeyC' || e.key === 'C' || e.key === 'c') return 'copy';
    if (e.code === 'KeyV' || e.key === 'V' || e.key === 'v') return 'paste';
    return null;
  }

  /** Columns and rows that fit: what FitAddon does. null until the terminal has measured its font. */
  function fitSize({ width, height, padH = 0, padV = 0, cellW, cellH, scrollbar = 0 }) {
    if (!(cellW > 0) || !(cellH > 0) || !(width > 0) || !(height > 0)) return null;
    return {
      cols: Math.min(1000, Math.max(2, Math.floor((width - padH - scrollbar) / cellW))),
      rows: Math.min(500, Math.max(1, Math.floor((height - padV) / cellH))),
    };
  }

  const MIN_HEIGHT = 120;
  /** The drawer's height in pixels: at least 120, at most 70% of the main column. */
  function clampHeight(h, column) {
    const max = Math.max(MIN_HEIGHT, Math.floor((Number(column) || 0) * 0.7));
    const want = Number.isFinite(Number(h)) && Number(h) > 0 ? Number(h) : 300;
    return Math.round(Math.min(max, Math.max(MIN_HEIGHT, want)));
  }

  /** text in pieces of at most `size` characters, never splitting a character in two. */
  function chunks(text, size = 65536) {
    const out = [];
    let i = 0;
    while (i < text.length) {
      let end = Math.min(text.length, i + size);
      if (end < text.length && end - 1 > i) {
        const c = text.charCodeAt(end - 1);
        if (c >= 0xd800 && c <= 0xdbff) end -= 1;
      }
      out.push(text.slice(i, end));
      i = end;
    }
    return out;
  }

  /** n characters as a short size: 900 KB, 12.5 MB. */
  const amount = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

  /**
   * Output into a terminal at the pace it can show it. Nothing holds a shell to the pace xterm.js reads (the engine
   * cannot be asked to wait), and once 50 MB waits xterm.js drops each new write with an error, the next prompt's
   * too. So once `most` characters wait, new output is held back and only its newest `keep` characters are kept (a
   * few thousand lines: less than the 5000 the scrollback holds, so the line that says how much was skipped, which
   * goes first, stays in it); they go on when the terminal has caught up. Returns write(data).
   */
  function pacer(term, { most = 4 * 1048576, keep = 256 * 1024 } = {}) {
    let waiting = 0; // handed to xterm.js and not read yet
    let held = '';
    let skipped = 0;
    const put = (data) => {
      waiting += data.length;
      term.write(data, () => {
        waiting -= data.length;
        if (held && waiting <= most / 2) release();
      });
    };
    const release = () => {
      const data = held;
      held = '';
      // CAN (\x18) first: it ends an escape sequence the cut may have left open.
      if (skipped) put(`\x18\r\n\x1b[2m${amount(skipped)} of output was skipped: it came faster than it could be shown.\x1b[22m\r\n`);
      skipped = 0;
      put(data);
    };
    return (data) => {
      if (!held && waiting <= most) {
        put(data);
        return;
      }
      held += data;
      if (held.length <= keep) return;
      let cut = held.length - keep;
      const nl = held.indexOf('\n', cut); // from the start of a line when one is near
      if (nl >= 0 && nl - cut < 4096) cut = nl + 1;
      else if (cut < held.length && held.charCodeAt(cut) >= 0xdc00 && held.charCodeAt(cut) <= 0xdfff) cut += 1;
      skipped += cut;
      held = held.slice(cut);
    };
  }

  /** What a tab shows: the shell's name and the folder's. */
  const tabParts = (info) => ({ name: String((info && info.label) || 'Terminal'), dir: String((info && info.folder) || '') });

  /** The message of an error from main, without Electron's "Error invoking remote method ..." in front. */
  const errText = (e) => String((e && e.message) || e || '').replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '').slice(0, 300);

  return { parseColor, mix, luminance, hex, themeFrom, keyAction, termKey, fitSize, clampHeight, chunks, amount, pacer, tabParts, errText, MIN_HEIGHT };
})();

(() => {
  const exyle = window.exyle;
  const api = exyle && exyle.term;
  if (!api) return;
  const kit = window.exyleTerminalKit;
  const VENDOR = 'vendor/xterm-6.1.0-beta.291';
  const HEIGHT_KEY = 'exyle.term.height';
  const LOCAL_ONLY = 'Terminals are local. Switch to This computer to use one.';
  const TITLE = 'Terminal (Ctrl+`)';
  const SCROLLBAR = 14; // xterm's own scroll bar, over the right edge of the text
  const SVG = 'http://www.w3.org/2000/svg';

  const addCss = (href) =>
    new Promise((resolve) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = href;
      link.onload = () => resolve(true);
      link.onerror = () => resolve(false);
      document.head.appendChild(link);
    });
  addCss('terminal.css');

  const el = (tag, attrs = {}, text = '') => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (text) n.textContent = text;
    return n;
  };
  const icon = (...paths) => {
    const s = document.createElementNS(SVG, 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('aria-hidden', 'true');
    for (const d of paths) {
      const p = document.createElementNS(SVG, 'path');
      p.setAttribute('d', d);
      s.append(p);
    }
    return s;
  };
  const TERMINAL_ICON = ['M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z', 'm7 9.5 3 2.5-3 2.5', 'M12.5 15H17'];

  // ---------- the title bar button ----------
  const toggleBtn = el('button', { id: 'term-toggle', class: 'icon-btn term-toggle', type: 'button', title: TITLE, 'aria-label': 'Terminal', 'aria-keyshortcuts': 'Control+`', 'aria-controls': 'term-drawer', 'aria-pressed': 'false' });
  toggleBtn.append(icon(...TERMINAL_ICON), el('span', { class: 'term-toggle-label' }, 'Terminal'));
  // In the title bar's actions, with its word, just before the theme button: easy to find, among its own kind.
  const tbActions = document.querySelector('.titlebar .tb-actions');
  if (tbActions) {
    const themeBtn = tbActions.querySelector('#theme');
    if (themeBtn) themeBtn.before(toggleBtn);
    else tbActions.append(toggleBtn);
  }

  // ---------- the drawer ----------
  const drawer = el('section', { id: 'term-drawer', class: 'term-drawer', 'aria-label': 'Terminal', hidden: '' });
  const grip = el('div', { class: 'term-grip', role: 'separator', 'aria-orientation': 'horizontal', 'aria-label': 'Terminal height', tabindex: '0', title: 'Drag to resize' });
  const bar = el('div', { class: 'term-bar' });
  const tabList = el('div', { class: 'term-tabs', role: 'tablist', 'aria-label': 'Terminals' });
  const addBtn = el('button', { class: 'icon-btn term-new', type: 'button', title: 'New terminal (Ctrl+Shift+`)', 'aria-label': 'New terminal' });
  addBtn.append(icon('M12 5v14M5 12h14'));
  const status = el('span', { class: 'term-status', role: 'status', 'aria-live': 'polite' });
  const moreWrap = el('div', { class: 'term-more-wrap' });
  const moreBtn = el('button', { class: 'icon-btn term-more', type: 'button', title: 'More', 'aria-label': 'More terminal actions', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-controls': 'term-menu' });
  moreBtn.append(icon('M5.5 12h.01M12 12h.01M18.5 12h.01'));
  const menu = el('div', { id: 'term-menu', class: 'term-menu', role: 'menu', 'aria-label': 'Terminal actions', hidden: '' });
  moreWrap.append(moreBtn, menu);
  const hideBtn = el('button', { class: 'icon-btn term-hide', type: 'button', title: 'Hide (Ctrl+`)', 'aria-label': 'Hide terminal' });
  hideBtn.append(icon('m6 9 6 6 6-6'));
  bar.append(tabList, addBtn, status, moreWrap, hideBtn);
  const body = el('div', { class: 'term-body' });
  const probe = el('span', { class: 'term-probe', 'aria-hidden': 'true' }); // reads the theme's colors
  drawer.append(grip, bar, body, probe);
  const main = document.getElementById('main');
  const appEl = document.getElementById('app');
  if (main) main.append(drawer);

  // ---------- state ----------
  const tabs = []; // { key, id, shell, cwd, label, folder, state, term, pane, tabEl, btn, input, wrote, closed }
  const byId = new Map(); // engine terminal id -> tab
  const early = new Map(); // id -> { at, data: [], exit }: what came before the window knew the id
  const gone = new Set(); // ids of terminals closed here, whose last output may still arrive
  let active = null;
  let keySeq = 0;
  let platform = document.documentElement.dataset.platform || '';
  let build = 0;
  let engineReady = false;
  let wanted = Number(localStorage.getItem(HEIGHT_KEY)) || 300;
  let height = wanted;
  let statusTimer = null;

  const onOther = () => Boolean(appEl && appEl.classList.contains('on-other'));
  const connecting = () => Boolean(appEl && appEl.classList.contains('connecting'));

  /** What the window lets test code swap: the clipboard, so a self-test never touches the real one. */
  const ui = {
    clip: {
      copy: (text) => exyle.copyText(text),
      paste: (tab) => {
        tab.term.focus(); // Electron pastes into what has focus: the terminal's own text box
        return api.paste();
      },
    },
    lastSystem: null,
  };

  function say(text, brief) {
    status.textContent = text || '';
    clearTimeout(statusTimer);
    if (brief && text) statusTimer = setTimeout(() => (status.textContent = ''), 5000);
  }

  // ---------- xterm.js, loaded once ----------
  let loading = null;
  function loadXterm() {
    if (window.Terminal) return Promise.resolve(window.Terminal);
    if (!loading) {
      loading = Promise.all([
        addCss(`${VENDOR}/xterm.css`),
        new Promise((resolve, reject) => {
          const s = document.createElement('script');
          s.src = `${VENDOR}/xterm.js`;
          s.onload = () => (window.Terminal ? resolve(window.Terminal) : reject(new Error('The terminal did not load.')));
          s.onerror = () => reject(new Error('The terminal did not load.'));
          document.head.appendChild(s);
        }),
      ]).then(([, T]) => T);
      loading.catch(() => (loading = null));
    }
    return loading;
  }

  let infoLoaded = null;
  /** This system and, once the engine runs, its shells ({ name, label }). */
  function loadInfo(fresh) {
    if (!infoLoaded || fresh) {
      infoLoaded = api.shells().then((r) => {
        if (r && r.platform) platform = r.platform;
        if (r && Number.isInteger(r.build)) build = r.build;
        return (r && Array.isArray(r.shells) && r.shells) || [];
      });
      infoLoaded.catch(() => (infoLoaded = null));
    }
    return infoLoaded;
  }

  // The CSP stand-ins (see the top of this file).
  const holders = new Set();
  let shimmed = false;
  function installStyleShim() {
    if (shimmed) return;
    shimmed = true;
    const real = document.createElement;
    document.createElement = function createElement(tag, options) {
      if (this === document && typeof tag === 'string' && tag.toLowerCase() === 'style') return styleStandIn();
      return real.call(this, tag, options);
    };
  }
  function styleStandIn() {
    const node = Document.prototype.createElement.call(document, 'template'); // never shown, holds nothing
    const sheet = new CSSStyleSheet();
    const entry = { node, on: false };
    let text = '';
    const adopt = (on) => {
      if (entry.on === on) return;
      entry.on = on;
      const others = document.adoptedStyleSheets.filter((s) => s !== sheet);
      document.adoptedStyleSheets = on ? [...others, sheet] : others;
    };
    entry.drop = () => {
      adopt(false);
      holders.delete(entry);
    };
    Object.defineProperty(node, 'textContent', {
      configurable: true,
      get: () => text,
      set: (v) => {
        text = v == null ? '' : String(v);
        try {
          sheet.replaceSync(text);
        } catch {}
        adopt(true);
      },
    });
    const remove = node.remove;
    node.remove = function removeStandIn() {
      entry.drop();
      return remove.call(this);
    };
    holders.add(entry);
    return node;
  }
  /** Sheets of terminals that are gone. */
  const sweepSheets = () => holders.forEach((h) => !h.node.isConnected && h.drop());

  /** 24-bit colors through the style object instead of a style attribute (see the top of this file). */
  function patchRowStyles(term) {
    try {
      const renderer = term._core._renderService._renderer.value;
      const proto = renderer && renderer._rowFactory && Object.getPrototypeOf(renderer._rowFactory);
      if (!proto || typeof proto._addStyle !== 'function' || proto._addStyle.exyle) return;
      const addStyle = function addStyle(span, rule) {
        const at = String(rule).indexOf(':');
        if (at > 0) span.style.setProperty(rule.slice(0, at).trim(), rule.slice(at + 1).trim());
      };
      addStyle.exyle = true;
      proto._addStyle = addStyle;
    } catch {}
  }

  // ---------- the theme ----------
  const VARS = { bg: ['--bg', '#0b0c14'], text: ['--text', '#f6f6ff'], dim: ['--dim', '#a5a7bd'], accent: ['--accent', '#b4abff'], line2: ['--line-2', '#404358'], bad: ['--bad', '#ffa4a4'], ok: ['--ok', '#72d8b9'], warn: ['--warn', '#ffcd89'], fn: ['--hl-fn', '#94bcff'], kw: ['--hl-kw', '#d0adff'], type: ['--hl-type', '#7fcfc0'] };
  let paint = null;
  /** Any CSS color (oklch included) as sRGB bytes, through a 1 by 1 canvas when it is not rgb() or #hex. */
  function toRGB(css) {
    const parsed = kit.parseColor(css);
    if (parsed) return parsed;
    try {
      paint = paint || el('canvas', { width: '1', height: '1' }).getContext('2d', { willReadFrequently: true });
      paint.clearRect(0, 0, 1, 1);
      paint.fillStyle = '#000';
      paint.fillStyle = css;
      paint.fillRect(0, 0, 1, 1);
      const d = paint.getImageData(0, 0, 1, 1).data;
      return [d[0], d[1], d[2], d[3] / 255];
    } catch {
      return null;
    }
  }
  function readVars() {
    const out = {};
    for (const [k, [name, fallback]] of Object.entries(VARS)) {
      probe.style.setProperty('color', `var(${name}, ${fallback})`);
      out[k] = toRGB(getComputedStyle(probe).color) || kit.parseColor(fallback);
    }
    return out;
  }
  const monoFont = () => getComputedStyle(document.documentElement).getPropertyValue('--mono').trim() || "'Cascadia Mono', Consolas, ui-monospace, monospace";
  let look = null; // { theme, font, sig }
  function currentLook() {
    const theme = kit.themeFrom(readVars());
    const font = monoFont();
    return { theme, font, sig: JSON.stringify([theme, font]) };
  }
  /** Colors and font again from the theme's variables, when they changed. */
  function retheme() {
    const next = currentLook();
    if (look && next.sig === look.sig) return;
    look = next;
    for (const t of tabs) {
      if (!t.term) continue;
      t.term.options.theme = look.theme;
      if (t.term.options.fontFamily !== look.font) t.term.options.fontFamily = look.font;
    }
    if (active) requestAnimationFrame(() => fit(active));
  }
  let themeQueued = false;
  new MutationObserver(() => {
    if (themeQueued || !tabs.length) return;
    themeQueued = true;
    requestAnimationFrame(() => {
      themeQueued = false;
      retheme();
    });
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });

  // ---------- size ----------
  const px = (v) => parseFloat(v) || 0;
  /** At most 70% of the column, and never the room the message box needs above it (with a little of the task). */
  function maxHeight() {
    const column = main ? main.clientHeight : 0;
    const most = kit.clampHeight(1e9, column); // (Infinity would read as no wish: the 300 px default)
    const composer = document.getElementById('composer');
    if (!composer || composer.hidden) return most;
    // (its own margins are auto in some layouts: a fixed allowance for them and a few lines of the task instead)
    const keep = composer.offsetHeight + 96;
    return Math.max(kit.MIN_HEIGHT, Math.min(most, column - keep));
  }
  function applyHeight(save) {
    const most = maxHeight();
    height = Math.min(kit.clampHeight(wanted, main ? main.clientHeight : 0), most);
    drawer.style.height = `${height}px`;
    grip.setAttribute('aria-valuenow', String(height));
    grip.setAttribute('aria-valuemin', String(kit.MIN_HEIGHT));
    grip.setAttribute('aria-valuemax', String(most));
    if (save) {
      wanted = height;
      try {
        localStorage.setItem(HEIGHT_KEY, String(height));
      } catch {}
    }
  }
  function fit(tab) {
    if (!tab || !tab.term || !tab.term.element || drawer.hidden || tab.pane.hidden) return;
    const dims = tab.term.dimensions;
    const cell = dims && dims.css && dims.css.cell;
    const xs = getComputedStyle(tab.term.element);
    const size = kit.fitSize({
      width: tab.pane.clientWidth,
      height: tab.pane.clientHeight,
      padH: px(xs.paddingLeft) + px(xs.paddingRight),
      padV: px(xs.paddingTop) + px(xs.paddingBottom),
      cellW: cell && cell.width,
      cellH: cell && cell.height,
      scrollbar: tab.term.options.scrollback === 0 ? 0 : SCROLLBAR,
    });
    if (!size || (size.cols === tab.term.cols && size.rows === tab.term.rows)) return;
    try {
      tab.term._core._renderService.clear();
    } catch {}
    tab.term.resize(size.cols, size.rows);
  }
  let fitQueued = false;
  const queueFit = () => {
    if (fitQueued) return;
    fitQueued = true;
    requestAnimationFrame(() => {
      fitQueued = false;
      if (main && !drawer.hidden) applyHeight(false);
      fit(active);
    });
  };
  new ResizeObserver(queueFit).observe(body);
  if (main) new ResizeObserver(queueFit).observe(main);

  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startY = e.clientY;
    const startH = drawer.getBoundingClientRect().height;
    try {
      grip.setPointerCapture(e.pointerId);
    } catch {}
    grip.classList.add('dragging');
    const move = (ev) => {
      wanted = startH + (startY - ev.clientY);
      applyHeight(false);
    };
    const up = (ev) => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      grip.classList.remove('dragging');
      try {
        grip.releasePointerCapture(ev.pointerId);
      } catch {}
      applyHeight(true);
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
  });
  grip.addEventListener('keydown', (e) => {
    const step = { ArrowUp: 24, ArrowDown: -24, PageUp: 120, PageDown: -120 }[e.key];
    if (!step) return;
    e.preventDefault();
    wanted = height + step;
    applyHeight(true);
  });

  // ---------- tabs ----------
  function renderTab(tab) {
    const { name, dir } = kit.tabParts(tab);
    tab.nameEl.textContent = name;
    tab.dirEl.textContent = dir;
    tab.dirEl.hidden = !dir;
    const what = dir ? `${name} in ${dir}` : name;
    tab.btn.title = tab.cwd ? `${name}: ${tab.cwd}` : name;
    tab.closeBtn.setAttribute('aria-label', `Close ${what}`);
    tab.closeBtn.title = 'Close';
    tab.tabEl.classList.toggle('ended', tab.state === 'ended');
  }

  function activate(tab, focus) {
    active = tab;
    for (const t of tabs) {
      const on = t === tab;
      t.tabEl.classList.toggle('active', on);
      t.btn.setAttribute('aria-selected', String(on));
      t.btn.tabIndex = on ? 0 : -1;
      t.pane.hidden = !on;
    }
    if (tab && tab.term) {
      fit(tab);
      if (focus) tab.term.focus();
    }
  }

  /** Writes a line of the app's own (dim) into a terminal, after the output before it. */
  function note(tab, text) {
    if (!tab.term) return;
    tab.write(`${tab.wrote ? '\r\n' : ''}\x1b[2m${text}\x1b[22m\r\n`);
    tab.wrote = true;
  }

  function makeTab(opts) {
    const tab = { key: ++keySeq, id: '', shell: opts.shell || '', cwd: opts.cwd || '', label: '', folder: '', state: 'new', term: null, input: [], inputSize: 0, wrote: false, closed: false };
    tab.pane = el('div', { class: 'term-pane', role: 'tabpanel', id: `term-pane-${tab.key}`, hidden: '' });
    tab.tabEl = el('div', { class: 'term-tab' });
    tab.btn = el('button', { class: 'term-tab-btn', type: 'button', role: 'tab', 'aria-selected': 'false', 'aria-controls': tab.pane.id, id: `term-tab-${tab.key}` });
    tab.pane.setAttribute('aria-labelledby', tab.btn.id);
    tab.nameEl = el('span', { class: 'term-tab-name' });
    tab.dirEl = el('span', { class: 'term-tab-dir' });
    tab.btn.append(tab.nameEl, tab.dirEl);
    tab.closeBtn = el('button', { class: 'term-tab-close', type: 'button' }, '×');
    tab.tabEl.append(tab.btn, tab.closeBtn);
    tab.btn.addEventListener('click', () => activate(tab, true));
    tab.btn.addEventListener('keydown', (e) => {
      const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (!step || tabs.length < 2) return;
      e.preventDefault();
      const next = tabs[(tabs.indexOf(tab) + step + tabs.length) % tabs.length];
      activate(next, false);
      next.btn.focus();
    });
    tab.closeBtn.addEventListener('click', () => closeTab(tab));
    tab.tabEl.addEventListener('auxclick', (e) => {
      if (e.button === 1) closeTab(tab); // middle click closes, as in a browser
    });
    tabList.append(tab.tabEl);
    body.append(tab.pane);
    renderTab(tab);
    return tab;
  }

  function createXterm(T, tab) {
    retheme(); // the theme may have changed while no terminal was open
    const term = new T({
      cursorBlink: true,
      showCursorImmediately: true, // xterm would wait for a key or focus; the shell is ready for typing as it opens
      fontFamily: look.font,
      fontSize: 13,
      lineHeight: 1.2,
      scrollback: 5000,
      minimumContrastRatio: 4.5,
      scrollOnEraseInDisplay: true, // a shell started again in a tab clears the screen into the scrollback
      macOptionIsMeta: true,
      rightClickSelectsWord: false,
      theme: look.theme,
      ...(platform === 'win32' && build ? { windowsPty: { backend: 'conpty', buildNumber: build } } : {}),
    });
    tab.write = kit.pacer(term); // all output, the app's own lines too, in order
    installStyleShim();
    term.open(tab.pane);
    patchRowStyles(term);
    term.attachCustomKeyEventHandler((e) => {
      const act = kit.termKey(e);
      if (!act) return true;
      if (e.type === 'keydown') {
        e.preventDefault();
        if (act === 'copy') copy(tab);
        else paste(tab);
      }
      return false;
    });
    term.onData((d) => typed(tab, d));
    term.onResize(({ cols, rows }) => {
      if (tab.id && tab.state === 'live') api.resize(tab.id, cols, rows);
    });
    tab.pane.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (term.hasSelection()) {
        copy(tab);
        term.clearSelection();
      } else paste(tab);
    });
    return term;
  }

  function copy(tab) {
    const text = tab.term && tab.term.getSelection();
    if (text) Promise.resolve(ui.clip.copy(text)).catch(() => {});
  }
  function paste(tab) {
    if (tab.term) Promise.resolve(ui.clip.paste(tab)).catch(() => {});
  }

  function send(tab, data) {
    for (const piece of kit.chunks(data, 65536)) api.write(tab.id, piece);
  }

  /** Keys (and pastes) in a tab: to its shell; Enter starts a new one in a tab whose shell ended. */
  function typed(tab, data) {
    if (tab.state === 'live') return send(tab, data);
    if (tab.state === 'new' || tab.state === 'starting') {
      if (tab.inputSize + data.length <= 65536) {
        tab.input.push(data);
        tab.inputSize += data.length;
      }
      return undefined;
    }
    if (tab.state === 'ended' && data === '\r') startShell(tab);
    return undefined;
  }

  /** Starts (or starts again) the tab's shell: in its own folder, else where new terminals open. */
  async function startShell(tab) {
    if (tab.closed || tab.state === 'starting' || tab.state === 'live') return;
    if (onOther()) {
      tab.state = 'ended';
      note(tab, LOCAL_ONLY);
      return;
    }
    if (!engineReady) {
      if (tab.state !== 'waiting') note(tab, 'Waiting for the agent engine to start.');
      tab.state = 'waiting';
      return;
    }
    tab.state = 'starting';
    renderTab(tab);
    fit(tab);
    let info;
    try {
      info = await api.create({ ...(tab.shell ? { shell: tab.shell } : {}), ...(tab.cwd ? { cwd: tab.cwd } : {}), cols: tab.term.cols, rows: tab.term.rows });
    } catch (e) {
      tab.input = [];
      tab.inputSize = 0;
      if (tab.closed) return;
      tab.state = 'ended';
      renderTab(tab);
      note(tab, `${kit.errText(e)} Press Enter to try again.`);
      return;
    }
    if (tab.closed) {
      forget(info.id);
      early.delete(info.id);
      api.close(info.id).catch(() => {});
      return;
    }
    Object.assign(tab, { id: info.id, shell: info.shell, cwd: info.cwd, label: info.label, folder: info.folder, state: 'live' });
    byId.set(tab.id, tab);
    renderTab(tab);
    api.resize(tab.id, tab.term.cols, tab.term.rows); // it may have changed size while it started
    const before = early.get(tab.id);
    early.delete(tab.id);
    if (before) for (const d of before.data) output(tab, d);
    for (const d of tab.input.splice(0)) send(tab, d);
    tab.inputSize = 0;
    if (before && before.exit) exited(before.exit);
  }

  function output(tab, data) {
    tab.write(data);
    tab.wrote = true;
  }

  function earlyFor(id) {
    const now = Date.now();
    for (const [k, v] of early) if (now - v.at > 30000) early.delete(k);
    if (!early.has(id)) early.set(id, { at: now, data: [], exit: null });
    return early.get(id);
  }

  function forget(id) {
    gone.add(id);
    if (gone.size > 200) gone.delete(gone.values().next().value);
  }

  /** The shell of a tab ended: it closed by itself (exit) or went with the agent engine (engine). */
  function exited(ev) {
    const tab = byId.get(ev.id);
    if (!tab) {
      if (!gone.has(ev.id)) earlyFor(ev.id).exit = ev;
      return;
    }
    byId.delete(ev.id);
    forget(ev.id);
    tab.id = '';
    tab.state = 'ended';
    if (ev.reason === 'exit' && (ev.code === 0 || ev.code == null)) {
      closeTab(tab, true); // typed exit: the tab goes, as in other editors
      return;
    }
    renderTab(tab);
    note(tab, ev.reason === 'engine' ? 'The shell ended when the agent engine stopped. Press Enter to start a new one.' : `The shell ended with code ${ev.code}. Press Enter to start a new one.`);
  }

  api.onData((batch) => {
    if (!Array.isArray(batch)) return;
    for (const item of batch) {
      if (!item || typeof item.id !== 'string' || typeof item.data !== 'string') continue;
      const tab = byId.get(item.id);
      try {
        if (tab) output(tab, item.data);
        else if (!gone.has(item.id)) earlyFor(item.id).data.push(item.data);
      } catch {} // a terminal that fails to take its output does not keep it from the others in the batch
    }
  });
  api.onExit((ev) => {
    if (ev && typeof ev.id === 'string') exited(ev);
  });

  async function newTab(opts = {}) {
    if (onOther() || connecting()) return null;
    show(false);
    let T;
    try {
      [T] = await Promise.all([loadXterm(), loadInfo().catch(() => [])]);
    } catch (e) {
      say(kit.errText(e), true);
      if (!tabs.length) hide();
      return null;
    }
    if (!show(false)) return null; // xterm measures its font in a drawer that shows
    const tab = makeTab(opts);
    tabs.push(tab);
    activate(tab, false);
    tab.term = createXterm(T, tab);
    activate(tab, true);
    startShell(tab);
    return tab;
  }

  function closeTab(tab, already) {
    if (!tab || tab.closed) return;
    tab.closed = true;
    if (tab.id) {
      byId.delete(tab.id);
      forget(tab.id);
      if (!already) api.close(tab.id).catch(() => {});
      tab.id = '';
    }
    const i = tabs.indexOf(tab);
    if (i >= 0) tabs.splice(i, 1);
    const hadFocus = drawer.contains(document.activeElement);
    try {
      if (tab.term) tab.term.dispose();
    } catch {}
    tab.pane.remove();
    tab.tabEl.remove();
    sweepSheets();
    if (active === tab) {
      active = null;
      const next = tabs[Math.min(i, tabs.length - 1)];
      if (next) activate(next, hadFocus);
    }
    // What had focus (the terminal, or the x) is gone from the page by now: say so, and the composer gets it back.
    if (!tabs.length) hide(hadFocus);
  }

  // ---------- showing and hiding ----------
  function show(focus) {
    if (onOther() || connecting() || !main) return false;
    const was = drawer.hidden;
    drawer.hidden = false;
    main.classList.add('term-open');
    toggleBtn.setAttribute('aria-pressed', 'true');
    if (was) {
      applyHeight(false);
      if (tabs.length) retheme();
    }
    if (active) {
      fit(active);
      if (focus && active.term) active.term.focus();
    }
    return true;
  }
  /** hadFocus: true when the drawer had focus before a part of it went away (closeTab). */
  function hide(hadFocusBefore) {
    if (drawer.hidden) return;
    const hadFocus = hadFocusBefore === true || drawer.contains(document.activeElement);
    closeMenu(false);
    drawer.hidden = true;
    if (main) main.classList.remove('term-open');
    toggleBtn.setAttribute('aria-pressed', 'false');
    if (hadFocus) {
      const input = document.getElementById('input');
      if (input && input.offsetParent) input.focus();
      else toggleBtn.focus();
    }
  }
  /** The drawer opens with the terminals it had, or a new one. */
  async function open() {
    if (!show(true)) return;
    if (!tabs.length) await newTab();
  }
  function toggle(fromKey) {
    if (drawer.hidden) return open();
    // Ctrl+` from elsewhere in the window goes to the open terminal first, as in code editors.
    if (fromKey && active && active.term && !drawer.contains(document.activeElement)) {
      active.term.focus();
      return undefined;
    }
    hide();
    return undefined;
  }

  toggleBtn.addEventListener('click', () => {
    if (!onOther()) toggle(false); // while driving another computer its title says why it does nothing
  });
  addBtn.addEventListener('click', () => newTab());
  hideBtn.addEventListener('click', hide);

  document.addEventListener(
    'keydown',
    (e) => {
      const act = kit.keyAction(e);
      if (!act || e.isComposing || document.querySelector('dialog[open]')) return;
      e.preventDefault();
      e.stopPropagation(); // not on to the shell: ^` would be a NUL there
      if (e.repeat || onOther() || connecting()) return;
      if (act === 'toggle') toggle(true);
      else newTab();
    },
    true,
  );

  // ---------- the menu ----------
  function closeMenu(focusButton) {
    if (menu.hidden) return;
    menu.hidden = true;
    moreBtn.setAttribute('aria-expanded', 'false');
    if (focusButton) moreBtn.focus();
  }
  async function openMenu() {
    const list = await loadInfo(true).catch(() => []);
    menu.replaceChildren();
    const item = (text, fn) => {
      const b = el('button', { type: 'button', role: 'menuitem', tabindex: '-1' }, text);
      b.addEventListener('click', () => {
        closeMenu(false);
        fn();
      });
      menu.append(b);
    };
    for (const s of list) item(`New ${s.label}`, () => newTab({ shell: s.name }));
    if (list.length) menu.append(el('div', { class: 'term-menu-line', role: 'separator' }));
    item('Open in system terminal', openSystem);
    item('Clear', () => active && active.term && active.term.clear());
    menu.hidden = false;
    moreBtn.setAttribute('aria-expanded', 'true');
    menu.querySelector('button').focus();
  }
  moreBtn.addEventListener('click', () => (menu.hidden ? openMenu() : closeMenu(true)));
  menu.addEventListener('keydown', (e) => {
    const items = [...menu.querySelectorAll('button')];
    const at = items.indexOf(document.activeElement);
    if (e.key === 'Escape') closeMenu(true);
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') items[(at + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus();
    else if (e.key === 'Home' || e.key === 'End') items[e.key === 'Home' ? 0 : items.length - 1].focus();
    else if (e.key === 'Tab') closeMenu(false);
    else return;
    if (e.key !== 'Tab') e.preventDefault();
    e.stopPropagation(); // Escape here closes the menu, not the side panel
  });
  document.addEventListener('pointerdown', (e) => {
    if (!menu.hidden && !moreWrap.contains(e.target)) closeMenu(false);
  });

  /** "Open in system terminal": the system's own terminal app, in the open tab's folder. */
  async function openSystem() {
    try {
      const r = await api.openSystem(active && active.cwd ? active.cwd : undefined);
      ui.lastSystem = r;
      say(`Opened ${r.app}.`, true);
    } catch (e) {
      say(kit.errText(e), true);
    }
  }

  // ---------- this computer only, signed in ----------
  let wasOther = false;
  let hiddenForOther = false;
  function renderPlace() {
    const other = onOther();
    toggleBtn.setAttribute('aria-disabled', String(other));
    toggleBtn.title = other ? LOCAL_ONLY : TITLE;
    if (other === wasOther) return;
    wasOther = other;
    if (other) {
      engineReady = false;
      if (!drawer.hidden) {
        hide();
        hiddenForOther = true;
      }
      return;
    }
    exyle.state().then((s) => setEngine(s && s.engine)).catch(() => {});
    if (hiddenForOther) {
      hiddenForOther = false;
      if (tabs.length) show(false);
    }
  }
  if (appEl) new MutationObserver(renderPlace).observe(appEl, { attributes: true, attributeFilter: ['class'] });
  renderPlace();

  function setEngine(s) {
    const was = engineReady;
    engineReady = Boolean(s && s.status === 'ready') && !onOther();
    if (engineReady && !was) {
      infoLoaded = null; // its shells, read again
      for (const t of tabs) if (t.state === 'waiting') startShell(t);
    }
  }
  exyle.onStatus((s) => setEngine(s));
  exyle
    .state()
    .then((s) => {
      if (s && s.platform) platform = s.platform;
      setEngine(s && s.engine);
    })
    .catch(() => {});
  // Terminals an earlier page of this window opened (the page was loaded again): nothing shows them now.
  api
    .list()
    .then((list) => {
      for (const p of list || []) if (p.mine && !byId.has(p.id)) api.close(p.id).catch(() => {});
    })
    .catch(() => {});

  Object.assign(ui, {
    isOpen: () => !drawer.hidden,
    tabs: () => tabs.slice(),
    active: () => active,
    height: () => height,
    open,
    hide,
    toggle: () => toggle(false),
    newTab,
    closeTab: (tab) => closeTab(tab),
    retheme,
    openMenu,
  });
  window.exyleTerminal = ui;
})();
