'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Checkpoints } = require('../src/main/checkpoints');

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-cp-preview-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const ws = path.join(root, 'project');
  fs.mkdirSync(ws);
  const cp = new Checkpoints({ dataDir: root });
  const file = name => path.join(ws, name);
  const write = (name, text) => fs.writeFileSync(file(name), text);
  const read = name => fs.readFileSync(file(name), 'utf8');
  const sid = 'ses_one';
  write('changed.txt', 'original');
  write('missing.txt', 'missing');
  assert.ok(await cp.before(ws, sid));
  const created = Date.now();
  write('changed.txt', 'current');
  write('unrelated [x].txt', 'manual edit');
  write('excluded.log', 'ignored');
  fs.unlinkSync(file('missing.txt'));
  const preview = (redo = false) => cp.preview(ws, sid, redo ? null : 'msg_1', redo ? null : created);
  const restore = (token, redo = false, update = () => true, current = () => true) =>
    cp.restore(ws, sid, redo ? null : 'msg_1', redo ? null : created, token, update, current);
  return { ws, cp, sid, preview, restore, read, write, file };
}

test('Undo and Redo preview complete folder scope and preserve excluded files', async t => {
  const { preview, restore, read, file, ws } = await fixture(t);
  const undo = await preview();
  assert.equal(undo.folder, fs.realpathSync(ws));
  assert.deepEqual(undo.files, [
    { action: 'modify', path: 'changed.txt' }, { action: 'add', path: 'missing.txt' },
    { action: 'delete', path: 'unrelated [x].txt' },
  ]);
  assert.equal(read('changed.txt'), 'current');
  assert.equal(read('unrelated [x].txt'), 'manual edit');
  await restore(undo.token);
  assert.equal(read('changed.txt'), 'original');
  assert.equal(read('missing.txt'), 'missing');
  assert.equal(fs.existsSync(file('unrelated [x].txt')), false);
  const redo = await preview(true);
  assert.deepEqual(redo.files.map(x => x.action), ['modify', 'delete', 'add']);
  await restore(redo.token, true);
  assert.equal(read('unrelated [x].txt'), 'manual edit');
  assert.equal(read('excluded.log'), 'ignored');
  assert.equal(read('changed.txt'), 'current');
  await assert.rejects(preview(true), /unavailable/);
});

test('missing, stale, reused or wrong-folder confirmation cannot restore or mark a session', async t => {
  const { preview, restore, write, read } = await fixture(t);
  await assert.rejects(restore('unknown'), /[Pp]review/);
  const undo = await preview();
  write('new.txt', 'edited after preview');
  let called = false;
  const update = () => { called = true; };
  await assert.rejects(restore(undo.token, false, update), /changed/);
  await assert.rejects(restore(undo.token, false, update), /[Pp]review/);
  await assert.rejects(restore((await preview()).token, false, update, () => false), /project changed/);
  assert.equal(called, false);
  assert.equal(read('new.txt'), 'edited after preview');
  assert.equal(read('changed.txt'), 'current');
});

test('a failed engine update rolls back and pins a recovery tree in the private store', async t => {
  const { cp, ws, preview, restore, read } = await fixture(t);
  const undo = await preview();
  await assert.rejects(restore(undo.token, false, () => { throw new Error('session failed'); }), /session failed/);
  assert.equal(read('changed.txt'), 'current');
  assert.equal(read('unrelated [x].txt'), 'manual edit');
  assert.equal(await cp.git(ws, ['show', 'refs/exyle/recovery/' + undo.token + ':changed.txt']), 'current');
  await assert.rejects(preview(true), /unavailable/);
});

test('an ignored file in the way of a restore is never overwritten', async t => {
  const { write, read, preview } = await fixture(t);
  write('.gitignore', 'missing.txt\n');
  await preview();
  write('missing.txt', 'private copy');
  await assert.rejects(preview(), /conflicts/);
  assert.equal(read('missing.txt'), 'private copy');
});

for (const reason of ['another restore', 'a locked Git index']) {
  test(`a checkpoint skipped during ${reason} cannot undo the previous turn`, async t => {
    const { cp, ws, sid, write, read } = await fixture(t);
    const lock = path.join(cp.storeFor(ws), 'git', 'index.lock');
    if (reason === 'another restore') cp.restoring = true;
    else fs.writeFileSync(lock, '', { flag: 'wx' });
    assert.equal(await cp.prepareTurn(ws, sid), true);
    const skipped = Date.now();
    if (cp.restoring) cp.restoring = false;
    else fs.unlinkSync(lock);
    write('changed.txt', 'second turn');
    await assert.rejects(cp.preview(ws, sid, 'msg_2', skipped), /unavailable/);
    assert.deepEqual(await cp.changes(ws, sid, [{ id: 'msg_2', created: skipped }]), {});

    assert.ok(await cp.before(ws, sid));
    const next = Date.now();
    write('changed.txt', 'third turn');
    const undo = await cp.preview(ws, sid, 'msg_3', next);
    await cp.restore(ws, sid, 'msg_3', next, undo.token, () => true, () => true);
    assert.equal(read('changed.txt'), 'second turn');
    await assert.rejects(cp.preview(ws, sid, 'msg_2', skipped), /unavailable/);
  });
}

test('Redo includes later manual changes and a fresh confirmation is required if they change again', async t => {
  const { preview, restore, write, read } = await fixture(t);
  await restore((await preview()).token);
  write('later.txt', 'manual');
  const redo = await preview(true);
  assert.ok(redo.files.some(file => file.path === 'later.txt' && file.action === 'delete'));
  write('later.txt', 'edited again');
  await assert.rejects(restore(redo.token, true), /changed/);
  assert.equal(read('later.txt'), 'edited again');
  assert.equal(read('changed.txt'), 'original');
});
