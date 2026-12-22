'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('exyle', {
  state: () => ipcRenderer.invoke('state:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  pickWorkspace: () => ipcRenderer.invoke('workspace:pick'),
  openWorkspace: () => ipcRenderer.invoke('workspace:open'),
  // where: 'chat' (a plain chat, in the app's chats folder) or 'project' (the open folder). See main/places.js.
  engine: (method, path, body, where) => ipcRenderer.invoke('engine:request', { method, path, body, where }),
  switchProject: (dir) => ipcRenderer.invoke('workspace:switch', dir),
  restartEngine: () => ipcRenderer.invoke('engine:restart'),
  // Skills (main/skills.js): the /skills panel.
  skills: {
    list: () => ipcRenderer.invoke('skills:list'),
    create: (s) => ipcRenderer.invoke('skills:create', s),
    importFolder: () => ipcRenderer.invoke('skills:import'),
    remove: (name) => ipcRenderer.invoke('skills:remove', name),
    setOn: (name, on) => ipcRenderer.invoke('skills:setOn', name, on),
    useFolder: (on) => ipcRenderer.invoke('skills:useFolder', on),
  },
  trustFolder: () => ipcRenderer.invoke('folder:trust'),
  turnChanges: (sid, turns) => ipcRenderer.invoke('checkpoints:changes', sid, turns),
  previewCheckpoint: (sid, messageID) => ipcRenderer.invoke('checkpoints:preview', sid, messageID),
  me: () => ipcRenderer.invoke('gateway:me'),
  setOpen: (on) => ipcRenderer.invoke('gateway:setOpen', on),
  sysinfo: () => ipcRenderer.invoke('sys:info'),
  onEvent: (fn) => ipcRenderer.on('engine:event', (_e, ev) => fn(ev)),
  onStatus: (fn) => ipcRenderer.on('engine:status', (_e, s) => fn(s)),
  remoteState: () => ipcRenderer.invoke('remote:state'),
  onRemote: (fn) => ipcRenderer.on('remote:state', (_e, s) => fn(s)),
  // The computer switcher: drive another computer of the account through exyle.ai (main/remote-control.js).
  remoteDevices: () => ipcRenderer.invoke('remote:devices'),
  remoteSelect: (id) => ipcRenderer.invoke('remote:select', id || null),
  onRemoteTarget: (fn) => ipcRenderer.on('remote:target', (_e, t) => fn(t)),
  signIn: () => ipcRenderer.invoke('auth:start'),
  cancelSignIn: () => ipcRenderer.invoke('auth:cancel'),
  signOut: () => ipcRenderer.invoke('auth:signout'),
  onSignedIn: (fn) => ipcRenderer.on('auth:done', (_e, r) => fn(r)),
  pickFiles: () => ipcRenderer.invoke('files:pick'),
  pasteImage: (bytes, mime) => ipcRenderer.invoke('files:paste', { bytes, mime }),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),
  // The Daylight theme asks for dark window buttons on Windows (appearance.js).
  setTitleBarTheme: (light) => ipcRenderer.send('window:light-chrome', light === true),
  // Updates (src/main/updater.js).
  update: {
    get: () => ipcRenderer.invoke('update:get'),
    check: () => ipcRenderer.invoke('update:check'),
    download: () => ipcRenderer.invoke('update:download'),
    install: () => ipcRenderer.invoke('update:install'),
    later: () => ipcRenderer.invoke('update:later'),
    dismiss: () => ipcRenderer.invoke('update:dismiss'),
    // The window's work, kept for an update restart (app.js updateSnapshot), and what the last restart left.
    remember: (snapshot) => ipcRenderer.invoke('update:remember', snapshot),
    resume: () => ipcRenderer.invoke('update:resume'),
    onState: (fn) => ipcRenderer.on('update:state', (_e, s) => fn(s)),
  },
  // Terminals (main/terminal.js): the engine's own shells, in the drawer (renderer/terminal.js).
  term: {
    shells: () => ipcRenderer.invoke('term:shells'),
    create: (o) => ipcRenderer.invoke('term:create', o),
    write: (id, data) => ipcRenderer.send('term:write', id, data),
    resize: (id, cols, rows) => ipcRenderer.send('term:resize', id, cols, rows),
    close: (id) => ipcRenderer.invoke('term:close', id),
    list: () => ipcRenderer.invoke('term:list'),
    paste: () => ipcRenderer.invoke('term:paste'),
    openSystem: (cwd) => ipcRenderer.invoke('term:open-system', cwd),
    onData: (fn) => ipcRenderer.on('term:data', (_e, batch) => fn(batch)),
    onExit: (fn) => ipcRenderer.on('term:exit', (_e, ev) => fn(ev)),
  },
  testShot: (name) => ipcRenderer.invoke('test:shot', name),
  testClipboard: () => ipcRenderer.invoke('test:clipboard'),
  // Dictation (main/dictation.js): speech into the message box, turned into text on this computer.
  dictation: {
    status: () => ipcRenderer.invoke('dictation:status'),
    install: () => ipcRenderer.invoke('dictation:install'),
    cancel: () => ipcRenderer.invoke('dictation:cancel'),
    remove: () => ipcRenderer.invoke('dictation:remove'),
    warm: () => ipcRenderer.invoke('dictation:warm'),
    transcribe: (audio, language) => ipcRenderer.invoke('dictation:transcribe', audio, language),
    onProgress: (fn) => ipcRenderer.on('dictation:progress', (_e, p) => fn(p)),
  },
  // Pictures and video the media tools made (main/media-ipc.js), by file name.
  mediaSave: (name) => ipcRenderer.invoke('media:save', name),
  mediaOpen: (name) => ipcRenderer.invoke('media:open', name),
  mediaShow: (name) => ipcRenderer.invoke('media:show', name),
  // Voice: the main process holds the key and the voice service's socket; the window sends and hears through it.
  voiceConsent: () => ipcRenderer.invoke('voice:consent'),
  voiceStart: () => ipcRenderer.invoke('voice:start'),
  voiceSend: (text) => ipcRenderer.invoke('voice:send', text),
  voiceClose: () => ipcRenderer.invoke('voice:close'),
  voiceEnd: () => ipcRenderer.invoke('voice:end'),
  voiceTool: (name, params) => ipcRenderer.invoke('voice:tool', name, params),
  onVoiceSocket: (fn) => ipcRenderer.on('voice:socket', (_e, ev) => fn(ev)),
  // What was said in calls, kept with each chat (main/voice-log.js): a chat's turns, and one turn added or changed.
  voiceLog: (sid) => ipcRenderer.invoke('voice:log', sid),
  voiceLogPut: (sid, turn) => ipcRenderer.invoke('voice:log:put', sid, turn),
  testVoice: () => ipcRenderer.invoke('test:voice'),
  // Settings > Connectors (main/connectors.js): the person's own MCP servers.
  connectors: {
    list: () => ipcRenderer.invoke('connectors:list'),
    add: (o) => ipcRenderer.invoke('connectors:add', o),
    setOn: (id, on) => ipcRenderer.invoke('connectors:setOn', id, on),
    remove: (id) => ipcRenderer.invoke('connectors:remove', id),
    describe: (on) => ipcRenderer.invoke('connectors:describe', on),
    find: () => ipcRenderer.invoke('connectors:find'),
    import: (key) => ipcRenderer.invoke('connectors:import', key),
  },
  // Settings > General (main/desk-extras.js): notices while Exyle is not in front, and the Quick Ask key.
  notify: (o) => ipcRenderer.invoke('notify:show', o),
  onNotifyOpen: (fn) => ipcRenderer.on('notify:open', (_e, sid) => fn(sid)),
  quickAsk: () => ipcRenderer.invoke('quickask:apply'),
  onQuickAsk: (fn) => ipcRenderer.on('quick-ask', () => fn()),
  // Linked accounts: the person's own Claude Code / Codex sign-ins (main/linked). exyle never sees their credentials.
  linked: {
    list: () => ipcRenderer.invoke('linked:list'),
    check: (id) => ipcRenderer.invoke('linked:check', id),
    add: (o) => ipcRenderer.invoke('linked:add', o),
    rename: (id, name) => ipcRenderer.invoke('linked:rename', id, name),
    remove: (id) => ipcRenderer.invoke('linked:remove', id),
    signIn: (id) => ipcRenderer.invoke('linked:signin', id),
    install: (vendor) => ipcRenderer.invoke('linked:install', vendor),
    detect: () => ipcRenderer.invoke('linked:detect'),
    use: (key, file) => ipcRenderer.invoke('linked:use', key, file),
    onChanged: (fn) => ipcRenderer.on('linked:changed', (_e, v) => fn(v)),
  },
  // Swarm mode (main/swarm.js, swarm-ipc.js): one task split across several agents; snapshots come with onUpdate.
  swarm: {
    start: (o) => ipcRenderer.invoke('swarm:start', o),
    approve: (id) => ipcRenderer.invoke('swarm:approve', id),
    cancel: (id) => ipcRenderer.invoke('swarm:cancel', id),
    stop: (id) => ipcRenderer.invoke('swarm:stop', id),
    resume: (id) => ipcRenderer.invoke('swarm:resume', id),
    stopAgent: (id, agentId) => ipcRenderer.invoke('swarm:stopAgent', id, agentId),
    tell: (id, agentId, text) => ipcRenderer.invoke('swarm:tell', id, String(agentId || ''), String(text || '')),
    retry: (id, agentId) => ipcRenderer.invoke('swarm:retry', id, agentId),
    detail: (id, agentId, item) => ipcRenderer.invoke('swarm:detail', id, agentId, item),
    answer: (id, permissionId, reply) => ipcRenderer.invoke('swarm:answer', id, permissionId, reply),
    allowCommands: (id, on) => ipcRenderer.invoke('swarm:allowCommands', id, on === true),
    get: (id) => ipcRenderer.invoke('swarm:get', id),
    list: (sessionId) => ipcRenderer.invoke('swarm:list', sessionId || ''),
    onUpdate: (fn) => {
      const listener = (_e, u) => fn(u);
      ipcRenderer.on('swarm:update', listener);
      return () => ipcRenderer.removeListener('swarm:update', listener);
    },
  },
});
