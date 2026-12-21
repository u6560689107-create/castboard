'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('overlay', { on: (fn) => ipcRenderer.on('ov', (_e, ev) => fn(ev)) });
