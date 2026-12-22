'use strict';
/**
 * The app off-screen against a stand-in gateway (run-everything-selftest.js): a chat with no folder that makes a
 * picture shown in the conversation, a voice call in the conversation with a stand-in voice service, and a project.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('chats, pictures, voice and projects in the real window', { timeout: 330000 }, () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, 'run-everything-selftest.js')], { encoding: 'utf8', timeout: 320000 });
  const text = `${r.stdout}\n${r.stderr}`;
  assert.equal(r.status, 0, text.slice(-4000));
  assert.match(text, /"ok": true/);
});
