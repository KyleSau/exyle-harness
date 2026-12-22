'use strict';
/**
 * Checkpoints for Undo / Redo. Before each message the folder exyle works in is saved into a hidden git store kept in
 * exyle's own data folder (never inside the person's folder, and their own git history is never touched). Undo puts
 * the folder back the way it was before a message; Redo puts back what was there before the undo.
 *
 * Needs git on the PATH. Without it, or for folders too broad to snapshot (a home folder or a drive root), checkpoints
 * are off and the window simply shows no Undo buttons.
 */
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const EXCLUDE = ['node_modules/', '.git/', '.venv/', 'venv/', '__pycache__/', '.next/', 'dist/', 'build/', 'target/', '*.log', '.DS_Store', 'Thumbs.db'];
const GIT_TIMEOUT = 30000;

function tooBroad(dir) {
  const abs = path.resolve(dir);
  return abs === path.resolve(os.homedir()) || abs === path.parse(abs).root;
}

class Checkpoints {
  constructor({ dataDir, gitBin = 'git' }) {
    this.root = path.join(dataDir, 'checkpoints');
    this.gitBin = gitBin;
    this.available = null; // unknown until first use
    this.previewed = null;
    this.restoring = false;
    this.preparing = new Map();
  }

  storeFor(workspace) {
    const id = crypto.createHash('sha256').update(path.resolve(workspace).toLowerCase()).digest('hex').slice(0, 16);
    return path.join(this.root, id);
  }

