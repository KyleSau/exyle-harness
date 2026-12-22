'use strict';

// The Swarm viewer's layout: pure, so it runs here without a window.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const view = require(path.join(__dirname, '..', 'src', 'renderer', 'swarm-view.js'));

/** A swarm with `workers` agents; `check` adds a Check node, Summary comes with any plan. */
function swarm(workers, { check = false, deps = 'none', titles = 'long', phase = 'running' } = {}) {
  const agents = [{ id: 'lead', role: 'lead', title: 'Lead', status: 'running' }];
  for (let i = 1; i <= workers; i++) {
    let d = [];
    if (deps === 'chain' && i > 1) d = [`w${i - 1}`];
    if (deps === 'mixed' && i % 3 === 0) d = [`w${i - 1}`, `w${i - 2}`];
    if (deps === 'fan' && i > 1) d = ['w1'];
    agents.push({
      id: `w${i}`, role: 'worker', status: i % 4 === 0 ? 'running' : 'queued', deps: d, scope: [`src/part${i}/index.ts`],
      title: titles === 'long' ? `Rewrite the settings page number ${i} and its keyboard shortcuts` : `A${i}`,
    });
  }
  if (check) agents.push({ id: 'check', role: 'check', title: 'Check', status: 'queued' });
  return { id: 'swarm-1', phase, task: 'Test', agents };
}

// Window sizes from the brief, and the graph area the viewer really gets in those windows
// (960x640 window: the main column minus the sidebar, the title bar and the viewer's header is about 736x488).
const SIZES = [[1280, 800], [960, 640], [1029, 648], [736, 488], [1600, 1000]];
// The engine runs at most 16 workers (swarm.js RANGE.maxAgents): with lead, Check and Summary that is 19 nodes.
const MAX_WORKERS = 16;

function cases() {
  const out = [{ name: 'lead only', snap: swarm(0, { phase: 'planning' }), total: 1 },
    { name: 'lead and summary, no workers', snap: { id: 'x', agents: [{ id: 'l', role: 'lead' }, { id: 's', role: 'summary' }] }, total: 2 }];
  for (let w = 1; w <= MAX_WORKERS; w++) {
    for (const check of [false, true]) {
      const total = 1 + w + 1 + (check ? 1 : 0);
      if (total > 19) continue;
      for (const deps of ['none', 'chain', 'mixed']) out.push({ name: `${w} workers${check ? ' + check' : ''} (${deps})`, snap: swarm(w, { check, deps }), total });
    }
  }
  return out;
}

const finite = (v) => typeof v === 'number' && Number.isFinite(v);

function assertSound(lay, total, w, h, label) {
  assert.equal(lay.nodes.length, total, `${label}: node count`);
  assert.equal(lay.fits, true, `${label}: fits`);
  const ids = new Set();
  for (const n of lay.nodes) {
    assert.ok(!ids.has(n.id), `${label}: duplicate id ${n.id}`);
    ids.add(n.id);
    for (const v of [n.x, n.y, n.r, n.label.x, n.label.y, n.label.w, n.label.h, n.box.x0, n.box.y0, n.box.x1, n.box.y1]) {
      assert.ok(finite(v), `${label}: ${n.id} has a non-finite number`);
    }
    assert.ok(n.r >= 16, `${label}: ${n.id} is too small to read (${n.r})`);
    // The box holds the circle (with its ring) and the label.
    assert.ok(n.box.x0 <= n.x - n.r && n.box.x1 >= n.x + n.r && n.box.y0 <= n.y - n.r && n.box.y1 >= n.y + n.r, `${label}: ${n.id} box misses its circle`);
    assert.ok(n.box.x0 <= n.x + n.label.x + 0.01 && n.box.x1 >= n.x + n.label.x + n.label.w - 0.01, `${label}: ${n.id} box misses its label (x)`);
    assert.ok(n.box.y0 <= n.y + n.label.y + 0.01 && n.box.y1 >= n.y + n.label.y + n.label.h - 0.01, `${label}: ${n.id} box misses its label (y)`);
    // Inside the area.
    assert.ok(n.box.x0 >= 0 && n.box.y0 >= 0 && n.box.x1 <= w && n.box.y1 <= h, `${label}: ${n.id} leaves the ${w}x${h} area: ${JSON.stringify(n.box)}`);
  }
  // No two nodes (with their labels) overlap, and they keep a few pixels apart.
  for (let i = 0; i < lay.nodes.length; i++) {
    for (let j = i + 1; j < lay.nodes.length; j++) {
      const a = lay.nodes[i].box;
      const b = lay.nodes[j].box;
      const apart = a.x1 + 4 <= b.x0 || b.x1 + 4 <= a.x0 || a.y1 + 4 <= b.y0 || b.y1 + 4 <= a.y0;
      assert.ok(apart, `${label}: ${lay.nodes[i].id} overlaps ${lay.nodes[j].id}`);
    }
  }
  for (const e of lay.edges) {
    assert.ok(ids.has(e.from) && ids.has(e.to), `${label}: edge ${e.from}>${e.to} to an unknown node`);
    assert.notEqual(e.from, e.to);
    assert.ok(['spoke', 'dep', 'flow'].includes(e.kind));
  }
}

