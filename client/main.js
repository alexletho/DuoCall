const { app, BrowserWindow, ipcMain, desktopCapturer, session, systemPreferences } = require('electron');
const path = require('path');

// Linux/Wayland: capture screens & windows through PipeWire + xdg-desktop-portal.
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('enable-features', 'WebRTCPipeWireCapturer');
}

let win;
let sourceCache = new Map();   // id -> DesktopCapturerSource
let pendingSourceId = null;    // source picked in our UI, consumed by getDisplayMedia

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 720,
    minHeight: 480,
    backgroundColor: '#111214',
    title: 'DuoCall',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false, // keep encoding at full fps when window is hidden
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
}

app.whenReady().then(async () => {
  if (process.platform === 'darwin') {
    try {
      await systemPreferences.askForMediaAccess('microphone');
      await systemPreferences.askForMediaAccess('camera');
    } catch {}
  }

  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(['media', 'display-capture', 'fullscreen'].includes(permission));
  });
  ses.setPermissionCheckHandler((_wc, permission) =>
    ['media', 'display-capture', 'fullscreen'].includes(permission));

  // getDisplayMedia() in the renderer lands here; we hand over the source the user picked.
  ses.setDisplayMediaRequestHandler((_request, callback) => {
    const src = pendingSourceId && sourceCache.get(pendingSourceId);
    pendingSourceId = null;
    if (src) callback({ video: src });
    else callback({}); // nothing picked -> deny
  });

  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => app.quit());

ipcMain.handle('get-sources', async () => {
  // On Wayland this opens the system portal dialog and returns the one chosen source.
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 320, height: 180 },
    fetchWindowIcons: false,
  });
  sourceCache = new Map(sources.map((s) => [s.id, s]));
  return sources.map((s) => ({
    id: s.id,
    name: s.name,
    kind: s.id.startsWith('screen') ? 'screen' : 'window',
    thumbnail: s.thumbnail.isEmpty() ? null : s.thumbnail.toDataURL(),
  }));
});

ipcMain.handle('select-source', (_e, id) => {
  pendingSourceId = sourceCache.has(id) ? id : null;
  return !!pendingSourceId;
});
