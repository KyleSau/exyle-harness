'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { diskSpace, spaceLevel } = require('../src/main/disk');

const GB = 1024 ** 3;
const TB = 1024 * GB;

test('space levels: red under 5% or 10 GB free, amber under 15% or 25 GB, else fine', () => {
  assert.equal(spaceLevel(50 * GB, 1 * TB), 'low', '4.9% of 1 TB free is red');
  assert.equal(spaceLevel(100 * GB, 1 * TB), 'warn', '9.8% of 1 TB free is amber');
  assert.equal(spaceLevel(165 * GB, 1.82 * TB), 'warn', 'about 9% of 1.82 TB free is amber');
  assert.equal(spaceLevel(200 * GB, 1 * TB), 'ok', '19.5% of 1 TB free is fine');
  assert.equal(spaceLevel(8 * GB, 64 * GB), 'low', '8 GB free is red even at 12.5%');
  assert.equal(spaceLevel(20 * GB, 64 * GB), 'warn', '20 GB free is amber even at 31%');
  assert.equal(spaceLevel(40 * GB, 64 * GB), 'ok', '40 GB of 64 GB free is fine');
  assert.equal(spaceLevel(0, 0), 'ok', 'a disk that reads as empty is not called low');
});

test('disk space from statfs: size, free and used in bytes, the drive name on Windows', async () => {
  const statfs = async () => ({ bsize: 4096, blocks: 100_000_000, bavail: 3_000_000, bfree: 3_500_000 });
  const d = await diskSpace('C:\\Users\\someone', { statfs, platform: 'win32' });
  assert.deepEqual(d, { label: 'C:', total: 4096e8, free: 4096 * 3e6, used: 4096 * 97e6, level: 'low' });
  const mac = await diskSpace('/Users/someone', { statfs, platform: 'darwin' });
  assert.equal(mac.label, '', 'one disk needs no name');
  assert.equal(mac.free, 4096 * 3e6, 'free is what the user may use (bavail), not the reserve');
});

test('a disk that cannot be read gives null, never a wrong number', async () => {
  assert.equal(await diskSpace('Q:\\', { statfs: async () => { throw new Error('ENOENT'); }, platform: 'win32' }), null);
  assert.equal(await diskSpace('C:\\', { statfs: async () => ({ bsize: 4096, blocks: 0, bavail: 0 }), platform: 'win32' }), null);
  assert.equal(await diskSpace('C:\\', { statfs: async () => ({ bsize: 4096, blocks: 10, bavail: 20 }), platform: 'win32' }), null);
});

test('this computer: the disk with the user folder reads as a real size', async () => {
  const d = await diskSpace(os.homedir());
  assert.ok(d, 'read');
  assert.ok(d.total > 1 * GB && d.free >= 0 && d.free <= d.total, `${d.free} free of ${d.total}`);
  assert.ok(['ok', 'warn', 'low'].includes(d.level));
  if (process.platform === 'win32') assert.match(d.label, /^[A-Z]:$/);
});