test('layout: every swarm from 1 to 19 nodes fits without overlaps at both window sizes', () => {
  let count = 0;
  for (const [w, h] of SIZES) {
    for (const c of cases()) {
      const lay = view.layout(c.snap, w, h);
      assertSound(lay, c.total, w, h, `${c.name} @ ${w}x${h}`);
      count++;
    }
  }
  assert.ok(count > 300);
});

test('layout: a banner on top of the smallest window still gives a sound picture', () => {
  // 736x444: the 960x640 window with a banner open. Big swarms may need the view to zoom out (fits false), but every
  // node still has finite numbers, and whatever is marked as fitting really fits.
  for (const c of cases()) {
    const lay = view.layout(c.snap, 736, 444);
    assert.equal(lay.nodes.length, c.total);
    for (const n of lay.nodes) assert.ok(finite(n.x) && finite(n.y) && finite(n.r), `${c.name}: finite`);
    if (lay.fits) assertSound(lay, c.total, 736, 444, `${c.name} @ 736x444`);
  }
});

test('layout: the same input always gives the same picture', () => {
  for (const [w, h] of SIZES) {
    for (const c of cases()) {
      const a = view.layout(c.snap, w, h);
      const b = view.layout(JSON.parse(JSON.stringify(c.snap)), w, h);
      assert.deepEqual(a, b, `${c.name} @ ${w}x${h}`);
    }
  }
});

test('layout: status changes never move a node', () => {
  const s = swarm(8, { check: true, deps: 'mixed' });
  const before = view.layout(s, 1029, 648);
  const later = JSON.parse(JSON.stringify(s));
  later.phase = 'checking';
  for (const a of later.agents) {
    a.status = 'done';
    a.tokens = { input: 1000, output: 200 };
    a.tool = { name: 'edit', target: 'src/a.ts' };
  }
  assert.deepEqual(view.layout(later, 1029, 648), before);
});

test('layout: the lead sits in the middle, workers around it, Check and Summary further out', () => {
  for (const [w, h] of [[1280, 800], [960, 640], [1029, 648], [736, 488]]) {
    for (const k of [1, 3, 6, 8, 12, 16]) {
      const lay = view.layout(swarm(k, { check: true }), w, h);
      const lead = lay.nodes.find((n) => n.role === 'lead');
      const check = lay.nodes.find((n) => n.role === 'check');
      const summary = lay.nodes.find((n) => n.role === 'summary');
      const workers = lay.nodes.filter((n) => n.role === 'worker');
      const label = `${k} workers @ ${w}x${h}`;
      assert.equal(lay.nodes[0], lead, `${label}: the lead comes first`);
      assert.ok(Math.abs(lead.y - h / 2) < h * 0.12, `${label}: lead is not near the vertical middle (${lead.y})`);
      assert.ok(Math.abs(lead.x - w / 2) < w * 0.22, `${label}: lead is not near the middle (${lead.x})`);
      assert.ok(lead.r > workers[0].r, `${label}: the lead is the biggest node`);
      // Workers surround the lead: some above, some below (from 2 workers on), some to its left.
      if (k >= 2) assert.ok(workers.some((n) => n.y < lead.y) && workers.some((n) => n.y > lead.y), `${label}: workers above and below`);
      assert.ok(workers.some((n) => n.x < lead.x), `${label}: workers to the left`);
      // Check and Summary on the lead's right, Summary furthest.
      assert.ok(check.x > lead.x && summary.x > check.x, `${label}: lead < check < summary`);
      assert.ok(Math.abs(check.y - lead.y) < 1 && Math.abs(summary.y - lead.y) < 1, `${label}: the flow runs level`);
      const far = Math.max(...workers.map((n) => n.x));
      assert.ok(summary.x >= Math.min(far, lead.x + 60), `${label}: Summary is further out than the workers`);
    }
  }
});

