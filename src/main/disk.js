'use strict';
/**
 * Space on the disk that holds the user's own folder (C: on most PCs): its size, what is free, and how low that is.
 *   'low'   (red):   under 5% free, or under 10 GB free on any size of disk
 *   'warn'  (amber): under 15% free, or under 25 GB free
 *   'ok'    otherwise
 * Read with fs.statfs: no program is started, so it is cheap enough for the System panel's regular readings.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const GB = 1024 ** 3;
const LEVELS = [
  { level: 'low', share: 0.05, bytes: 10 * GB },
  { level: 'warn', share: 0.15, bytes: 25 * GB },
];

/** 'low', 'warn' or 'ok' for `free` of `total` bytes. */
function spaceLevel(free, total) {
  if (!(total > 0)) return 'ok';
  const hit = LEVELS.find((l) => free < total * l.share || free < l.bytes);
  return hit ? hit.level : 'ok';
}

/**
 * @param {string} [dir] a folder on the disk to read (the user's own folder unless given)
 * @param {object} [o] { statfs, platform } for tests
 * @returns {Promise<{label:string,total:number,free:number,used:number,level:'ok'|'warn'|'low'}|null>} null if it cannot be read
 */
async function diskSpace(dir = os.homedir(), { statfs = fs.promises.statfs, platform = process.platform } = {}) {
  try {
    const s = await statfs(dir);
    const size = Number(s.bsize);
    const total = Number(s.blocks) * size;
    const free = Number(s.bavail) * size;
    if (!(total > 0) || !(free >= 0) || free > total) return null;
    // On Windows the drive's name, "C:" (or a network share's \\server\share); elsewhere one disk needs no name.
    const root = platform === 'win32' ? path.win32.parse(path.win32.resolve(dir)).root : '';
    return { label: root.replace(/[\\/]+$/, ''), total, free, used: total - free, level: spaceLevel(free, total) };
  } catch {
    return null;
  }
}

module.exports = { diskSpace, spaceLevel, LEVELS };
