'use strict';
// The hidden dictation window's bridge (main/dictation.js): requests in, answers out. Nothing else.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dictationHost', {
  onRequest: (fn) => ipcRenderer.on('dictation:request', (_e, req) => fn(req)),
  reply: (msg) => ipcRenderer.send('dictation:reply', msg),
});
