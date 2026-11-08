const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('duocall', {
  platform: process.platform,
  getSources: () => ipcRenderer.invoke('get-sources'),
  selectSource: (id, withAudio) => ipcRenderer.invoke('select-source', id, withAudio),
  version: () => ipcRenderer.invoke('version'),
  chatLoad: () => ipcRenderer.invoke('chat-load'),
  screenAccess: () => ipcRenderer.invoke('screen-access'),
  openScreenSettings: () => ipcRenderer.invoke('open-screen-settings'),
  relaunch: () => ipcRenderer.invoke('relaunch'),
  chatSave: (list) => ipcRenderer.invoke('chat-save', list),
  hostStart: () => ipcRenderer.invoke('host-start'),
  hostStop: () => ipcRenderer.invoke('host-stop'),
  copy: (text) => ipcRenderer.invoke('copy', text),
});
