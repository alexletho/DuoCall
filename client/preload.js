const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('duocall', {
  platform: process.platform,
  getSources: () => ipcRenderer.invoke('get-sources'),
  selectSource: (id, withAudio) => ipcRenderer.invoke('select-source', id, withAudio),
  version: () => ipcRenderer.invoke('version'),
  hostStart: () => ipcRenderer.invoke('host-start'),
  hostStop: () => ipcRenderer.invoke('host-stop'),
  copy: (text) => ipcRenderer.invoke('copy', text),
});
