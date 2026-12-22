'use strict';
// Skills (src/main/skills.js) and how they reach the engine's settings (engine-config.js).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const skills = require('../src/main/skills');
const { engineConfig } = require('../src/main/engine-config');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-skilltest-'));
const write = (dir, name, desc, body = 'Do it.') => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---\n\n${body}\n`);
};

test('parseSkill reads the header and the body', () => {
  assert.deepStrictEqual(skills.parseSkill('---\nname: a-b\ndescription: "Say \\"hi\\""\n---\n\nBody'), { name: 'a-b', description: 'Say "hi"', body: '\nBody' });
  assert.strictEqual(skills.parseSkill('---\r\nname: x\r\ndescription: >\r\n  folded\r\n  text\r\n---\r\nB').description, 'folded text');
  assert.strictEqual(skills.parseSkill('no header'), null);
});

test('create writes SKILL.md in the app folder and refuses bad or taken names', () => {
  const d = tmp();
  skills.create(d, { name: 'release-notes', description: 'When asked for notes', instructions: 'List changes.' });
  const file = path.join(skills.ownDir(d), 'release-notes', 'SKILL.md');
  const s = skills.parseSkill(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(s.name, 'release-notes');
  assert.strictEqual(s.description, 'When asked for notes');
  assert.throws(() => skills.create(d, { name: 'release-notes', description: 'x', instructions: 'y' }), /already/);
  assert.throws(() => skills.create(d, { name: 'Bad Name', description: 'x', instructions: 'y' }), /lowercase/);
  assert.throws(() => skills.create(d, { name: '../up', description: 'x', instructions: 'y' }), /lowercase/);
  assert.throws(() => skills.create(d, { name: 'customize-opencode', description: 'x', instructions: 'y' }), /taken/);
  assert.throws(() => skills.create(d, { name: 'ok', description: 'two\nlines', instructions: 'y' }), /one line/);
  assert.throws(() => skills.create(d, { name: 'ok', description: 'x', instructions: '  ' }), /instructions/);
});

test('importFolder copies the skill with its files, skips links and junk, and refuses folders without SKILL.md', () => {
  const d = tmp();
  const src = path.join(tmp(), 'tidy');
  write(src, 'tidy-notes', 'Tidy notes');
  fs.mkdirSync(path.join(src, 'scripts'));
  fs.writeFileSync(path.join(src, 'scripts', 'tidy.py'), 'print(1)');
  fs.mkdirSync(path.join(src, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(src, 'node_modules', 'x', 'big.js'), 'x');
  const r = skills.importFolder(d, src);
  assert.deepStrictEqual(r, { name: 'tidy-notes', files: 2 });
  assert.ok(fs.existsSync(path.join(skills.ownDir(d), 'tidy-notes', 'scripts', 'tidy.py')));
  assert.ok(!fs.existsSync(path.join(skills.ownDir(d), 'tidy-notes', 'node_modules')));
  assert.throws(() => skills.importFolder(d, src), /already/);
  assert.throws(() => skills.importFolder(d, tmp()), /no SKILL\.md/);
});

test('remove deletes only the app\'s own skills', () => {
  const d = tmp();
  skills.create(d, { name: 'mine', description: 'x', instructions: 'y' });
  assert.throws(() => skills.remove(d, 'other'), /Only skills you added/);
  skills.remove(d, 'mine');
  assert.ok(!fs.existsSync(path.join(skills.ownDir(d), 'mine')));
});

test('list shows a folder\'s skills as not in use until the person says so, and which are off', () => {
  const d = tmp();
  const ws = tmp();
  skills.create(d, { name: 'mine', description: 'x', instructions: 'y' });
  write(path.join(ws, '.claude', 'skills', 'proj'), 'proj', 'From the project');
  let l = skills.list({ engineDataDir: d, workspace: ws, used: [], off: ['mine'] });
  assert.deepStrictEqual(l.folder, { dirs: ['.claude/skills'], inUse: false, count: 1 });
  assert.deepStrictEqual(l.skills.map((s) => [s.name, s.source, s.inUse, s.on]), [['mine', 'mine', true, false], ['proj', 'folder', false, true]]);
  assert.deepStrictEqual(skills.pathsInUse(ws, []), []);
  const used = skills.folderSkillDirs(ws);
  l = skills.list({ engineDataDir: d, workspace: ws, used, off: [] });
  assert.strictEqual(l.folder.inUse, true);
  assert.deepStrictEqual(skills.pathsInUse(ws, used), [path.join(ws, '.claude', 'skills')]);
  // Another project's folders are not this one's.
  assert.deepStrictEqual(skills.pathsInUse(tmp(), used), []);
  assert.strictEqual(skills.list({ engineDataDir: d, workspace: '', used, off: [] }).folder, null);
});

test('engine settings: skills allowed except the off ones and the built-in one, in every mode, folder paths passed', () => {
  const abs = path.resolve('/p/.claude/skills');
  for (const control of ['off', 'ask', 'always']) {
    const cfg = engineConfig({ gatewayURL: 'http://127.0.0.1:1/v1', control, skillPaths: [abs, 'relative/no'], skillsOff: ['tidy'] });
    assert.deepStrictEqual(cfg.permission.skill, { '*': 'allow', 'customize-opencode': 'deny', tidy: 'deny' });
    assert.deepStrictEqual(cfg.agent.chat.permission.skill, cfg.permission.skill);
    // The chat agent's own rule list: the skill rule comes after its catch-all deny, so it wins.
    const keys = Object.keys(cfg.agent.chat.permission);
    assert.ok(keys.indexOf('skill') > keys.indexOf('*'));
    assert.deepStrictEqual(cfg.skills, { paths: [abs] });
  }
  assert.strictEqual(engineConfig({ gatewayURL: 'http://x/v1' }).skills, undefined);
});
