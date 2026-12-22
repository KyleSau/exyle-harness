'use strict';
// Exercise the actual renderer against an in-memory engine. No profile, account, microphone or network required.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const { findBrowser } = require('../src/main/engine-config');

const channel = findBrowser();
let browser;
test.before(async () => {
  if (channel) browser = await chromium.launch({ channel, headless: true });
});
test.after(() => browser?.close());
async function renderer(t) {
  const page = await browser.newPage({ viewport: { width: 1120, height: 790 } });
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  page.setDefaultTimeout(15000);
  await page.clock.install();
  await page.addInitScript(() => {
    const settings = { control: 'always', agent: 'loop', workspace: '/project', projects: [] };
    const quiet = () => {};
    window.calls = [];
    window.notices = [];
    window.exyle = {
      state: async () => ({ settings, engine: { status: 'ready' }, platform: 'win32' }),
      onEvent: quiet, onStatus: (fn) => { window.updateStatus = fn; }, onSignedIn: quiet, onQuickAsk: quiet, onNotifyOpen: quiet, onRemote: quiet, onRemoteTarget: quiet,
      remoteState: async () => ({ on: false }), remoteDevices: async () => ({ devices: [] }),
      onVoiceSocket: quiet, voiceLog: async () => [], me: async () => ({ credits: 1000 }), notify: async ({ kind }) => { window.notices.push(kind); },
      setSettings: async (patch) => {
        window.calls.push({ patch });
        return Object.assign(settings, patch);
      },
      engine: async (method, route, body, where) => {
        if (method === 'GET') {
          if (route === '/permission' && where === 'project' && window.holdRead) return new Promise((resolve) => { window.returnRequests = resolve; });
          if (route === '/session' && where === 'project') return ['ses_a', 'ses_b'].map((id) => ({ id, title: id, time: { updated: Date.now() } }));
          return [];
        }
        window.calls.push({ route, body, where });
        if (window.hold) return new Promise((resolve, reject) => { window.release = (reply = true) => resolve(reply); window.fail = () => reject(new Error('Offline')); });
        return true;
      },
    };
    window.eventFor = (type, props = {}) => window.__exyle.onEvent({ type, where: 'project', properties: { sessionID: 'ses_a', ...props } });
  });
  await page.goto(pathToFileURL(path.resolve(__dirname, '../src/renderer/index.html')).href);
  await page.waitForFunction(() => window.__exyle?.state.sessions.length === 2);
  await page.evaluate(() => window.__exyle.openSession('ses_a'));
  return page;
}

test('active tasks surface approvals and clear the filter when work ends', { skip: !channel }, async t => {
  const page = await renderer(t);
  const filter = page.locator('#active-filter');
  assert.equal(await filter.isVisible(), false);
  await page.evaluate(() => {
    eventFor('session.status', { status: { type: 'busy' } });
    eventFor('permission.asked', { id: 'per_b', permission: 'edit', sessionID: 'ses_b' });
  });
  await filter.click();
  assert.deepEqual(await page.locator('#tasks .side-section').allTextContents(), ['Needs review', 'Running']);
  assert.deepEqual(await page.locator('#tasks .task-title').allTextContents(), ['ses_b', 'ses_a']);
  await page.evaluate(() => {
    eventFor('permission.replied', { requestID: 'per_b', sessionID: 'ses_b' });
    eventFor('session.idle');
  });
  assert.equal(await filter.isVisible(), false);
  assert.equal(await filter.getAttribute('aria-pressed'), 'false');
  assert.equal(await page.locator('#tasks .proj').count(), 1);
});

test('read-only chat explains blocked starters without sending or overwriting text', { skip: !channel }, async t => {
  const page = await renderer(t);
  await page.evaluate(() => {
    window.__exyle.state.settings.control = 'off';
    window.__exyle.newTask('chat');
  });
  await page.locator('#task-options').click();
  await page.locator('button.starter[data-place="chat"][data-prompt]').first().evaluate(el => el.click());
  assert.equal(await page.locator('#task-tools').isVisible(), true);
  assert.match(await page.locator('#tool-note').innerText(), /Read only/);
  assert.deepEqual(await page.evaluate(() => window.calls), []);
  assert.equal(await page.locator('#input').inputValue(), '');
});

test('global permissions cannot approve other tasks, including when a remote computer asks', { skip: !channel }, async (t) => {
  const page = await renderer(t);
  const query = page.locator('#control-quick');
  assert.equal(await query.isVisible(), true);
  assert.match(await page.locator('#control-chip').innerText(), /All tasks/i);
  await page.evaluate(() => {
    eventFor('permission.asked', { id: 'per_a', permission: 'bash', patterns: ['echo test'] });
    eventFor('permission.asked', { id: 'per_b', permission: 'edit', sessionID: 'ses_b' });
  });
  assert.equal(await query.isDisabled(), true);
  assert.match(await page.locator('#tool-note').innerText(), /pending requests/);
  await query.evaluate((el) => { el.value = 'off'; el.dispatchEvent(new Event('change')); });
  assert.equal(await query.inputValue(), 'always');
  assert.deepEqual(await page.evaluate(() => window.calls), []);
  const card = page.locator('[data-id="per_a"]');
  await page.evaluate(() => { window.hold = true; });
  await card.locator('[data-reply="once"]').click();
  await page.evaluate(() => window.__exyle.renderThread());
  assert.equal(await card.locator('[data-reply="once"]').isDisabled(), true);
  await page.evaluate(() => { window.hold = false; window.fail(); });
  assert.match(await card.locator('[role="alert"]').innerText(), /Offline/);
  await card.locator('[data-reply="reject"]').click();
  assert.equal(await card.count(), 0);
  assert.deepEqual(await page.evaluate(() => [...window.__exyle.state.permissions.keys()]), ['per_b']);
  assert.deepEqual(await page.evaluate(() => window.calls.map(({ route, body }) => [route, body.reply])), [
    ['/permission/per_a/reply', 'once'], ['/permission/per_a/reply', 'reject'],
  ]);
  await page.evaluate(() => {
    eventFor('permission.replied', { requestID: 'per_b', sessionID: 'ses_b' });
    window.__exyle.state.settings.remoteTarget = { id: 'remote', name: 'Office', control: 'ask' };
    eventFor('permission.asked', { id: 'per_remote', permission: 'bash' });
  });
  assert.equal(await query.inputValue(), 'ask');
  assert.equal(await query.isDisabled(), true);
  assert.equal(await page.locator('[data-id="per_remote"]').isVisible(), true);
  await page.evaluate(() => eventFor('exyle.control', { control: 'off' }));
  assert.equal(await query.inputValue(), 'off');
  assert.equal(await page.evaluate(() => window.calls.length), 2);
});

