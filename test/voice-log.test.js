'use strict';
/** What was said in calls, kept with each chat (src/main/voice-log.js): what is taken, what is refused, the caps. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { VoiceLog, clean, MAX_TURNS, MAX_TEXT } = require('../src/main/voice-log');

const fresh = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-voice-log-'));
  return { dir, log: new VoiceLog({ dir: path.join(dir, 'voice-log') }) };
};
const SID = 'ses_4f1c2bA9xYz';
const at = Date.now() - 60_000;
const turn = (o) => ({ id: 'vabc123', call: 'vcall001', kind: 'you', at, text: 'Draw me a lighthouse.', ...o });

test('a turn keeps only its own checked fields', () => {
  assert.deepEqual(clean(turn({ extra: 'x', html: '<b>' })), { id: 'vabc123', call: 'vcall001', kind: 'you', at, text: 'Draw me a lighthouse.' });
  assert.deepEqual(clean(turn({ kind: 'exa', text: '  Hi there.  ' })).text, 'Hi there.');
  assert.equal(clean(turn({ text: 'x'.repeat(MAX_TEXT + 50) })).text.length, MAX_TEXT, 'long words are cut, not refused');
  assert.deepEqual(clean({ id: 'vmedia01', call: 'vcall001', kind: 'media', at, media: 'img-20261216-abcdef.png', text: 'no' }), { id: 'vmedia01', call: 'vcall001', kind: 'media', at, media: 'img-20261216-abcdef.png' });
  assert.deepEqual(clean({ id: 'vcall001', call: 'vcall001', kind: 'call', at, seconds: 133 }), { id: 'vcall001', call: 'vcall001', kind: 'call', at, seconds: 133 });
  assert.deepEqual(clean({ id: 'vcall001', call: 'vcall001', kind: 'call', at }), { id: 'vcall001', call: 'vcall001', kind: 'call', at });
});

test('anything else is refused', () => {
  for (const bad of [
    null, 'text', [], turn({ id: '../x' }), turn({ id: 'V1234567' }), turn({ call: '' }), turn({ kind: 'system' }), turn({ kind: 'agent' }),
    turn({ at: 'now' }), turn({ at: NaN }), turn({ at: Date.UTC(2010, 0, 1) }), turn({ at: Date.now() + 3 * 86_400_000 }),
    turn({ text: '   ' }), turn({ text: 42 }),
    { id: 'vmedia01', call: 'vcall001', kind: 'media', at, media: '../../settings.json' },
    { id: 'vmedia01', call: 'vcall001', kind: 'media', at, media: 'img-abcdef.exe' },
    { id: 'vcall001', call: 'vcall001', kind: 'call', at, seconds: -1 },
    { id: 'vcall001', call: 'vcall001', kind: 'call', at, seconds: 2.5 },
  ]) assert.equal(clean(bad), null, JSON.stringify(bad));
});

test('turns are added in order, replaced by id, and read back the same', () => {
  const { log } = fresh();
  assert.deepEqual(log.read(SID), [], 'a chat without calls');
  assert.equal(log.put(SID, turn({ id: 'vcall001', kind: 'call', text: undefined })), true);
  assert.equal(log.put(SID, turn({ id: 'vexa0001', kind: 'exa', at: at + 1000, text: 'Oh, hey. What are we making?' })), true);
  assert.equal(log.put(SID, turn({ id: 'vyou0001', at: at + 2000 })), true);
  // Exa is cut off: her line is corrected under the same id, in the same place.
  assert.equal(log.put(SID, turn({ id: 'vexa0001', kind: 'exa', at: at + 1000, text: 'Oh, hey.' })), true);
  assert.equal(log.put(SID, turn({ id: 'vcall001', kind: 'call', text: undefined, seconds: 42 })), true);
  const back = log.read(SID);
  assert.deepEqual(back.map((t) => [t.id, t.kind, t.text || t.seconds]), [['vcall001', 'call', 42], ['vexa0001', 'exa', 'Oh, hey.'], ['vyou0001', 'you', 'Draw me a lighthouse.']]);
  // An id names one turn for good: it cannot become another kind or move to another call.
  assert.equal(log.put(SID, turn({ id: 'vexa0001', kind: 'you' })), false);
  assert.equal(log.put(SID, turn({ id: 'vexa0001', kind: 'exa', call: 'vcall002' })), false);
  assert.equal(log.read(SID)[1].text, 'Oh, hey.');
});

test('only a chat id names a file, inside the log folder', () => {
  const { dir, log } = fresh();
  for (const sid of ['../evil', 'ses_../../x', 'ses_a', 'per_abcdef12', '', null, 'ses_ok\\..\\x', 'ses_abc.json']) {
    assert.equal(log.put(sid, turn()), false, String(sid));
    assert.deepEqual(log.read(sid), []);
    log.remove(sid);
  }
  assert.deepEqual(fs.readdirSync(dir), [], 'nothing was written anywhere');
  assert.equal(log.put('ses_lkabc123', turn()), true, 'a linked account chat is a chat too');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'voice-log')), ['ses_lkabc123.json']);
});

test('a broken or foreign file reads as its valid turns only', () => {
  const { dir, log } = fresh();
  fs.mkdirSync(path.join(dir, 'voice-log'));
  fs.writeFileSync(path.join(dir, 'voice-log', `${SID}.json`), '{not json');
  assert.deepEqual(log.read(SID), []);
  fs.writeFileSync(path.join(dir, 'voice-log', `${SID}.json`), JSON.stringify([turn(), { kind: 'you', text: 'no id' }, turn({ id: 'vabc124', html: '<img onerror=x>' })]));
  assert.deepEqual(log.read(SID).map((t) => Object.keys(t).join()), ['id,call,kind,at,text', 'id,call,kind,at,text']);
});

test('a chat holds a capped number of turns, and a deleted chat forgets its calls', () => {
  const { dir, log } = fresh();
  const many = Array.from({ length: MAX_TURNS }, (_, i) => turn({ id: `v${String(i).padStart(7, '0')}`, at: at + i }));
  fs.mkdirSync(path.join(dir, 'voice-log'));
  fs.writeFileSync(path.join(dir, 'voice-log', `${SID}.json`), JSON.stringify(many));
  assert.equal(log.read(SID).length, MAX_TURNS);
  assert.equal(log.put(SID, turn({ id: 'vnewone1' })), false, 'full: a new turn is refused, nothing old is dropped');
  assert.equal(log.put(SID, turn({ id: 'v0000001', text: 'changed' })), true, 'a turn already there can still change');
  assert.equal(log.read(SID).length, MAX_TURNS);
  log.remove(SID);
  assert.deepEqual(log.read(SID), []);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'voice-log')), []);
});

test('a chat and its turns are named by plain strings only (a list that reads as one is refused)', () => {
  const { dir, log } = fresh();
  assert.equal(clean(turn({ id: ['vabc123'] })), null);
  assert.equal(clean(turn({ call: ['vcall001'] })), null);
  assert.equal(log.put([SID], turn()), false);
  assert.deepEqual(log.read([SID]), []);
  assert.deepEqual(fs.readdirSync(dir), [], 'nothing was written');
});

test('a chat deleted while a call goes on stays deleted, from the engine or a linked account', () => {
  const { EventEmitter } = require('node:events');
  const { dir, log } = fresh();
  const engine = new EventEmitter();
  const linked = new EventEmitter();
  log.watch(engine, null, linked);
  const files = () => fs.readdirSync(path.join(dir, 'voice-log')).sort();
  assert.equal(log.put(SID, turn()), true);
  assert.equal(log.put('ses_lkabc123', turn()), true);
  assert.equal(log.put('ses_keep1234', turn()), true);
  engine.emit('event', { type: 'session.deleted', properties: { info: { id: SID } } }, 'chat');
  linked.emit('event', { type: 'session.deleted', properties: { info: { id: 'ses_lkabc123' } } }, 'chat');
  assert.deepEqual(files(), ['ses_keep1234.json']);
  // The call is still on: what it says next is not written back for a chat that is gone.
  assert.equal(log.put(SID, turn({ id: 'vexa0002', kind: 'exa', text: 'Still talking.' })), false);
  assert.equal(log.put('ses_lkabc123', turn({ id: 'vcall001', kind: 'call', text: undefined, seconds: 9 })), false);
  assert.deepEqual(files(), ['ses_keep1234.json'], 'no file came back');
  assert.deepEqual(log.read(SID), []);
  // Anything else leaves the chats alone.
  for (const ev of [null, {}, { type: 'session.updated', properties: { info: { id: 'ses_keep1234' } } }, { type: 'session.deleted' }]) engine.emit('event', ev);
  assert.equal(log.put('ses_keep1234', turn({ id: 'vexa0003', kind: 'exa', text: 'Still here.' })), true);
  assert.equal(log.read('ses_keep1234').length, 2);
});
