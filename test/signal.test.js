'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Exercise the real draw loop with a manual frame clock, counting each canvas
// repaint and every queued callback, including callbacks that paint nothing.
function display(visible, focused = true) {
  const window = new EventTarget();
  const document = new EventTarget();
  const draws = {};
  const callbacks = new Map();
  const observers = new Map();
  let time = 0, id = 0, resize;
  const canvas = name => {
    draws[name] = 0;
    const context = {
      scale() {}, fillText() {}, fillRect() {}, drawImage() {},
      clearRect() { draws[name]++; },
    };
    return { id: name, clientWidth: visible.includes(name) ? 160 : 0, clientHeight: 120, getContext: () => context };
  };
  const canvases = { matrix: canvas('matrix'), 'connect-rain': canvas('connect-rain'), trace: canvas('trace') };
  Object.assign(document, {
    body: {}, documentElement: { classList: new Set() }, hidden: false,
    hasFocus: () => focused, getElementById: id => canvases[id], createElement: () => canvas('atlas'),
    querySelector: selector => selector === 'dialog[open]' && document.dialog,
  });
  document.documentElement.classList.contains = Set.prototype.has;
  const file = path.join(__dirname, '../src/renderer/signal.js');
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    document, window, devicePixelRatio: 1, getComputedStyle: () => ({ getPropertyValue: () => '#abc' }),
    performance: { now: () => time },
    requestAnimationFrame(fn) { callbacks.set(++id, fn); return id; },
    cancelAnimationFrame(key) { callbacks.delete(key); },
    ResizeObserver: class { constructor(fn) { resize = fn; } observe() {} },
    MutationObserver: class { constructor(fn) { this.fn = fn; } observe(node) { observers.set(node, this.fn); } },
  }, { filename: file });
  resize();
  return {
    draws, canvases, resize, pending: () => callbacks.size,
    tick(ms) {
      time += ms;
      const current = [...callbacks.values()];
      callbacks.clear();
      for (const fn of current) fn(time);
    },
    fire: type => document.dispatchEvent(new Event(type)),
    focus(value) { focused = value; window.dispatchEvent(new Event(value ? 'focus' : 'blur')); },
    hide(value) { document.hidden = value; this.fire('visibilitychange'); },
    dialog(value) { document.dialog = value; observers.get(document.body)([{ target: { localName: 'dialog' } }]); },
    still(value) {
      const root = document.documentElement;
      root.classList[value ? 'add' : 'delete']('still');
      observers.get(root)();
    },
  };
}

test('rain rests without queued frames and input extends or restarts it', () => {
  for (const name of ['matrix', 'connect-rain']) {
    const d = display([name]);
    assert.equal(d.draws[name], 1);
    d.tick(1500);
    d.fire('pointermove');
    d.tick(2000);
    assert.equal(d.draws[name], 3);
    d.tick(1100);
    assert.equal(d.pending(), 0);
    d.tick(60000);
    assert.equal(d.draws[name], 3);
    d.resize();
    assert.equal(d.draws[name], 4, 'an idle resize still paints once');
    assert.equal(d.pending(), 0);
    d.fire('keydown');
    d.fire('pointerdown');
    assert.equal(d.pending(), 1);
    d.tick(50);
    assert.equal(d.draws[name], 5);
  }
});

test('activity trace runs independently of rain and stops when the task ends', () => {
  const d = display(['matrix', 'trace']);
  for (let i = 0; i < 60; i++) d.tick(1000 / 60);
  assert.equal(d.draws.matrix, 25, 'initial paint and 24 rain frames');
  assert.equal(d.draws.trace, 61, 'initial paint and 60 trace frames');
  d.tick(4000);
  d.tick(50);
  assert.equal(d.draws.matrix, 25);
  assert.equal(d.draws.trace, 63);
  d.canvases.trace.clientWidth = 0;
  d.resize();
  assert.equal(d.pending(), 0);
});

test('blur, hidden windows, dialogs and reduced motion keep both canvases still', () => {
  const d = display(['matrix', 'trace'], false);
  assert.equal(d.draws.matrix, 1, 'offscreen launch has a static frame');
  d.fire('pointermove');
  assert.equal(d.pending(), 0);
  d.focus(true);
  assert.equal(d.pending(), 1);
  for (const [change, paused] of [['focus', false], ['hide', true], ['dialog', true], ['still', true]]) {
    d[change](paused);
    const before = { ...d.draws };
    d.fire('wheel');
    d.tick(50);
    assert.deepEqual(d.draws, before, change);
    assert.equal(d.pending(), 0, change);
    d[change](!paused);
    assert.equal(d.pending(), 1, change);
  }
  d.canvases.matrix.clientWidth = d.canvases.trace.clientWidth = 0;
  d.resize();
  d.fire('keydown');
  assert.equal(d.pending(), 0, 'an ordinary conversation has no active canvases');
});
