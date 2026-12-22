'use strict';
/** The launch screen's only calls (src/main/launch-update.js). */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('launch', {
  get: () => ipcRenderer.invoke('launch:get'),
  retry: () => ipcRenderer.invoke('launch:retry'),
  open: () => ipcRenderer.invoke('launch:continue'),
  quit: () => ipcRenderer.invoke('launch:quit'),
  onState: (fn) => ipcRenderer.on('launch:state', (_e, s) => fn(s)),
  platform: process.platform,
});
