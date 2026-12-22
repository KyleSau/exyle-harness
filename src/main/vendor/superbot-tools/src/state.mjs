// Shared on-disk state for the local Superbot tools.
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

export function stateDir(sub) {
  const dir = join(process.env.SUPERBOT_TOOLS_STATE || join(homedir(), '.superbot-tools'), ...(sub ? [sub] : []));
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function readJson(path, fallback) {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback;
  } catch {
    return fallback;
  }
}

export function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
  return value;
}
