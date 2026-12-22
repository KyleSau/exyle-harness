'use strict';
/**
 * The terminal drawer's helpers (renderer/terminal.js, window.exyleTerminalKit): colors from the theme, the keys it
 * takes for itself, how many rows and columns fit, the drawer's height. Run without a page, as update-pill.test.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadKit() {
  const window = {}; // no window.exyle: the script defines its helpers and builds nothing
  const file = path.join(__dirname, '..', 'src', 'renderer', 'terminal.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), vm.createContext({ window }), { filename: file });
  // Arrays and objects made in the script's context have that context's prototypes: compare them as plain data.
  // A function it hands back (pacer's write) stays a function.
  const plain = (v) => (v === undefined || typeof v === 'function' ? v : JSON.parse(JSON.stringify(v)));
  return Object.fromEntries(Object.entries(window.exyleTerminalKit).map(([k, f]) => [k, typeof f === 'function' ? (...a) => plain(f(...a)) : f]));
}
const kit = loadKit();
const rgb = (h) => kit.parseColor(h).slice(0, 3);
const contrast = (a, b) => {
  const [x, y] = [kit.luminance(rgb(a)), kit.luminance(rgb(b))].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
};

/** The variables terminal.js reads, per theme: the app's two, and the redesign's five. */
const shared = { text: '#f1f4f3', dim: '#a1a9ab', ok: '#5ce6ab', warn: '#ffc57c', bad: '#ff9295', fn: '#94bcff', kw: '#d0adff', type: '#7fcfc0' };
const THEMES = {
  dark: { bg: '#0b0c14', text: '#f6f6ff', dim: '#a5a7bd', accent: '#b4abff', line2: '#404358', ok: '#72d8b9', warn: '#ffcd89', bad: '#ffa4a4', fn: '#94bcff', kw: '#d0adff', type: '#7fcfc0' },
  light: { bg: '#fafaff', text: '#1c1d30', dim: '#5a5c76', accent: '#5846c2', line2: '#c5c7d9', ok: '#117255', warn: '#91530e', bad: '#b7304c', fn: '#215baf', kw: '#6343cf', type: '#066862' },
  matrix: { ...shared, bg: '#080a0b', line2: '#3c4347', accent: '#61f5a7' },
  graphite: { ...shared, bg: '#1a1a1b', line2: '#515156', dim: '#aeafb3', accent: '#eff0f3' },
  ion: { ...shared, bg: '#0a111d', line2: '#37516f', dim: '#9fb3c9', accent: '#67dcff' },
  ember: { ...shared, bg: '#181412', line2: '#5a4b42', text: '#fff6ef', dim: '#bcaea3', accent: '#ffab68', warn: '#ffdc7d' },
  daylight: { bg: '#f7f9f8', line2: '#bcc7c2', text: '#17241e', dim: '#56635e', accent: '#03704c', ok: '#09784e', warn: '#91530e', bad: '#b7304c', fn: '#215baf', kw: '#6343cf', type: '#066862' },
};
const varsOf = (theme) => Object.fromEntries(Object.entries(theme).map(([k, v]) => [k, rgb(v)]));
const ANSI = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];

test('colors as getComputedStyle gives them, and #hex', () => {
  assert.deepEqual(kit.parseColor('rgb(11, 12, 20)'), [11, 12, 20, 1]);
  assert.deepEqual(kit.parseColor('rgba(180, 171, 255, 0.5)'), [180, 171, 255, 0.5]);
  assert.deepEqual(kit.parseColor('rgb(1 2 3 / 25%)'), [1, 2, 3, 0.25]);
  assert.deepEqual(kit.parseColor('color(srgb 1 0.5 0)'), [255, 128, 0, 1]);
  assert.deepEqual(kit.parseColor('color(srgb 0.2 0.4 0.6 / 0.5)'), [51, 102, 153, 0.5]);
  assert.deepEqual(kit.parseColor('#abc'), [170, 187, 204, 1]);
  assert.deepEqual(kit.parseColor('#B4ABFF'), [180, 171, 255, 1]);
  assert.deepEqual(kit.parseColor('#00000080'), [0, 0, 0, 0.502]);
  assert.equal(kit.parseColor('oklch(0.7 0.1 200)'), null, 'other forms go through a canvas in the window');
  assert.equal(kit.parseColor(''), null);
  assert.equal(kit.parseColor('#12345'), null);
  assert.equal(kit.hex([180, 171, 255]), '#b4abff');
  assert.equal(kit.hex([180, 171, 255], 0.3), '#b4abff4d');
  assert.deepEqual(kit.mix([0, 0, 0], [255, 255, 255], 0.5), [128, 128, 128]);
});

