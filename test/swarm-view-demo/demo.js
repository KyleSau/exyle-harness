'use strict';
/*
 * Swarm viewer demo: fake swarm snapshots (shaped like desktop/src/main/swarm.js sends them) in a copy of the app
 * frame. Open index.html?scene=running&theme=matrix. Scenes: planning, review, running, running-drawer,
 * running-approval, many, replanning, follow, checking, done, done-report, stopped, capped, failed, chat,
 * chat-<scene>, cards. Add &view=board|time|graph, &live=1 for a swarm that moves, &still=1 for reduced motion. Buttons work against the fake swarm (Stop all,
 * Allow once, Start swarm, ...).
 */
(() => {
  const q = new URLSearchParams(location.search);
  const scene = q.get('scene') || 'running';
  const theme = q.get('theme') || 'matrix';
  document.documentElement.dataset.theme = theme;
  if (q.get('still') === '1') document.documentElement.classList.add('still');

  const T0 = Date.now();
  const ago = (s) => T0 - Math.round(s * 1000);
  const TASK = 'Rework the settings pages: split them into tabs, move the theme picker, add keyboard shortcuts, and cover it all with tests.';

  function agent(o) {
    return Object.assign({
      role: 'worker', brief: '', kind: 'edit', scope: [], deps: [], sessionId: `ses_${o.id}`, status: 'queued',
      startedAt: null, endedAt: null, tokens: 0, tool: null, steps: 0, report: '', error: '', retries: 0, files: [],
      outside: [], permission: null, activity: [],
    }, o);
  }

  const LEAD_DONE = agent({
    id: 'lead', role: 'lead', title: 'Plan', brief: 'Splits the task into parts.', kind: '', status: 'done',
    startedAt: ago(420), endedAt: ago(384), tokens: 21460, steps: 4,
    report: '8 parts: Split the settings page into tabs; Move the theme picker; Keyboard shortcuts; Tests; Account copy; Models tab; Old styles; Docs',
    activity: [
      { at: ago(418), text: 'Listed src/renderer' },
      { at: ago(414), text: 'Read src/renderer/settings/index.ts' },
      { at: ago(409), text: 'Searched for settings-tab' },
      { at: ago(401), text: 'Read package.json' },
      { at: ago(392), text: 'Updated its plan' },
    ],
  });

  const REPORT_1 = [
    '**Changed**',
    '- `src/renderer/settings/index.ts`: the one long page is now five tabs (General, Appearance, Models, Shortcuts, Account), each in its own module.',
    '- `src/renderer/settings/tabs.ts`: a tab bar with arrow-key focus that remembers the last tab.',
    '',
    '**Checked**',
    '- `npm test -- settings` passes (14 tests).',
    '',
    '**Left**',
    '- The Appearance tab still holds the old theme picker; part 2 moves it.',
  ].join('\n');

  /** The swarm from the brief: 8 agents, 3 running, 1 waiting for an approval, 2 done, 2 queued. */
  function eight() {
    return [
      agent({
        id: 'tabs', title: 'Split the settings page into tabs', status: 'done', startedAt: ago(380), endedAt: ago(262),
        scope: ['src/renderer/settings/index.ts', 'src/renderer/settings/tabs.ts'], tokens: 48210, steps: 11,
        files: ['src/renderer/settings/index.ts', 'src/renderer/settings/tabs.ts'], report: REPORT_1,
        brief: 'Split the single settings page into tabs: General, Appearance, Models, Shortcuts, Account. Keep every setting where people expect it.',
        activity: [
          { at: ago(376), text: 'Read src/renderer/settings/index.ts' },
          { at: ago(360), text: 'Edited src/renderer/settings/index.ts' },
          { at: ago(331), text: 'Wrote src/renderer/settings/tabs.ts' },
          { at: ago(300), text: 'Ran npm test -- settings' },
        ],
      }),
      agent({
        id: 'theme', title: 'Move the theme picker into the Appearance tab', status: 'running', deps: ['tabs'], startedAt: ago(258),
        scope: ['src/renderer/settings/appearance.ts', 'src/renderer/settings/appearance.css'], tokens: 31877, steps: 7,
        tool: { name: 'edit', target: 'src/renderer/settings/appearance.ts' }, files: ['src/renderer/settings/appearance.css'],
        brief: 'Move the theme picker from the title bar popover into the Appearance tab, with live previews of the five themes.',
        activity: [
          { at: ago(255), text: 'Read src/renderer/settings/index.ts' },
          { at: ago(247), text: 'Searched for themePicker' },
          { at: ago(239), text: 'Read src/renderer/appearance.js' },
          { at: ago(201), text: 'Edited src/renderer/settings/appearance.css' },
          { at: ago(164), text: 'Ran npm run lint -- src/renderer/settings' },
          { at: ago(118), text: 'Read src/renderer/styles.css' },
          { at: ago(74), text: 'Edited src/renderer/settings/appearance.css' },
        ],
      }),
      agent({
        id: 'keys', title: 'Add keyboard shortcuts for every tab', status: 'running', deps: ['tabs'], startedAt: ago(250),
        scope: ['src/renderer/settings/shortcuts.ts'], tokens: 22040, steps: 6, tool: { name: 'bash', target: 'npm test -- shortcuts' },
        brief: 'Ctrl+1 to Ctrl+5 open the tabs, Ctrl+, opens settings, Esc closes. Show them in the Shortcuts tab.',
        activity: [
          { at: ago(246), text: 'Read src/renderer/app.js' },
          { at: ago(229), text: 'Wrote src/renderer/settings/shortcuts.ts' },
          { at: ago(140), text: 'Edited src/renderer/settings/shortcuts.ts' },
        ],
      }),
      agent({
        id: 'tests', title: 'Write tests for the settings tabs', status: 'waiting', deps: ['tabs'], startedAt: ago(244), kind: 'test',
        scope: ['test/settings.test.js'], tokens: 18420, steps: 5,
        permission: { id: 'per_7Hq2', permission: 'bash', title: 'Run: npm run test:e2e -- --grep settings', patterns: ['npm run test:e2e -- --grep settings'], command: 'npm run test:e2e -- --grep settings', url: '' },
        brief: 'Cover tab switching, the remembered tab, and the keyboard shortcuts with tests.',
        activity: [
          { at: ago(240), text: 'Read test/renderer.test.js' },
          { at: ago(212), text: 'Wrote test/settings.test.js' },
          { at: ago(96), text: 'Ran npm test -- settings (did not work)' },
          { at: ago(61), text: 'Edited test/settings.test.js' },
          { at: ago(19), text: 'Asks: Run: npm run test:e2e -- --grep settings' },
        ],
      }),
      agent({
        id: 'copy', title: 'Update the Account tab copy and links', status: 'done', startedAt: ago(379), endedAt: ago(301),
        scope: ['src/renderer/settings/account.ts'], tokens: 15302, steps: 4, files: ['src/renderer/settings/account.ts'],
        report: '**Changed**\n- `src/renderer/settings/account.ts`: shorter plan copy, the billing link opens in the browser.\n\n**Checked**\n- Read through every string; no test covers this tab.',
        activity: [{ at: ago(370), text: 'Read src/renderer/settings/account.ts' }, { at: ago(340), text: 'Edited src/renderer/settings/account.ts' }],
      }),
      agent({
        id: 'models', title: 'Make the Models tab load its list lazily', status: 'running', startedAt: ago(299),
        scope: ['src/renderer/settings/models.ts', 'src/main/models.js'], tokens: 9800, steps: 3, kind: 'edit',
        tool: { name: 'read', target: 'src/main/models.js' },
        activity: [{ at: ago(290), text: 'Read src/renderer/settings/models.ts' }, { at: ago(212), text: 'Searched for listModels' }],
      }),
      agent({ id: 'styles', title: 'Remove the old settings styles', deps: ['theme', 'models'], scope: ['src/renderer/styles.css'] }),
      agent({ id: 'docs', title: 'Document the new settings layout', deps: ['theme', 'keys'], kind: 'edit', scope: ['docs/settings.md'] }),
    ];
  }

  // ------------------------------------------------------------------ what an agent says about its work

  const TODOS = {
    tabs: ['Read the settings page', 'Split it into five modules', 'Add the tab bar', 'Remember the last tab', 'Run the settings tests'],
    theme: ['Read how the picker works today', 'Move its markup into the Appearance tab', 'Port the five live previews', 'Remove the title bar popover', 'Run lint'],
    keys: ['Read how the app handles keys', 'Add Ctrl+1 to Ctrl+5', 'List them in the Shortcuts tab', 'Run the shortcut tests'],
    tests: ['Read the existing renderer tests', 'Cover tab switching', 'Cover the remembered tab', 'Run the end to end tests'],
    copy: ['Shorten the plan copy', 'Fix the billing link'],
    check: ['Read every changed file', 'Run the whole test suite', 'Fix what does not fit together'],
  };
  const SAYS = {
    theme: ['text', 'The previews read their colors from the old popover, so I am moving that lookup into appearance.ts before I delete it.'],
    keys: ['text', 'The shortcut list renders. Running the tests for it now.'],
    models: ['reasoning', 'listModels is called on every settings open. If the tab asks for it on first focus instead, the page opens without waiting for the network.'],
    check: ['text', 'Two parts changed appearance.css. The rules do not clash; running the whole suite to be sure.'],
    lead: ['reasoning', 'Tabs has to land first because three other parts import from it. The Account copy and the Models tab touch nothing shared.'],
  };
  const LINES = { 'src/renderer/settings/index.ts': [48, 412], 'src/renderer/settings/tabs.ts': [137, 0], 'src/renderer/settings/appearance.css': [64, 9], 'src/renderer/settings/account.ts': [18, 31], 'src/renderer/settings/shortcuts.ts': [92, 4], 'test/settings.test.js': [146, 0] };
  const KIND = [[/did not work|failed/i, 'failed'], [/^(Edited|Wrote)/, 'edit'], [/^Ran/, 'run'], [/^Searched/, 'search'], [/^(Read|Listed)/, 'read']];

  /** The live details swarm.js sends along, made from the rest of the fake agent. */
  function told(a, i) {
    if (!a.startedAt) return Object.assign({ calls: {}, changes: [], marks: [], spans: [], todo: [], say: '', told: [] }, a);
    const acts = a.activity.length ? a.activity : Array.from({ length: 9 }, (_, j) => ({ at: a.startedAt + ((a.endedAt || T0) - a.startedAt) * ((j + 0.5) / 9), text: ['Read x', 'Searched for x', 'Read y', 'Edited x', 'Ran npm test', 'Read z', 'Edited y', 'Ran npm test (failed)', 'Edited x'][(j + i) % 9] }));
    const kinds = acts.filter((x) => !a.endedAt || x.at <= a.endedAt).map((x) => [x.at, (KIND.find(([re]) => re.test(x.text)) || [0, 'other'])[1]]);
    const calls = {};
    for (const [, k] of kinds) calls[k] = (calls[k] || 0) + 1;
    const files = [...new Set(a.files.concat(acts.map((x) => (/^(?:Edited|Wrote) (\S+)$/.exec(x.text) || [])[1]).filter((f) => f && f.includes('/'))))];
    const list = TODOS[a.id] || [];
    const over = ['done'].includes(a.status);
    const at = Math.max(1, Math.round(list.length * 0.55));
    const say = a.status === 'running' ? SAYS[a.id] : null;
    return Object.assign({
      calls, marks: kinds, spans: [[a.startedAt, a.endedAt || 0]], told: [],
      changes: files.map((f, j) => ({ file: f, add: (LINES[f] || [20 + ((i * 13 + j * 7) % 60)])[0], del: (LINES[f] || [0, (i * 5 + j) % 14])[1] })),
      todo: list.map((text, j) => ({ text, status: over || j < at ? 'completed' : j === at ? 'in_progress' : 'pending' })),
      context: Math.round(a.tokens * 0.7), sayKind: say ? say[0] : 'text', say: say ? say[1] : '', sayAt: T0 - 1500,
      live: a.status === 'running' ? { state: a.tool ? 'tool' : 'model', since: T0 - 9000 - i * 1700, text: '', tries: 0, seen: T0 - 900 } : null,
    }, a);
  }

  function base(o) {
    return Object.assign({
      id: 'swm_demo1', sessionId: 'ses_task', where: 'project', task: TASK, goal: TASK, phase: 'running', reason: null,
      error: '', approval: 'ask', allowCommands: false, startedAt: ago(424), endedAt: null,
      limits: { maxAgents: 8, atOnce: 4, tokenCap: 2000000, check: true }, atOnceNow: 4,
      tokens: { input: 0, output: 0, reasoning: 0, cacheWrite: 0, total: 0 }, conflicts: [], agents: [],
    }, o);
  }

  const check = (o) => agent(Object.assign({ id: 'check', role: 'check', title: 'Check the work', brief: 'Reads the combined work, fixes small seams, runs the tests.', kind: '' }, o));
  const summary = (o) => agent(Object.assign({ id: 'summary', role: 'summary', title: 'Summary', brief: 'Writes the answer in the task.', kind: '', sessionId: 'ses_task' }, o));

  function total(s) {
    s.agents = s.agents.map(told);
    const t = s.agents.reduce((sum, a) => sum + (a.tokens || 0), 0);
    s.tokens = { input: Math.round(t * 0.82), output: Math.round(t * 0.18), reasoning: 0, cacheWrite: 0, total: t };
    return s;
  }
  const withDeps = (list) => list.map((a) => (a.role === 'worker' && !a.deps.length ? Object.assign(a, { deps: ['lead'] }) : a));

  const SCENES = {
    planning: () => total(base({
      phase: 'planning', startedAt: ago(26),
      agents: [agent({
        id: 'lead', role: 'lead', title: 'Plan', status: 'running', startedAt: ago(25), tokens: 6120, steps: 2, kind: '',
        tool: { name: 'read', target: 'src/renderer/settings/index.ts' },
        activity: [{ at: ago(22), text: 'Listed src/renderer' }, { at: ago(12), text: 'Searched for settings-tab' }],
      })],
    })),

    review: () => total(base({
      phase: 'review', startedAt: ago(48),
      agents: withDeps([
        Object.assign({}, LEAD_DONE, { startedAt: ago(47), endedAt: ago(9), report: '6 parts' }),
        agent({ id: 'tabs', title: 'Split the settings page into tabs', scope: ['src/renderer/settings/index.ts', 'src/renderer/settings/tabs.ts'], brief: 'Split the single settings page into five tabs.' }),
        agent({ id: 'theme', title: 'Move the theme picker into the Appearance tab', deps: ['tabs'], scope: ['src/renderer/settings/appearance.ts'], brief: 'Move the theme picker from the title bar popover into the Appearance tab, with live previews of the five themes.' }),
        agent({ id: 'keys', title: 'Add keyboard shortcuts for every tab', deps: ['tabs'], scope: ['src/renderer/settings/shortcuts.ts'], brief: 'Ctrl+1 to Ctrl+5 open the tabs, Ctrl+, opens settings, Esc closes.' }),
        agent({ id: 'tests', title: 'Write tests for the settings tabs', deps: ['tabs', 'keys'], kind: 'test', scope: ['test/settings.test.js'], brief: 'Cover tab switching, the remembered tab, and the keyboard shortcuts with tests.' }),
        agent({ id: 'copy', title: 'Update the Account tab copy and links', scope: ['src/renderer/settings/account.ts'], brief: 'Shorten the plan copy and open the billing link in the browser.' }),
        agent({ id: 'read', title: 'List settings nobody uses any more', kind: 'research', scope: [], brief: 'Find settings that no code reads any more. Change nothing.' }),
        check({ deps: ['tabs', 'theme', 'keys', 'tests', 'copy', 'read'] }),
        summary({ deps: ['check'] }),
      ]),
    })),

    running: () => total(base({ agents: withDeps([LEAD_DONE].concat(eight(), [check(), summary()])) })),

    many: () => {
      const titles = [
        'Split the settings page into tabs', 'Move the theme picker', 'Keyboard shortcuts for every tab', 'Tests for the settings tabs',
        'Account tab copy and links', 'Lazy Models tab', 'Remove old settings styles', 'Document the settings layout',
        'Shortcut cheat sheet dialog', 'Search inside settings', 'Reset to defaults button', 'Import and export settings',
        'Settings sync between computers', 'Accessibility pass on the tabs', 'Translate the new strings', 'Release note for settings',
      ];
      const st = ['done', 'done', 'running', 'running', 'done', 'waiting', 'running', 'done', 'running', 'done', 'running', 'queued', 'done', 'queued', 'queued', 'queued'];
      const tools = [null, null, { name: 'edit', target: 'src/renderer/settings/shortcuts.ts' }, { name: 'bash', target: 'npm test -- settings' }, null, null,
        { name: 'grep', target: 'settings-' }, null, { name: 'write', target: 'src/renderer/settings/cheatsheet.ts' }, null, { name: 'read', target: 'src/main/settings.js' }];
      const workers = titles.map((title, i) => agent({
        id: `p${i + 1}`, title, status: st[i], startedAt: st[i] === 'queued' ? null : ago(380 - i * 9), endedAt: st[i] === 'done' ? ago(200 - i * 6) : null,
        tokens: st[i] === 'queued' ? 0 : 6000 + ((i * 7919) % 41000), tool: tools[i] || null, deps: i > 11 ? [`p${i - 10}`] : i === 6 ? ['p2'] : [],
        scope: [`src/renderer/settings/part${i + 1}.ts`],
        permission: st[i] === 'waiting' ? { id: 'per_many', permission: 'webfetch', title: 'Open a web page: https://example.com/docs', patterns: ['https://example.com/docs'], command: '', url: 'https://example.com/docs' } : null,
        files: st[i] === 'done' ? [`src/renderer/settings/part${i + 1}.ts`] : [],
      }));
      return total(base({ limits: { maxAgents: 16, atOnce: 5, tokenCap: 5000000, check: true }, atOnceNow: 5, agents: withDeps([LEAD_DONE].concat(workers, [check(), summary()])) }));
    },

    // The lead reads the reports for what is still missing.
    replanning: () => {
      const w = eight().map((a) => Object.assign(a, { status: 'done', startedAt: a.startedAt || ago(210), endedAt: a.endedAt || ago(20 + a.id.length * 7), tool: null, permission: null, tokens: a.tokens || 12600, files: a.files.length ? a.files : a.scope.slice(0, 1), report: a.report || '**Changed**\n- Did what the brief asked for.\n\n**Left**\n- Nothing' }));
      return total(base({
        phase: 'replanning', agents: withDeps([Object.assign({}, LEAD_DONE, {
          status: 'running', looking: true, endedAt: null, spans: [[ago(420), ago(384)], [ago(14), 0]], say: 'The tabs report says the old picker is still in the Appearance tab. The theme part moved it, but nobody removed the old preference key.', sayKind: 'text',
        })].concat(w, [check(), summary()])),
      }));
    },

    // The lead added two parts after the reports; one part failed and a later one took it over.
    follow: () => {
      const w = SCENES.replanning().agents.filter((a) => a.role === 'worker');
      Object.assign(w[5], { status: 'failed', error: 'Stopped on an error: the model returned an empty answer twice.', report: '', replaced: 1 });
      const more = [
        agent({
          id: 'f1', round: 1, title: 'Load the Models tab on first focus', deps: w.slice(0, 5).map((a) => a.id), status: 'running', startedAt: ago(52), scope: ['src/renderer/settings/models.ts'], tokens: 11200, steps: 4,
          brief: 'The first try stopped half way. Pick it up from what is in models.ts now.', tool: { name: 'edit', target: 'src/renderer/settings/models.ts' },
          activity: [{ at: ago(49), text: 'Read src/renderer/settings/models.ts' }, { at: ago(30), text: 'Edited src/renderer/settings/models.ts' }],
          told: [{ at: ago(21), text: 'Keep the search box working while the list loads.' }],
        }),
        agent({ id: 'f2', round: 1, title: 'Remove the old theme preference key', deps: ['f1'], scope: ['src/main/settings.js'], brief: 'Nothing reads settings.themePicker any more. Remove it and migrate saved files.' }),
      ];
      return total(base({ round: 1, notes: [{ at: ago(300), text: 'Use the words from the design doc for the tab names.' }], agents: withDeps([LEAD_DONE].concat(w, more, [check(), summary()])) }));
    },

    checking: () => {
      const w = eight().map((a) => Object.assign(a, a.status === 'queued' || a.status === 'running' || a.status === 'waiting'
        ? { status: 'done', startedAt: a.startedAt || ago(200), endedAt: ago(60 + a.id.length * 7), tool: null, permission: null, tokens: a.tokens || 14000, files: a.scope.slice(0, 1) } : {}));
      w[6].status = 'failed';
      w[6].error = 'Stopped on an error: the model returned an empty answer twice.';
      return total(base({
        phase: 'checking',
        conflicts: [{ file: 'src/renderer/settings/appearance.css', agents: ['theme', 'styles'] }],
        agents: withDeps([LEAD_DONE].concat(w, [check({ status: 'running', startedAt: ago(41), tokens: 12800, tool: { name: 'bash', target: 'npm test' } }), summary()])),
      }));
    },

    done: () => {
      const w = eight().map((a) => Object.assign(a, { status: 'done', startedAt: a.startedAt || ago(200), endedAt: a.endedAt || ago(90 + a.id.length * 5), tool: null, permission: null, tokens: a.tokens || 12600, files: a.files.length ? a.files : a.scope.slice(0, 1) }));
      return total(base({
        phase: 'done', endedAt: ago(3),
        agents: withDeps([LEAD_DONE].concat(w, [
          check({ status: 'done', startedAt: ago(80), endedAt: ago(31), tokens: 19800, report: 'Ran `npm test`: 212 passed. Fixed one import in `tabs.ts` that two parts both changed.' }),
          summary({
            status: 'done', startedAt: ago(30), endedAt: ago(3), tokens: 7400,
            report: '## Settings rework is done\n\nThe settings page is now five tabs with keyboard shortcuts, the theme picker lives in **Appearance**, and the Models tab loads lazily.\n\n- 8 parts, all finished\n- 212 tests pass, 14 new\n- One overlap in `appearance.css` was settled by the check\n\nLeft for you: try `Ctrl+1` to `Ctrl+5` and say if the order of the tabs feels right.',
          }),
        ])),
      }));
    },

    stopped: () => {
      const w = eight().map((a) => Object.assign(a, a.status === 'running' || a.status === 'waiting'
        ? { status: 'stopped', endedAt: ago(4), tool: null, permission: null } : a.status === 'queued' ? { status: 'skipped', endedAt: ago(4) } : {}));
      return total(base({
        phase: 'stopped', reason: 'stopped', endedAt: ago(4),
        agents: withDeps([LEAD_DONE].concat(w, [check({ status: 'skipped', endedAt: ago(4) }), summary({ status: 'skipped', endedAt: ago(4) })])),
      }));
    },

    // The token cap: running parts stop, queued ones are skipped, and the summary still says what got done.
    capped: () => {
      const w = eight().map((a) => Object.assign(a, a.status === 'running' || a.status === 'waiting'
        ? { status: 'stopped', endedAt: ago(40), tool: null, permission: null } : a.status === 'queued' ? { status: 'skipped', endedAt: ago(40) } : {}));
      const snapCap = total(base({
        phase: 'stopped', reason: 'token cap', endedAt: ago(2), limits: { maxAgents: 8, atOnce: 4, tokenCap: 160000, check: true },
        agents: withDeps([LEAD_DONE].concat(w, [check({ status: 'skipped', endedAt: ago(40) }),
          summary({ status: 'done', startedAt: ago(38), endedAt: ago(2), tokens: 6100, report: 'The token cap stopped the swarm after 2 of 8 parts. Done: the tabs and the Account copy. Not done: the rest.' })])),
      }));
      return snapCap;
    },

    failed: () => {
      const errs = ['The agent stopped on an error: 429 Too many requests, three times in a row.', 'The agent stopped on an error: the model returned an empty answer.', 'Could not start: the agent engine is not running.'];
      const w = eight().slice(0, 5).map((a, i) => Object.assign(a, i < 3
        ? { status: 'failed', error: errs[i], endedAt: ago(30 - i), tool: null, permission: null, files: [] }
        : { status: 'skipped', endedAt: ago(28), tool: null, permission: null, tokens: 0, files: [], startedAt: null }));
      return total(base({
        phase: 'failed', endedAt: ago(26), error: 'No part finished. The last error: 429 Too many requests.',
        agents: withDeps([LEAD_DONE].concat(w, [check({ status: 'skipped' }), summary({ status: 'failed', error: 'The summary could not be written: 429 Too many requests.' })])),
      }));
    },
  };
  SCENES['running-drawer'] = SCENES.running;
  SCENES['running-approval'] = SCENES.running;
  SCENES['done-report'] = SCENES.done;
  SCENES.chat = SCENES.running;
  const SELECT = { 'running-drawer': 'theme', 'running-approval': 'tests', 'done-report': 'summary' };
  // chat-<scene>: that swarm's card in the thread, viewer closed. cards: several cards, one under the other.
  const chat = scene === 'chat' || scene === 'cards' || scene.startsWith('chat-');
  const baseScene = scene.startsWith('chat-') ? scene.slice(5) : scene === 'cards' ? 'running' : scene;

  const snap = (SCENES[baseScene] || SCENES.running)();

  // ------------------------------------------------------------------ the fake engine behind the buttons

  const find = (id) => snap.agents.find((a) => a.id === id);
  const push = () => {
    total(snap);
    view.update(JSON.parse(JSON.stringify(snap)));
  };
  function endAll(phase, reason) {
    snap.phase = phase;
    snap.reason = reason;
    snap.endedAt = Date.now();
    for (const a of snap.agents) {
      if (a.status === 'running' || a.status === 'waiting') Object.assign(a, { status: 'stopped', endedAt: Date.now(), tool: null, permission: null });
      else if (a.status === 'queued') a.status = 'skipped';
    }
  }
  const handlers = {
    onApprove: () => {
      snap.phase = 'running';
      const first = snap.agents.filter((a) => a.role === 'worker' && a.deps.every((d) => d === 'lead')).slice(0, 4);
      for (const a of first) Object.assign(a, { status: 'running', startedAt: Date.now(), tool: { name: 'read', target: a.scope[0] || 'README.md' } });
      push();
    },
    onCancel: () => {
      endAll('stopped', 'cancelled');
      push();
    },
    onStop: () => {
      endAll('stopped', 'stopped');
      push();
    },
    onStopAgent: (_id, agentId) => {
      const a = find(agentId);
      if (a) Object.assign(a, { status: 'stopped', endedAt: Date.now(), tool: null, permission: null });
      push();
    },
    onAnswer: (_id, agentId, permissionId, reply) => {
      const a = find(agentId);
      if (a && a.permission && a.permission.id === permissionId) {
        a.activity.push({ at: Date.now(), text: `${reply === 'once' ? 'Allowed' : 'Not allowed'}: ${a.permission.title}` });
        Object.assign(a, { permission: null, status: 'running', tool: reply === 'once' ? { name: 'bash', target: a.permission.command } : null });
      }
      setTimeout(push, 250);
    },
    onAllowCommands: () => {
      snap.allowCommands = true;
      push();
    },
    onTell: (_id, agentId, text) => {
      if (/^refuse/.test(text)) return Promise.reject(new Error("Error invoking remote method 'swarm:tell': Error: That agent is no longer running."));
      const t = { at: Date.now(), text };
      if (agentId) find(agentId).told.push(t);
      else (snap.notes = snap.notes || []).push(t);
      push();
      return Promise.resolve();
    },
    onRetry: (_id, agentId) => {
      const a = find(agentId);
      if (a) Object.assign(a, { status: 'running', error: '', startedAt: a.startedAt || Date.now(), endedAt: null, tool: { name: 'read', target: a.scope[0] || 'README.md' } });
      push();
    },
    onClose: () => {},
  };

  // ------------------------------------------------------------------ the page

  const view = window.exyleSwarmView;
  const thread = document.getElementById('thread');
  if (q.get('view')) localStorage.setItem('exyle.swarm.view', q.get('view'));
  else localStorage.removeItem('exyle.swarm.view');
  view.mount(document.getElementById('main'), handlers);
  view.update(JSON.parse(JSON.stringify(snap)));

  const reply = document.createElement('div');
  reply.className = 'msg agent';
  const mark = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  mark.setAttribute('class', 'mark');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#i-exyle');
  mark.append(use);
  if (scene === 'cards') {
    thread.textContent = '';
    for (const name of ['review', 'many', 'done', 'failed']) {
      const other = SCENES[name]();
      other.id = `swm_${name}`;
      const msg = document.createElement('div');
      msg.className = 'msg agent';
      msg.append(view.card(other));
      thread.append(msg);
    }
  } else {
    reply.append(mark, view.card(JSON.parse(JSON.stringify(snap))));
    thread.append(reply);
  }
  document.getElementById('tb-actions').prepend(view.titleButton(JSON.parse(JSON.stringify(snap))));

  if (!chat) view.open(snap.id, SELECT[scene]);

  // A swarm that moves: tools change, parts finish, the next ones start (for motion checks and frame captures).
  if (q.get('live') === '1') {
    let step = 0;
    const files = ['src/renderer/settings/index.ts', 'src/renderer/settings/tabs.ts', 'src/renderer/theme.ts', 'test/settings.test.js', 'src/main/models.js'];
    const tools = ['read', 'edit', 'grep', 'bash', 'write'];
    setInterval(() => {
      step++;
      const running = snap.agents.filter((a) => a.role === 'worker' && a.status === 'running');
      for (const [i, a] of running.entries()) {
        const k = (step + i) % tools.length;
        if (a.tool) a.activity.push({ at: Date.now(), text: `${{ read: 'Read', edit: 'Edited', grep: 'Searched for', bash: 'Ran', write: 'Wrote' }[a.tool.name] || 'Used'} ${a.tool.target}` });
        a.tool = { name: tools[k], target: tools[k] === 'bash' ? 'npm test -- settings' : files[(step + i * 2) % files.length] };
        a.live = { state: 'tool', since: Date.now(), text: '', tries: 0, seen: Date.now() };
        a.marks.push([Date.now(), { read: 'read', edit: 'edit', grep: 'search', bash: 'run', write: 'edit' }[a.tool.name]]);
        a.tokens += 900 + ((step * 37 + i * 101) % 1400);
      }
      if (step % 4 === 0 && running.length) {
        const a = running[step % running.length];
        Object.assign(a, { status: 'done', endedAt: Date.now(), tool: null, files: a.scope.slice(0, 1) });
        const next = snap.agents.find((b) => b.role === 'worker' && b.status === 'queued' && b.deps.every((d) => d === 'lead' || (find(d) || {}).status === 'done'));
        if (next) Object.assign(next, { status: 'running', startedAt: Date.now(), tool: { name: 'read', target: next.scope[0] || 'README.md' } });
      }
      push();
    }, 1100);
  }

  window.__demo = { view, snap, push, handlers };
  requestAnimationFrame(() => requestAnimationFrame(() => { window.__demoReady = true; }));
})();
