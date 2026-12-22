'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { registerExtras } = require('../src/main/desk-extras');

test('Quick Ask keeps its working shortcut if a proposed replacement fails', () => {
  const registered = new Set();
  const extras = registerExtras({
    app: { on() {} },
    ipcMain: { handle() {} },
    settings: { get: () => 'Control+Space' },
    globalShortcut: {
      register(key) {
        if (key === 'Alt+Space') return false;
        if (key === 'Control+Alt+Space') throw new Error('Unavailable');
        registered.add(key);
        return true;
      },
      unregister(key) { registered.delete(key); },
    },
  });
  assert.equal(extras.applyQuickAsk(), '');
  for (const invalid of ['Alt+Space', 'Control+Alt+Space', 'Not a key']) {
    assert.ok(extras.applyQuickAsk(invalid));
    assert.deepEqual([...registered], ['Control+Space']);
  }
  assert.equal(extras.applyQuickAsk('Control+Shift+Space'), '');
  assert.deepEqual([...registered], ['Control+Shift+Space']);
  assert.equal(extras.applyQuickAsk(''), '');
  assert.equal(registered.size, 0);
});
