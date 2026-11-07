const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('duocall', {
  platform: process.platform,
  getSources: () => ipcRenderer.invoke('get-sources'),
  selectSource: (id) => ipcRenderer.invoke('select-source', id),
  hostStart: () => ipcRenderer.invoke('host-start'),
  hostStop: () => ipcRenderer.invoke('host-stop'),
  copy: (text) => ipcRenderer.invoke('copy', text),
});