test('a persistent grant requires confirmation and cannot answer an already resolved card', { skip: !channel }, async (t) => {
  const page = await renderer(t);
  await page.evaluate(() => eventFor('permission.asked', { id: 'per_a', permission: 'bash', always: ['echo *'] }));
  await page.locator('[data-reply="always"]').click();
  assert.match(await page.locator('#confirm-text').innerText(), /echo \*/);
  assert.deepEqual(await page.evaluate(() => window.calls), []);
  await page.evaluate(() => eventFor('permission.replied', { requestID: 'per_a' }));
  await page.locator('#confirm-yes').click();
  await page.waitForFunction(() => !document.getElementById('confirm-box').open);
  assert.equal(await page.locator('[data-id="per_a"]').count(), 0);
  assert.deepEqual(await page.evaluate(() => window.calls), []);
});

test('an old permissions response cannot resurrect a request already resolved on another device', { skip: !channel }, async (t) => {
  const page = await renderer(t);
  await page.evaluate(() => {
    window.holdRead = true;
    window.reading = window.updateStatus({ status: 'ready' });
  });
  await page.waitForFunction(() => Boolean(window.returnRequests));
  await page.evaluate(async () => {
    eventFor('permission.replied', { requestID: 'per_old' });
    window.returnRequests([{ id: 'per_old', sessionID: 'ses_a', permission: 'bash' }]);
    await window.reading;
  });
  assert.equal(await page.locator('[data-id="per_old"]').count(), 0);
  assert.equal(await page.locator('#control-quick').isEnabled(), true);
});

test('Loop keeps Stop available during pauses and dictation, without early completion notices', { skip: !channel }, async (t) => {
  const page = await renderer(t);
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.evaluate(async () => {
    await window.__exyle.send('Loop test');
    eventFor('session.status', { status: { type: 'idle' } });
    eventFor('session.idle');
  });
  assert.match(await page.locator('#phase').innerText(), /Loop paused.*2/);
  assert.equal(await page.locator('#control-quick').isDisabled(), true);
  await page.clock.fastForward(3200);
  assert.equal(await page.evaluate(() => window.calls.length), 2);
  await page.evaluate(() => {
    eventFor('session.idle');
    document.getElementById('composer').classList.add('dictating');
  });
  const stop = page.locator('#stop');
  assert.equal(await stop.isVisible(), true);
  await stop.click();
  assert.equal(await stop.isHidden(), true);
  await page.clock.fastForward(6000);
  assert.equal(await page.evaluate(() => window.calls.length), 2);
  assert.deepEqual(await page.evaluate(() => window.notices), []);
  assert.equal(await page.locator('#control-quick').isEnabled(), true);
});

test('a remote Stop during the pause prevents another local Loop round', { skip: !channel }, async (t) => {
  const page = await renderer(t);
  await page.evaluate(async () => {
    await window.__exyle.send('Loop test');
    eventFor('session.idle');
    eventFor('exyle.stop');
  });
  await page.clock.fastForward(4500);
  assert.equal(await page.locator('#stop').isHidden(), true);
  assert.equal(await page.evaluate(() => window.calls.length), 1);
});

test('Stop during a checkpoint clears the pending turn even without an idle event', { skip: !channel }, async t => {
  const page = await renderer(t);
  await page.evaluate(() => {
    window.hold = true;
    window.started = window.__exyle.send('Checkpoint pending');
    window.hold = false;
  });
  await page.locator('#stop').click();
  await page.evaluate(async () => {
    window.release({ cancelled: true });
    await window.started;
  });
  await page.clock.fastForward(5000);
  assert.equal(await page.locator('#stop').isHidden(), true);
  assert.equal(await page.locator('#control-quick').isEnabled(), true);
  assert.equal(await page.evaluate(() => window.calls.length), 2);
  assert.deepEqual(await page.evaluate(() => window.notices), []);
});

test('a late first prompt acknowledgement cannot restart a stopped Loop', { skip: !channel }, async (t) => {
  const page = await renderer(t);
  await page.evaluate(() => {
    window.hold = true;
    window.started = window.__exyle.send('Loop test');
    window.hold = false;
  });
  await page.locator('#stop').click();
  await page.evaluate(async () => {
    window.release();
    await window.started;
    eventFor('session.idle');
  });
  await page.clock.fastForward(5000);
  assert.deepEqual(await page.evaluate(() => window.calls.map((c) => c.route)), ['/session/ses_a/prompt_async', '/session/ses_a/abort']);
  assert.deepEqual(await page.evaluate(() => window.notices), []);
});
