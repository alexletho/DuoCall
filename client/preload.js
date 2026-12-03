const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('duocall', {
  platform: process.platform,
  getSources: () => ipcRenderer.invoke('get-sources'),
  selectSource: (id, withAudio) => ipcRenderer.invoke('select-source', id, withAudio),
  version: () => ipcRenderer.invoke('version'),
  openLicenses: () => ipcRenderer.invoke('open-licenses'),
  readAsset: (name) => ipcRenderer.invoke('read-asset', name),
  chatLoad: () => ipcRenderer.invoke('chat-load'),
  chatSave: (list) => ipcRenderer.invoke('chat-save', list),
  chatAppend: (list) => ipcRenderer.invoke('chat-append', list),
  screenAccess: () => ipcRenderer.invoke('screen-access'),
  openScreenSettings: () => ipcRenderer.invoke('open-screen-settings'),
  relaunch: () => ipcRenderer.invoke('relaunch'),
  pwShareStart: () => ipcRenderer.invoke('pw-share-start'),
  pwShareStop: () => ipcRenderer.invoke('pw-share-stop'),
  hostStart: () => ipcRenderer.invoke('host-start'),
  hostStop: () => ipcRenderer.invoke('host-stop'),
  copy: (text) => ipcRenderer.invoke('copy', text),
  storeGet: (key) => ipcRenderer.sendSync('store-get-sync', key), // JSON string or null
  storeSet: (key, json) => ipcRenderer.invoke('store-set', key, json),
  configGet: () => ipcRenderer.invoke('config-get'),
  configSet: (patch) => ipcRenderer.invoke('config-set', patch),
  setUnread: (n) => ipcRenderer.invoke('set-unread', n),
  focusWindow: () => ipcRenderer.invoke('focus-window'),
  // attachments
  // Only real user-provided File objects have a path; it is registered as readable for sending.
  registerFile: async (file) => {
    let p = null;
    try { p = webUtils.getPathForFile(file) || null; } catch {}
    return p ? ipcRenderer.invoke('att-register', p) : null;
  },
  attBegin: (id, name) => ipcRenderer.invoke('att-begin', id, name),
  attWrite: (id, chunk) => ipcRenderer.invoke('att-write', id, chunk),
  attEnd: (id) => ipcRenderer.invoke('att-end', id),
  attAbort: (id) => ipcRenderer.invoke('att-abort', id),
  attSave: (id, name, data) => ipcRenderer.invoke('att-save', id, name, data),
  attInfo: (file) => ipcRenderer.invoke('att-info', file),
  attRead: (file, offset, length) => ipcRenderer.invoke('att-read', file, offset, length),
  attOpen: (file) => ipcRenderer.invoke('att-open', file),
  attShow: (file) => ipcRenderer.invoke('att-show', file),
  attDelete: (id) => ipcRenderer.invoke('att-delete', id),
  attEnforce: (limit, keepId) => ipcRenderer.invoke('att-enforce', limit, keepId),
  attUsage: () => ipcRenderer.invoke('att-usage'),
  appMetrics: () => ipcRenderer.invoke('app-metrics'),
  attOpenFolder: () => ipcRenderer.invoke('att-open-folder'),
  pttGlobal: (code) => ipcRenderer.invoke('ptt-global', code), // null stops it
  onPttGlobal: (cb) => ipcRenderer.on('ptt-global', (_e, down) => cb(!!down)),
});
