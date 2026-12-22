'use strict';
/**
 * Puts the speech model in desktop/dictation-model/ so that an installer carries it (electron-builder.yml,
 * extraResources) and dictation works on first use, with nothing to download.
 *
 *   node tools/prepare-dictation.js
 *
 * Each file is checked against its checksum in src/dictation/models.json. A file already in the folder, or in this
 * computer's own Exyle data folder (%APPDATA%\Exyle\dictation, from an earlier download), is copied when its checksum
 * matches; anything else is downloaded from huggingface.co at the pinned revision, exactly as the app would.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { MODELS, download } = require('../src/main/dictation');

const model = MODELS.small;
const name = `${model.id.split('/').pop()}-${model.revision.slice(0, 12)}`;
const OUT = path.join(__dirname, '..', 'dictation-model', name);
const appData = process.env.APPDATA || (process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support') : path.join(os.homedir(), '.config'));
const LOCAL = path.join(appData, 'Exyle', 'dictation', name);

function matches(file, target) {
  try {
    if (fs.statSync(target).size !== file.size) return false;
  } catch {
    return false;
  }
  const buf = fs.readFileSync(target);
  if (file.sha256) return crypto.createHash('sha256').update(buf).digest('hex') === file.sha256;
  return crypto.createHash('sha1').update(`blob ${file.size}\0`).update(buf).digest('hex') === file.git;
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  let copied = 0;
  for (const file of model.files) {
    const target = path.join(OUT, ...file.name.split('/'));
    if (matches(file, target)) continue;
    fs.rmSync(target, { force: true });
    const local = path.join(LOCAL, ...file.name.split('/'));
    if (matches(file, local)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(local, target);
      copied++;
    }
  }
  // Whatever is still missing comes from the model's own address; download() checks each file and writes ready.json.
  await download(model, OUT, { onBytes: () => {} });
  for (const file of model.files) if (!matches(file, path.join(OUT, ...file.name.split('/')))) throw new Error(`checksum mismatch: ${file.name}`);
  const bytes = model.files.reduce((n, f) => n + f.size, 0);
  console.log(`dictation model ready in ${path.relative(process.cwd(), OUT)} (${model.files.length} files, ${(bytes / 1e6).toFixed(0)} MB, ${copied} copied from this computer)`);
})().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