test('layout: edges draw the plan: lead to the first parts, dependencies, the last parts into Check, then Summary', () => {
  const list = (lay, k) => lay.edges.filter((e) => e.kind === k).map((e) => `${e.from}>${e.to}`);
  // A chain: one spoke, the chain, the last part into Check.
  const chain = view.layout(swarm(6, { check: true, deps: 'chain' }), 1280, 800);
  assert.deepEqual(list(chain, 'spoke'), ['lead>w1']);
  assert.deepEqual(list(chain, 'dep'), ['w1>w2', 'w2>w3', 'w3>w4', 'w4>w5', 'w5>w6']);
  assert.deepEqual(list(chain, 'flow'), ['w6>check', 'check>__summary']);
  // Independent parts: a spoke each, each into Check.
  const flat = view.layout(swarm(3, { check: true }), 1280, 800);
  assert.deepEqual(list(flat, 'spoke'), ['lead>w1', 'lead>w2', 'lead>w3']);
  assert.deepEqual(list(flat, 'flow'), ['w1>check', 'w2>check', 'w3>check', 'check>__summary']);
  // No Check: the last parts go straight into Summary. No parts: the lead does.
  assert.deepEqual(list(view.layout(swarm(2), 960, 640), 'flow'), ['w1>__summary', 'w2>__summary']);
  assert.deepEqual(list(view.layout({ agents: [{ id: 'l', role: 'lead' }, { id: 's', role: 'summary' }] }, 960, 640), 'flow'), ['l>s']);
  // A fan: w1 first, the rest after it.
  const fan = view.layout(swarm(5, { deps: 'fan' }), 1280, 800);
  assert.deepEqual(list(fan, 'spoke'), ['lead>w1']);
  assert.deepEqual(list(fan, 'dep'), ['w1>w2', 'w1>w3', 'w1>w4', 'w1>w5']);
});

test('layout: parts sit next to the parts they wait for', () => {
  // Plan order puts w2's dependent last; around the ring it comes right after w2.
  const s = swarm(6);
  s.agents.find((a) => a.id === 'w6').deps = ['w2'];
  const lay = view.layout(s, 1280, 800);
  const ws = lay.nodes.filter((n) => n.role === 'worker').sort((a, b) => b.angle - a.angle);
  const order = ws.map((n) => n.id);
  const at = (id) => order.indexOf(id);
  assert.equal(Math.abs(at('w6') - at('w2')), 1, `ring order ${order.join(' ')}`);
});

