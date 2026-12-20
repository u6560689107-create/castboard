'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('cb', {
  info: () => ipcRenderer.invoke('info'),
  setPrefs: (p) => ipcRenderer.invoke('set-prefs', p),
  mode: (m) => ipcRenderer.invoke('mode', m),
  lims: () => ipcRenderer.invoke('lims'),
  localServer: () => ipcRenderer.invoke('local-server'),
  onLims: (fn) => ipcRenderer.on('lims', (_e, l) => fn(l)),
  watch: (lim, pin) => ipcRenderer.invoke('watch', lim, pin),
  screens: () => ipcRenderer.invoke('screens'),
  setCapture: (c) => ipcRenderer.invoke('set-capture', c),
  awake: (on) => ipcRenderer.invoke('awake', on),
  permissions: () => ipcRenderer.invoke('permissions'),
  openSettings: (what) => ipcRenderer.invoke('open-settings', what),
  input: (ev) => ipcRenderer.send('input', ev),
  releaseAll: () => ipcRenderer.send('release-all')
});
