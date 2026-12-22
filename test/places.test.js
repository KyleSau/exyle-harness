'use strict';
/** Chats and projects (main/places.js): a chat needs no folder; a project is a folder the person opened. */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const places = require('../src/main/places');

const settingsWith = (data) => ({ get: (k) => data[k] });
const userData = path.join('C:', 'Users', 'me', 'AppData', 'Roaming', 'exyle');

test('a chat runs in the app\'s own chats folder; the engine starts in the open project, else there', () => {
  const chats = places.chatsDir(userData);
  assert.equal(chats, path.join(userData, 'chats'));
  assert.equal(places.engineWorkspace(settingsWith({ workspace: '' }), userData), chats, 'no folder needed to chat');
  assert.equal(places.engineWorkspace(settingsWith({ workspace: 'D:\\code\\site' }), userData, () => true), 'D:\\code\\site');
  assert.equal(places.engineWorkspace(settingsWith({ workspace: 'D:\\gone' }), userData, () => false), chats, 'a folder that went away is no project');
  assert.equal(places.projectOf(settingsWith({ workspace: undefined })), '');
});

test('only the sessions started in a place are listed there (the engine lists every non-git folder together)', () => {
  const list = [
    { id: 'ses_1', directory: path.join(userData, 'chats') },
    { id: 'ses_2', directory: 'D:\\code\\site' },
    { id: 'ses_3', directory: 'd:/code/site/' },
    { id: 'ses_4' },
  ];
  assert.deepEqual(places.sessionsIn(list, path.join(userData, 'chats')).map((s) => s.id), ['ses_1']);
  assert.deepEqual(places.sessionsIn(list, 'D:\\code\\site').map((s) => s.id), process.platform === 'linux' ? ['ses_2'] : ['ses_2', 'ses_3']);
  assert.deepEqual(places.sessionsIn(null, 'x'), []);
});

test('recent projects: newest first, no repeats, a few at most', () => {
  let list = [];
  for (const p of ['A', 'B', 'C', 'B']) list = places.remember(list, path.resolve(p));
  assert.deepEqual(list.map((p) => path.basename(p)), ['B', 'C', 'A']);
  for (let i = 0; i < 20; i++) list = places.remember(list, path.resolve(`p${i}`));
  assert.equal(list.length, places.MAX_PROJECTS);
  assert.deepEqual(places.remember(['x', 7, null, ''], 'y'), ['y', 'x']);
});

test('what the window says: chat is a chat, anything else is the project', () => {
  assert.equal(places.whereOf('chat'), 'chat');
  for (const w of ['project', undefined, '', 'CHAT', 'other']) assert.equal(places.whereOf(w), 'project');
  assert.ok(places.sameDir('C:\\a\\b\\', 'c:/a/b', 'win32'));
  assert.ok(!places.sameDir('/a/B', '/a/b', 'linux'));
  assert.ok(!places.sameDir('', ''));
});

test('the folder the app used before chats existed is offered once as a project', () => {
  const data = { workspace: '', projects: [] };
  const settings = { get: (k) => data[k], set: (p) => Object.assign(data, p) };
  assert.equal(places.adoptOldDefault(settings, 'C:\\Users\\me\\Documents', () => true), true);
  assert.deepEqual(data.projects, [path.join('C:\\Users\\me\\Documents', 'exyle')]);
  assert.equal(data.places, 1);
  data.projects = [];
  assert.equal(places.adoptOldDefault(settings, 'C:\\Users\\me\\Documents', () => true), false, 'only once');
  assert.deepEqual(data.projects, []);
  const fresh = { places: 0 };
  assert.equal(places.adoptOldDefault({ get: (k) => fresh[k], set: (p) => Object.assign(fresh, p) }, 'D:\\docs', () => false), false);
  assert.equal(fresh.places, 1);
});