test('layout: an engine snapshot (deps on "lead", a real check and summary) draws the same edges', () => {
  const snap = {
    id: 'swm_1', phase: 'running', limits: { maxAgents: 8, atOnce: 4, tokenCap: 2000000, check: true },
    agents: [
      { id: 'lead', role: 'lead', title: 'Plan', status: 'done', deps: [] },
      { id: 'a1', role: 'worker', title: 'One', status: 'running', deps: ['lead'] },
      { id: 'a2', role: 'worker', title: 'Two', status: 'queued', deps: ['lead', 'a1'] },
      { id: 'check', role: 'check', title: 'Check the work', status: 'queued', deps: ['a1', 'a2'] },
      { id: 'summary', role: 'summary', title: 'Summary', status: 'queued', deps: ['check'] },
    ],
  };
  const lay = view.layout(snap, 960, 640);
  assert.equal(lay.nodes.length, 5);
  const list = (k) => lay.edges.filter((e) => e.kind === k).map((e) => `${e.from}>${e.to}`);
  assert.deepEqual(list('spoke'), ['lead>a1']);
  assert.deepEqual(list('dep'), ['a1>a2'], 'the lead is not a dependency edge');
  assert.deepEqual(list('flow'), ['a2>check', 'check>summary']);
  const n = view.normalize(snap);
  assert.deepEqual(n.workers.map((w) => w.deps), [[], ['a1']]);
  assert.equal(n.check.id, 'check');
  assert.equal(n.summary.id, 'summary');
});

test('layout: odd input still gives a finite, sound picture', () => {
  const odd = [
    null, undefined, 42, 'swarm', {}, { agents: null }, { agents: [null, 7, 'x', {}] },
    { agents: [{ id: 'a', role: 'nope', deps: ['a', 'zz', 'b'] }, { id: 'a' }, { id: 'b', deps: ['a'] }, { role: 'worker' }] },
    // A cycle the planner should not have made: a > b > c > a.
    { agents: [{ id: 'a', deps: ['c'] }, { id: 'b', deps: ['a'] }, { id: 'c', deps: ['b'] }] },
    { phase: 'whatever', agents: [{ id: 'w', role: 'worker', title: 12, scope: 'one/file.ts', deps: 'x', tokens: 'lots' }] },
  ];
  for (const s of odd) {
    for (const [w, h] of [[1280, 800], [960, 640], [NaN, -5]]) {
      const lay = view.layout(s, w, h);
      assert.ok(lay.nodes.length >= 1);
      for (const n of lay.nodes) for (const v of [n.x, n.y, n.r, n.box.x0, n.box.x1]) assert.ok(finite(v));
      if (Number.isFinite(w) && w > 40) assertSound(lay, lay.nodes.length, w, h, `odd ${JSON.stringify(s)}`);
    }
  }
  const cyc = view.layout({ agents: [{ id: 'a', deps: ['c'] }, { id: 'b', deps: ['a'] }, { id: 'c', deps: ['b'] }] }, 960, 640);
  assert.equal(cyc.edges.filter((e) => e.kind === 'dep').length, 3, 'a cycle still shows its edges');
});

test('layout: a swarm too big for the area still comes back, marked as not fitting', () => {
  const lay = view.layout(swarm(24, { check: true }), 640, 420);
  assert.equal(lay.nodes.length, 27);
  assert.equal(typeof lay.fits, 'boolean');
  for (const n of lay.nodes) assert.ok(finite(n.x) && finite(n.y));
});