test('the terminal takes its colors from each theme, readable on its background', () => {
  for (const [name, theme] of Object.entries(THEMES)) {
    const t = kit.themeFrom(varsOf(theme));
    const light = name === 'light' || name === 'daylight';
    assert.equal(t.background, theme.bg, name);
    assert.equal(t.foreground, theme.text, name);
    assert.equal(t.cursor, theme.accent, name);
    assert.equal(t.cursorAccent, theme.bg, name);
    assert.match(t.selectionBackground, /^#[0-9a-f]{8}$/, `${name}: the selection lets the text show through`);
    assert.ok(t.selectionBackground.startsWith(theme.accent), name);
    assert.equal(t.red, theme.bad, name);
    assert.equal(t.green, theme.ok, name);
    assert.equal(t.yellow, theme.warn, name);
    assert.equal(t.blue, theme.fn, name);
    assert.equal(t.black, light ? theme.text : theme.line2, name);
    for (const c of ANSI) {
      for (const key of [c, `bright${c[0].toUpperCase()}${c.slice(1)}`]) assert.match(t[key], /^#[0-9a-f]{6}$/, `${name} ${key}`);
    }
    assert.ok(contrast(t.foreground, t.background) >= 7, `${name}: text`);
    for (const c of ['red', 'green', 'yellow', 'blue', 'magenta', 'cyan']) {
      assert.ok(contrast(t[c], t.background) >= 3, `${name} ${c}: ${contrast(t[c], t.background).toFixed(2)}`);
    }
    assert.notEqual(t.brightRed, t.red, `${name}: bright colors differ`);
  }
});

test('Ctrl+` shows and hides the drawer and Ctrl+Shift+` opens another terminal, on every system', () => {
  const key = (o) => ({ type: 'keydown', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, key: '', code: '', ...o });
  assert.equal(kit.keyAction(key({ ctrlKey: true, key: '`', code: 'Backquote' })), 'toggle');
  assert.equal(kit.keyAction(key({ ctrlKey: true, key: 'Dead', code: 'Backquote' })), 'toggle', 'a layout where ` is a dead key');
  assert.equal(kit.keyAction(key({ ctrlKey: true, shiftKey: true, key: '~', code: 'Backquote' })), 'new');
  assert.equal(kit.keyAction(key({ metaKey: true, key: '`', code: 'Backquote' })), null, 'Cmd+` stays the Mac\'s window switcher');
  assert.equal(kit.keyAction(key({ ctrlKey: true, altKey: true, key: '`', code: 'Backquote' })), null);
  assert.equal(kit.keyAction(key({ key: '`', code: 'Backquote' })), null, 'a plain ` is typed');
  assert.equal(kit.keyAction(key({ type: 'keyup', ctrlKey: true, key: '`', code: 'Backquote' })), null);
  assert.equal(kit.keyAction(key({ ctrlKey: true, key: 'b', code: 'KeyB' })), null);
});

test('in a terminal only Ctrl+Shift+C and Ctrl+Shift+V are not the shell\'s', () => {
  const key = (o) => ({ type: 'keydown', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, ...o });
  assert.equal(kit.termKey(key({ shiftKey: true, key: 'C', code: 'KeyC' })), 'copy');
  assert.equal(kit.termKey(key({ shiftKey: true, key: 'V', code: 'KeyV' })), 'paste');
  assert.equal(kit.termKey(key({ key: 'c', code: 'KeyC' })), null, 'Ctrl+C goes to the shell');
  assert.equal(kit.termKey(key({ key: 'v', code: 'KeyV' })), null);
  assert.equal(kit.termKey(key({ key: 'Escape', code: 'Escape', ctrlKey: false })), null, 'Escape goes to the shell');
  assert.equal(kit.termKey(key({ shiftKey: true, altKey: true, key: 'C', code: 'KeyC' })), null);
});

test('rows and columns that fit, and the drawer\'s height', () => {
  assert.deepEqual(kit.fitSize({ width: 800, height: 300, padH: 12, padV: 6, cellW: 8.4, cellH: 18, scrollbar: 14 }), { cols: 92, rows: 16 });
  assert.deepEqual(kit.fitSize({ width: 10, height: 5, cellW: 8, cellH: 18 }), { cols: 2, rows: 1 }, 'never below 2 by 1');
  assert.equal(kit.fitSize({ width: 800, height: 300, cellW: 0, cellH: 18 }), null, 'the font is not measured yet');
  assert.equal(kit.fitSize({ width: 0, height: 0, cellW: 8, cellH: 18 }), null, 'hidden');
  assert.deepEqual(kit.fitSize({ width: 100000, height: 100000, cellW: 1, cellH: 1 }), { cols: 1000, rows: 500 });
  assert.equal(kit.clampHeight(300, 800), 300);
  assert.equal(kit.clampHeight(50, 800), 120, 'at least 120 pixels');
  assert.equal(kit.clampHeight(700, 800), 560, 'at most 70% of the column');
  assert.equal(kit.clampHeight(NaN, 800), 300);
  assert.equal(kit.clampHeight('abc', 800), 300);
  assert.equal(kit.clampHeight(300, 100), 120);
});

test('long input in pieces, never splitting a character', () => {
  assert.deepEqual(kit.chunks('abcde', 2), ['ab', 'cd', 'e']);
  const s = 'a\u{1F600}b';
  const parts = kit.chunks(s, 2);
  assert.deepEqual(parts, ['a', '\u{1F600}', 'b']);
  assert.equal(parts.join(''), s);
  assert.deepEqual(kit.chunks('', 4), []);
  const big = 'x'.repeat(65536 * 2 + 5);
  assert.deepEqual(kit.chunks(big).map((p) => p.length), [65536, 65536, 5]);
});

test('output goes at the pace the terminal reads it; past that only the newest is kept, and the tab says so', () => {
  const writes = [];
  const term = { write: (data, done) => writes.push({ data, done }) };
  const write = kit.pacer(term, { most: 100, keep: 50 });
  write('a'.repeat(80));
  write('b'.repeat(40)); // 80 waiting is not too many yet
  write('c'.repeat(30)); // 120 waiting: held back
  assert.deepEqual(writes.map((w) => w.data.length), [80, 40]);
  write(`${'x'.repeat(30)}\n${'d'.repeat(40)}`); // held 101 > 50: the oldest goes, from the next line start
  writes[0].done(); // 40 waiting: it goes on
  assert.equal(writes.length, 4, 'a line saying what was skipped, then what was kept');
  assert.ok(writes[2].data.startsWith('\x18\r\n'), 'CAN first, so a cut escape sequence ends');
  assert.match(writes[2].data, /1 KB of output was skipped: it came faster than it could be shown\./);
  assert.equal(writes[3].data, 'd'.repeat(40));
  for (const w of writes.slice(1)) w.done();
  write('e');
  assert.equal(writes[4].data, 'e', 'caught up: straight through again');

  // A flood: never more than `most` (and the piece that crossed it) waits in the terminal; the end always shows.
  const got = [];
  const flood = kit.pacer({ write: (data, done) => got.push({ data, done }) }, { most: 100, keep: 50 });
  for (let i = 0; i < 1000; i += 1) flood(`line ${String(i).padStart(4, '0')}\n`);
  assert.ok(got.reduce((n, w) => n + w.data.length, 0) <= 110);
  for (let i = 0; i < got.length; i += 1) got[i].done(); // the terminal reads everything (more may arrive meanwhile)
  const text = got.map((w) => w.data).join('');
  assert.ok(text.endsWith('line 0999\n'), 'the newest output, a prompt for one, always shows');
  assert.match(text, /\d+ KB of output was skipped/);
  const nums = [...text.matchAll(/line (\d{4})\n/g)].map((m) => Number(m[1]));
  assert.ok(nums.every((n, i) => i === 0 || n > nums[i - 1]), 'in order, nothing twice');

  // Ordinary output is never held.
  const plainWrites = [];
  const normal = kit.pacer({ write: (data) => plainWrites.push(data) });
  for (let i = 0; i < 50; i += 1) normal('x'.repeat(65536));
  assert.equal(plainWrites.length, 50);
  assert.equal(kit.amount(500), '1 KB');
  assert.equal(kit.amount(5 * 1048576), '5.0 MB');
});

test('tab names and error text', () => {
  assert.deepEqual(kit.tabParts({ label: 'PowerShell', folder: 'site' }), { name: 'PowerShell', dir: 'site' });
  assert.deepEqual(kit.tabParts({}), { name: 'Terminal', dir: '' });
  assert.equal(kit.errText(new Error("Error invoking remote method 'term:create': Error: Terminals are local. Switch to This computer to use one.")), 'Terminals are local. Switch to This computer to use one.');
  assert.equal(kit.errText(new Error('plain')), 'plain');
});

test('the window never says "credit", and its text has no em dashes', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'terminal.js'), 'utf8') + fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'terminal.js'), 'utf8');
  assert.doesNotMatch(text, /credit/i);
  assert.doesNotMatch(text, /—/);
});