  git(workspace, args, input) {
    const gitDir = path.join(this.storeFor(workspace), 'git');
    const env = { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: path.resolve(workspace), GIT_TERMINAL_PROMPT: '0' };
    // A parent shell's alternate index or object store must never receive the project's checkpoint data.
    for (const key of Object.keys(env)) if (/^GIT_(INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i.test(key)) delete env[key];
    return new Promise((resolve, reject) => {
      const child = execFile(
        this.gitBin,
        ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'core.longpaths=true', '-c', 'core.quotepath=false', '-c', 'core.hooksPath=', ...args],
        { env, cwd: path.resolve(workspace), timeout: GIT_TIMEOUT, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => (err ? reject(new Error(String(stderr || err.message).trim())) : resolve(stdout)),
      );
      if (input != null) child.stdin.end(input);
    });
  }

  async ready(workspace) {
    if (this.available === false || !workspace || tooBroad(workspace) || !fs.existsSync(workspace)) return false;
    const gitDir = path.join(this.storeFor(workspace), 'git');
    try {
      if (!fs.existsSync(path.join(gitDir, 'HEAD'))) {
        fs.mkdirSync(gitDir, { recursive: true });
        await this.git(workspace, ['init', '-q']);
        fs.mkdirSync(path.join(gitDir, 'info'), { recursive: true });
        fs.writeFileSync(path.join(gitDir, 'info', 'exclude'), EXCLUDE.join('\n') + '\n');
        fs.writeFileSync(path.join(this.storeFor(workspace), 'folder.txt'), path.resolve(workspace));
      }
      this.available = true;
      return true;
    } catch (e) {
      if (/ENOENT|not recognized|not found/i.test(e.message)) this.available = false; // no git on this computer
      return false;
    }
  }

  /** Saves the folder as it is now; returns the tree id, or null when checkpoints are off. */
  async snapshot(workspace, restoring = false) {
    if (this.restoring && !restoring) return null;
    if (!(await this.ready(workspace))) return null;
    try {
      await this.git(workspace, ['add', '-A', '--', '.']);
      return (await this.git(workspace, ['write-tree'])).trim();
    } catch {
      return null;
    }
  }

  ledgerPath(workspace, sid) {
    return path.join(this.storeFor(workspace), `${String(sid).replace(/[^\w-]/g, '')}.json`);
  }

  ledger(workspace, sid) {
    try {
      return JSON.parse(fs.readFileSync(this.ledgerPath(workspace, sid), 'utf8'));
    } catch {
      return { points: [], redo: null };
    }
  }

  saveLedger(workspace, sid, l) {
    fs.mkdirSync(this.storeFor(workspace), { recursive: true });
    const file = this.ledgerPath(workspace, sid);
    fs.writeFileSync(file + '.tmp', JSON.stringify(l));
    fs.renameSync(file + '.tmp', file);
  }

  // Stop can arrive before a prompt reaches either engine. Release the caller immediately, and let
  // any Git process already in progress finish without adding a turn or discarding Redo.
  async prepareTurn(workspace, sid) {
    const pending = this.preparing.get(sid) || new Set();
    this.preparing.set(sid, pending);
    const controller = new AbortController();
    pending.add(controller);
    try {
      const stopped = new Promise(resolve => controller.signal.addEventListener('abort', resolve, { once: true }));
      await Promise.race([this.before(workspace, sid, controller.signal).catch(() => null), stopped]);
      return !controller.signal.aborted;
    } finally {
      pending.delete(controller);
      if (!pending.size) this.preparing.delete(sid);
    }
  }

  cancelTurn(sid) {
    for (const controller of this.preparing.get(sid) || []) controller.abort();
  }

  /** Called just before a message is sent. */
  async before(workspace, sid, signal) {
    const tree = await this.snapshot(workspace);
    if (signal?.aborted || !workspace) return null;
    const l = this.ledger(workspace, sid);
    if (!tree && !l.points.length && !l.redo) return null;
    if (signal) l.redo = null;
    // A skipped snapshot must still mark the turn. Otherwise Undo finds the previous turn's tree.
    l.points.push({ tree, at: Date.now() });
    if (l.points.length > 500) l.points = l.points.slice(-500);
    this.saveLedger(workspace, sid, l);
    return tree;
  }

  /** The checkpoint taken just before a user message created at `created` (ms). */
  pointFor(l, created) {
    let best = null;
    for (const p of l.points) if (p.at <= created) best = p; // never pick a later turn, even if sent within a second
    return best;
  }

  async diff(workspace, a, b, filter) {
    if (!a || !b || a === b) return [];
    const out = await this.git(workspace, ['diff', '-z', '--name-only', '--no-renames', ...(filter ? [`--diff-filter=${filter}`] : []), a, b]);
    return out.split('\0').filter(Boolean);
  }

  /**
   * Files each turn changed. `turns` is the session's user messages in order ([{id, created}]).
   * Returns { [messageID]: [relative paths] } for the turns that have a checkpoint.
   */
  async changes(workspace, sid, turns) {
    const l = this.ledger(workspace, sid);
    if (!l.points.length) return {};
    const now = await this.snapshot(workspace);
    const out = {};
    for (let i = 0; i < turns.length; i++) {
      const p = this.pointFor(l, turns[i].created);
      if (!p?.tree) continue;
      const next = i + 1 < turns.length ? this.pointFor(l, turns[i + 1].created) : null;
      const end = next && next !== p ? next.tree : now;
      try {
        out[turns[i].id] = await this.diff(workspace, p.tree, end);
      } catch {
        out[turns[i].id] = [];
      }
    }
    return out;
  }

  // The diff is from today's whole folder to the destination. A turn's list alone misses
  // edits by other tasks, manual edits, and new files that restoring would remove.
  async plan(workspace, sid, messageID, created, applying = false) {
    const folder = fs.realpathSync(workspace);
    const relativeStore = path.relative(folder, this.root);
    if (tooBroad(folder) || (!path.isAbsolute(relativeStore) && !relativeStore.startsWith('..' + path.sep) && relativeStore !== '..')) {
      throw new Error('This folder cannot be restored safely.');
    }
    const ledger = this.ledger(workspace, sid);
    const target = messageID === null ? ledger.redo : this.pointFor(ledger, created)?.tree;
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(target || '')) throw new Error('That checkpoint is unavailable.');
    const before = await this.snapshot(workspace, applying);
    if (!before) throw new Error('Could not save the current folder. No changes were made.');
    const raw = await this.git(workspace, ['diff', '--raw', '-z', '--no-renames', before, target, '--']);
    const parts = raw.split('\0');
    const files = [];
    for (let i = 0; i < parts.length - 1; i += 2) {
      const [, oldMode, newMode, status] = /^:(\d+) (\d+) \w+ \w+ ([AMD])$/.exec(parts[i]) || [];
      const name = parts[i + 1];
      const action = { A: 'add', M: 'modify', D: 'delete' }[status];
      if (!name || !action || name.includes('\uFFFD') || ![oldMode, newMode].every(m => /^(000000|100644|100755)$/.test(m))) {
        throw new Error(`Cannot safely restore a link, nested repository or unsupported path: ${name || 'unknown'}`);
      }
      // A path absent from the Git snapshot might still contain ignored data or lead through a junction.
      let current = folder;
      const segments = name.split('/');
      for (const [j, part] of segments.entries()) {
        if (!part || ['.', '..', '.git'].includes(part.toLowerCase()) || (process.platform === 'win32' && /[\\:]/.test(part))) throw new Error('Invalid checkpoint path.');
        current = path.join(current, part);
        const stat = fs.lstatSync(current, { throwIfNoEntry: false });
        const conflict = j + 1 < segments.length
          ? stat && !stat.isDirectory()
          : action === 'add' ? stat : !stat?.isFile();
        if (conflict) {
          throw new Error(`A file, folder or link conflicts with the checkpoint: ${name}. Move it and preview again.`);
        }
      }
      files.push({ action, path: name });
    }
    return { workspace, folder, sid, messageID, created, ledger, before, target, files };
  }