test('layout: fast enough to run on every structural change', () => {
  const t0 = process.hrtime.bigint();
  let runs = 0;
  for (const [w, h] of SIZES) {
    for (let k = 0; k <= MAX_WORKERS; k++) {
      view.layout(swarm(k, { check: true, deps: 'mixed' }), w, h);
      runs++;
    }
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6 / runs;
  assert.ok(ms < 40, `${ms.toFixed(1)} ms a layout`);
});

test('the snapshot reader fills in lead, Check and Summary and keeps model text as plain strings', () => {
  const n = view.normalize({
    id: 's', phase: 'running', check: true, task: '<img src=x onerror=alert(1)>',
    agents: [{ id: 'w1', title: '<b>hi</b>', status: 'completed', permission: { id: 'per_1', permission: 'bash', metadata: { command: 'rm -rf /' } } }],
  });
  assert.equal(n.lead.role, 'lead');
  assert.equal(n.check.role, 'check');
  assert.equal(n.summary.role, 'summary');
  assert.equal(n.workers[0].title, '<b>hi</b>', 'kept as text, escaped by the DOM later');
  assert.equal(n.workers[0].status, 'done', 'completed reads as done');
  assert.equal(n.workers[0].perms[0].command, 'rm -rf /');
  const w = view.normalize({ agents: [{ id: 'a', status: 'running', permission: { id: 'p' } }] }).workers[0];
  assert.equal(w.status, 'waiting', 'a running agent with an open request waits');
  assert.equal(view.fmtTokens(412318), '412k');
  assert.equal(view.fmtTokens(2000000), '2M');
  assert.equal(view.fmtTokens(1250000), '1.2M');
  assert.equal(view.fmtTokens(4250), '4.2k');
  assert.equal(view.fmtDur(61000), '1:01');
  assert.equal(view.fmtDur(3723000), '1:02:03');
  // Sessions the engine could not stop are kept (the banner warns about them), as strings only.
  const ended = view.normalize({ id: 's2', phase: 'stopped', reason: 'engine stopped', stuck: ['ses_1', null, {}, '', 'ses_2'], agents: [] });
  assert.deepEqual(ended.stuck, ['ses_1', 'ses_2']);
  assert.deepEqual(view.normalize({ id: 's3', stuck: 'ses_9' }).stuck, ['ses_9'], 'a lone string still reads as one');
  assert.deepEqual(view.normalize({ id: 's4' }).stuck, []);
});

test('the viewer source keeps to the app rules: no inline styles, no HTML strings, no "credit", no em dashes', () => {
  const fs = require('node:fs');
  const js = ['swarm-view.js', 'swarm-board.js'].map((f) => fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', f), 'utf8')).join('\n');
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'swarm.css'), 'utf8');
  // The strict CSP (style-src 'self', no inline script): styles go through classes or CSSOM, text through textContent.
  for (const bad of ['style="', "setAttribute('style'", 'setAttribute("style"', 'outerHTML =', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) {
    assert.ok(!js.includes(bad), `swarm-view.js uses ${bad}`);
  }
  // The one HTML string is a report through the app's own Markdown renderer, which escapes model text.
  const html = js.match(/\.innerHTML\s*=[^;]*/g) || [];
  assert.ok(html.every((x) => /=\s*window\.renderMarkdown\(/.test(x)), html.join(' | '));
  assert.ok(!/credit/i.test(js) && !/credit/i.test(css), 'the window must never show the word credit');
  assert.ok(!js.includes('\u2014') && !css.includes('\u2014'), 'no em dashes');
  // Colours come from the theme: the only literal colours are the shadow ink and the masks' alpha.
  const literal = (css.match(/#[0-9a-fA-F]{3,8}\b/g) || []).filter((c) => c !== '#000' && c !== '#12241a');
  assert.deepEqual(literal, [], 'literal colours in swarm.css');
});

// ------------------------------------------------------------------ the board and the timeline (swarm-board.js)

const board = require('../src/renderer/swarm-board.js');

test('normalize keeps what an agent says about its work, and drops what is not usable', () => {
  const n = view.normalize({
    id: 's', phase: 'replanning', round: 1, notes: [{ at: 5, text: ' Use tabs ' }, { text: '' }, null],
    agents: [{ id: 'lead', role: 'lead', status: 'running' }, {
      id: 'a', status: 'running', round: 0, replaced: 0, say: ' Porting it. ', sayKind: 'reasoning', sayAt: 9,
      todo: [{ text: 'One', status: 'completed' }, { text: 'Two', status: 'odd' }, { text: '' }, null],
      changes: [{ file: 'a.js', add: 3.7, del: -2 }, { file: '' }, 7], context: 1200, calls: { read: 2, edit: '1', other: null, nope: 4 },
      marks: [[10, 'edit'], 'x', [0, 'run'], [12]], spans: [[10, 20], [30, 0]], told: [{ at: 4, text: 'Hi' }],
    }, { id: 'b', status: 'failed', replaced: 1 }],
  });
  assert.equal(n.phase, 'replanning');
  assert.equal(n.lead.visual, 'running', 'the lead is at work while it reads the reports');
  assert.deepEqual(n.notes, [{ at: 5, text: 'Use tabs' }]);
  const a = n.byId.get('a');
  assert.deepEqual([a.say, a.sayKind, a.sayAt, a.context], ['Porting it.', 'reasoning', 9, 1200]);
  assert.deepEqual(a.todo, [{ text: 'One', status: 'completed' }, { text: 'Two', status: 'pending' }]);
  assert.deepEqual(a.changes, [{ file: 'a.js', add: 3, del: 0 }]);
  assert.deepEqual([a.calls.read, a.calls.edit, a.calls.other, 'nope' in a.calls], [2, 1, 0, false]);
  assert.deepEqual(a.marks, [[10, 'edit']]);
  assert.deepEqual(a.spans, [[10, 20], [30, 0]]);
  assert.deepEqual(n.parts.map((x) => x.id), ['a'], 'a part a later one took over does not count');
  const bare = view.normalize({ id: 's2', agents: [{ id: 'a', status: 'running' }] }).byId.get('a');
  assert.deepEqual([bare.todo, bare.changes, bare.marks, bare.spans, bare.told, bare.say], [[], [], [], [], [], ''], 'a swarm saved by an older version still shows');
});

test('the board puts the plan first by what waits for what, then each round the lead added', () => {
  const n = view.normalize({
    id: 's', agents: [
      { id: 'a' }, { id: 'b', deps: ['a'] }, { id: 'c', deps: ['b', 'a'] }, { id: 'd' },
      { id: 'f1', round: 1, deps: ['a', 'b', 'c', 'd'] }, { id: 'f2', round: 1, deps: ['f1'] }, { id: 'g', round: 2, deps: ['f2'] },
    ],
  });
  assert.deepEqual(board.wavesOf(n).map((w) => [w.round, w.depth, w.agents.map((a) => a.id).join()]),
    [[0, 0, 'a,d'], [0, 1, 'b'], [0, 2, 'c'], [1, 0, 'f1'], [1, 1, 'f2'], [2, 0, 'g']]);
  const loop = view.normalize({ id: 's', agents: [{ id: 'a', deps: ['b'] }, { id: 'b', deps: ['a'] }] });
  assert.equal(board.wavesOf(loop).reduce((t, w) => t + w.agents.length, 0), 2, 'a ring of dependencies still shows every part');
  assert.deepEqual(board.wavesOf(view.normalize({ id: 's' })), []);
});

test('a card says in short what a report did and what it left', () => {
  assert.deepEqual(board.gistOf('**Changed**\n- `a.js`: five tabs.\n\n**Checked**\n- npm test\n\n**Left**\n- The old picker.'), { did: 'a.js: five tabs.', left: 'The old picker.' });
  assert.deepEqual(board.gistOf('Moved the picker to its tab.\n\nChanged: a.js\nChecked: lint\nLeft: nothing'), { did: 'Moved the picker to its tab.', left: '' });
  assert.equal(board.gistOf('Changed: none\nChecked: read every string\nLeft: None.').did, 'read every string');
  assert.equal(board.gistOf('Changed: a.js\nLeft: No open issues').left, '');
  assert.equal(board.gistOf('Changed: a.js\nLeft: No test covers this yet').left, 'No test covers this yet');
  assert.deepEqual(board.gistOf('Just words, no headings.'), { did: 'Just words, no headings.', left: '' });
  assert.deepEqual(board.gistOf(''), { did: '', left: '' });
  assert.deepEqual(board.gistOf(null), { did: '', left: '' });
});

test('the timeline has four to seven marks at round times, for any length', () => {
  for (const s of [0, 1, 12, 31, 95, 424, 1000, 3601, 9000, 50000, 200000]) {
    const ax = board.axisOf(s * 1000);
    assert.ok(ax.span >= s * 1000, `${s}s fits`);
    assert.ok(ax.ticks.length >= 4 && ax.ticks.length <= 7, `${s}s: ${ax.ticks.length} marks`);
    assert.equal(ax.ticks[ax.ticks.length - 1], ax.span, `${s}s: the last mark is the end`);
  }
  assert.equal(board.axisOf(424000).span, board.axisOf(500000).span, 'the line does not move with every second');
});
