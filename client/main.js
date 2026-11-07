const { app, BrowserWindow, ipcMain, desktopCapturer, session, systemPreferences, clipboard } = require('electron');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { createSignalingServer } = require('./signaling');
const { mapPort } = require('./upnp');

// Linux/Wayland: capture screens & windows through PipeWire + xdg-desktop-portal.
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('enable-features', 'WebRTCPipeWireCapturer');
  // Electron 36 may pick GTK 4 while system libs (input methods, appindicator) load GTK 3,
  // which aborts with "GTK 2/3 symbols detected" (seen on Linux Mint). Force GTK 3.
  app.commandLine.appendSwitch('gtk-version', '3');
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
app.on('before-quit', (e) => {
  if (!hosting) return;
  e.preventDefault();
  stopHosting().finally(() => app.quit());
});

// ---------------------------------------------------------------- hosting a room
const BASE_PORT = 47800;
let hosting = null; // { server, mapping }

function ipKind(ip) {
  const [a, b] = ip.split('.').map(Number);
  const c = Number(ip.split('.')[2]);
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'lan';
  // documentation / benchmarking ranges (used by some VMs and containers) — not public
  if ((a === 192 && b === 0 && c === 2) || (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) return 'lan';
  if (a === 100 && b >= 64 && b <= 127) return 'vpn'; // Tailscale / CGNAT range
  if (a === 127 || (a === 169 && b === 254) || a === 0) return null;
  return 'internet';
}

function localAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family !== 'IPv4' || i.internal) continue;
      const kind = ipKind(i.address);
      if (!kind) continue;
      // Skip docker/VM bridges — they are never reachable from the other person.
      if (/^(docker|br-|veth|virbr|vmnet|vboxnet|utun)/.test(name) && kind === 'lan') continue;
      out.push({ kind: kind === 'vpn' || /tailscale/i.test(name) ? 'tailscale' : kind, host: i.address });
    }
  }
  return out;
}

async function stopHosting() {
  const h = hosting;
  hosting = null;
  if (!h) return;
  await Promise.all([h.server.close(), h.mapping ? h.mapping.close() : null]);
}

ipcMain.handle('host-start', async () => {
  await stopHosting();
  const password = crypto.randomBytes(12).toString('base64url');
  const room = crypto.randomBytes(6).toString('hex');
  let server, lastErr;
  for (let port = BASE_PORT; port < BASE_PORT + 10 && !server; port++) {
    try { server = await createSignalingServer({ port, password }); } catch (e) { lastErr = e; }
  }
  if (!server) throw lastErr || new Error('не удалось открыть порт');
  hosting = { server, mapping: null };

  const addrs = localAddresses();
  const upnp = { ok: false, reason: '' };
  try {
    const m = await mapPort(server.port);
    if (hosting) hosting.mapping = m; else m.close();
    if (m.externalIp && ipKind(m.externalIp) === 'internet') {
      upnp.ok = true;
      if (!addrs.some((a) => a.host === m.externalIp)) addrs.push({ kind: 'internet', host: m.externalIp });
    } else {
      upnp.reason = m.externalIp ? 'у провайдера CGNAT (серый IP)' : 'роутер не сообщил внешний IP';
    }
  } catch (e) {
    upnp.reason = e.message;
  }
  return { port: server.port, password, room, addrs, upnp };
});

ipcMain.handle('host-stop', () => stopHosting());
ipcMain.handle('copy', (_e, text) => clipboard.writeText(String(text)));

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