  async preview(workspace, sid, messageID, created) {
    const plan = await this.plan(workspace, sid, messageID, created);
    const token = crypto.randomUUID();
    this.previewed = { token, plan };
    return { token, folder: plan.folder, files: plan.files };
  }

  /** A one-use confirmation for one exact folder state. The caller supplies only a token, never paths or tree IDs. */
  async restore(workspace, sid, messageID, created, token, updateSession, stillCurrent) {
    const pending = this.previewed;
    if (this.restoring || !pending || pending.token !== token) throw new Error('Preview these changes again on the computer with the project.');
    this.previewed = null;
    this.restoring = true;
    try {
      const plan = await this.plan(workspace, sid, messageID, created, true);
      if (JSON.stringify(plan) !== JSON.stringify(pending.plan)) throw new Error('The folder or checkpoint changed. Preview again before restoring.');
      const { before, target, ledger } = plan;
      // Pin the complete pre-restore tree in the private store, including edits made after Undo.
      const ref = 'refs/exyle/recovery/' + token;
      await this.git(workspace, ['update-ref', ref, before]);
      if (!stillCurrent() || fs.realpathSync(workspace) !== plan.folder || JSON.stringify(this.ledger(workspace, sid)) !== JSON.stringify(ledger)) {
        throw new Error('The project changed. Preview again before restoring.');
      }
      // Two-tree checkout protects changes since the last index refresh. Git handles names literally.
      const checkout = (from, to) => this.git(workspace, ['read-tree', '-m', '-u', from, to]);
      const recovery = `Recovery snapshot ${ref} is in ${this.storeFor(workspace)}.`;
      try {
        await checkout(before, target);
      } catch {
        throw new Error(`Git could not restore all files. Check for changed or locked files. ${recovery}`);
      }
      try {
        if (!stillCurrent()) throw new Error('The project changed. Preview again before restoring.');
        this.saveLedger(workspace, sid, { ...ledger, redo: messageID === null ? null : ledger.redo || before });
        return await updateSession();
      } catch (error) {
        // Never force a rollback over another edit made in the meantime.
        try {
          await checkout(target, before);
          this.saveLedger(workspace, sid, ledger);
        } catch {
          throw new Error(`Restore interrupted. ${recovery}`);
        }
        throw error;
      }
    } finally {
      this.restoring = false;
    }
  }

  /** A new message after an undo makes the undone work permanent. */
  async dropRedo(workspace, sid) {
    const l = this.ledger(workspace, sid);
    if (!l.redo) return;
    l.redo = null;
    this.saveLedger(workspace, sid, l);
  }
}

module.exports = { Checkpoints, tooBroad };
