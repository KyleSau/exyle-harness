'use strict';
// Run from desktop/ with node test/run-checkpoint-selftest.js [output]. Real renderer + private Git store,
// seeded local task, temporary project and profile. No real agent, account, network or desktop input.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { Checkpoints } = require('../src/main/checkpoints');

async function run() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exyle-restore-ui-'));
  const out = path.resolve(process.argv[2] || path.join(root, 'out'));
  const data = path.join(root, 'data');
  const tasks = path.join(data, 'linked', 'tasks');
  const project = path.join(root, 'sample-project');
  for (const dir of [out, tasks, project]) fs.mkdirSync(dir, { recursive: true });
  const write = (name, text) => fs.writeFileSync(path.join(project, name), text);
  const sid = 'ses_lkcheckpoint';
  write('notes.txt', 'original');
  write('removed.txt', 'missing');
  const checkpoints = new Checkpoints({ dataDir: data });
  assert.ok(await checkpoints.before(project, sid), 'This test needs Git on PATH.');
  const created = Date.now();
  const info = { id: sid, title: 'Update project notes', directory: project, time: { created, updated: created }, linked: { label: 'Offline test' } };
  const messages = [{ info: { id: 'msg_user', role: 'user', sessionID: sid, time: { created } },
    parts: [{ id: 'prt_text', type: 'text', text: 'Update the project notes.' }] }];
  fs.writeFileSync(path.join(tasks, sid + '.json'), JSON.stringify({ info, messages }));
  write('notes.txt', 'edited');
  write('unrelated & personal.txt', 'draft');
  fs.unlinkSync(path.join(project, 'removed.txt'));
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({
    gatewayURL: 'http://127.0.0.1:9/v1', workspace: project, projects: [project], places: 1, remote: false, remoteChosen: true,
  }));
  const env = { ...process.env, EXYLE_SELFTEST: path.join(__dirname, 'selftest-checkpoint.js'), EXYLE_SELFTEST_OUT: out, EXYLE_DATA_DIR: data };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.EXYLE_UPDATE_TEST;
  // Change a file only while the second preview is open. A fresh profile makes the marker unique to this run.
  const marker = 'restore-stale-' + created;
  const editor = setInterval(() => {
    if (!fs.existsSync(path.join(out, marker + '.png'))) return;
    clearInterval(editor);
    write('another-edit.txt', 'new edit');
  }, 50);
  const app = process.env.EXYLE_TEST_APP;
  const child = spawn(app || require('electron'), app ? [] : [path.join(__dirname, '..')], { env, windowsHide: true, stdio: 'inherit' });
  const timer = setTimeout(() => child.kill(), 60000);
  try {
    const [status] = await once(child, 'exit');
    const result = JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8'));
    console.log(JSON.stringify(result));
    assert.ok(status === 0 && result.ok);
    assert.equal(fs.readFileSync(path.join(project, 'notes.txt'), 'utf8'), 'edited');
    assert.equal(fs.readFileSync(path.join(project, 'another-edit.txt'), 'utf8'), 'new edit');
    assert.equal(fs.existsSync(path.join(project, 'removed.txt')), false);
    console.log('Verified restored files. Screenshots saved to', out);
  } finally {
    clearInterval(editor);
    clearTimeout(timer);
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
