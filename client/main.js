const { app, BrowserWindow, ipcMain, desktopCapturer, session, systemPreferences, clipboard, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { createSignalingServer } = require('./signaling');
const { mapPort } = require('./upnp');
const { PipeWireShare } = require('./pipewire-share');

// Linux/Wayland: capture screens & windows through PipeWire + xdg-desktop-portal.
if (process.platform === 'darwin') {
  // System audio for screen sharing: CoreAudio taps (macOS 14.2+), ScreenCaptureKit fallback (13+).
  app.commandLine.appendSwitch('enable-features',
    'MacCatapLoopbackAudioForScreenShare,MacLoopbackAudioForScreenShare,MacSckSystemAudioLoopbackOverride');
}
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('enable-features', 'WebRTCPipeWireCapturer');
  // Electron 36 may pick GTK 4 while system libs (input methods, appindicator) load GTK 3,
  // which aborts with "GTK 2/3 symbols detected" (seen on Linux Mint). Force GTK 3.
  app.commandLine.appendSwitch('gtk-version', '3');
}

let win;
let sourceCache = new Map();   // id -> DesktopCapturerSource
let pendingSourceId = null;    // source picked in our UI, consumed by getDisplayMedia
let pendingAudio = false;      // also capture system audio

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 720,
    minHeight: 480,
    backgroundColor: '#111214',
    title: 'DuoCall',
    icon: path.join(__dirname, 'build', 'icon.png'), // Linux taskbar / AppImage window icon
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false, // keep encoding at full fps when window is hidden
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  // Links from chat open in the normal browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) {
      e.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });
}

app.whenReady().then(async () => {
  if (process.platform === 'darwin') {
    try {
      await systemPreferences.askForMediaAccess('microphone');
      await systemPreferences.askForMediaAccess('camera');
    } catch {}
  }

  const ses = session.defaultSession;
  const allowed = ['media', 'display-capture', 'fullscreen', 'notifications'];
  ses.setPermissionRequestHandler((_wc, permission, cb) => cb(allowed.includes(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => allowed.includes(permission));

  // getDisplayMedia() in the renderer lands here; we hand over the source the user picked.
  ses.setDisplayMediaRequestHandler((request, callback) => {
    const src = pendingSourceId && sourceCache.get(pendingSourceId);
    const audio = pendingAudio && request.audioRequested;
    pendingSourceId = null;
    pendingAudio = false;
    if (!src) return callback({}); // nothing picked -> deny
    // 'loopback' = system audio (macOS 14.2+ via CoreAudio tap, Linux via PulseAudio/PipeWire monitor).
    callback(audio ? { video: src, audio: 'loopback' } : { video: src });
  });

  if (process.platform === 'linux') PipeWireShare.removeLeftovers(); // after a crash
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', (e) => {
  if (!hosting && !pwShare) return;
  e.preventDefault();
  Promise.all([stopHosting(), stopPwShare()]).finally(() => app.quit());
});

// ---------------------------------------------------------------- Linux: share sound without DuoCall
let pwShare = null;

// DuoCall's own playback comes from Chromium's audio-service process: match any of our pids.
function isOwnStream(props) {
  const pids = new Set(app.getAppMetrics().map((m) => String(m.pid)));
  pids.add(String(process.pid));
  return pids.has(String(props['application.process.id'])) || props['application.name'] === app.getName();
}

async function stopPwShare() {
  const s = pwShare;
  pwShare = null;
  if (s) await s.stop();
}

ipcMain.handle('pw-share-start', async () => {
  await stopPwShare();
  if (!(await PipeWireShare.available())) return { ok: false, reason: 'no-pipewire' };
  const s = new PipeWireShare({ isOwnStream, log: (...a) => console.warn(...a) });
  try {
    const { label } = await s.start();
    pwShare = s;
    return { ok: true, label };
  } catch (e) {
    await s.stop().catch(() => {});
    return { ok: false, reason: e.stderr || e.message };
  }
});
ipcMain.handle('pw-share-stop', () => stopPwShare());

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
  if (!server) throw lastErr || new Error("couldn't open a port");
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
      upnp.reason = m.externalIp ? 'your ISP uses CGNAT (no public IP)' : "the router didn't report its public IP";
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
  // Screens and windows are fetched separately: in Electron 43 a slow/failed window enumeration
  // can make a combined request drop the screens too, leaving the picker empty.
  const opts = { thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: false };
  const get = (type) => desktopCapturer.getSources({ ...opts, types: [type] }).catch((e) => {
    console.warn('getSources', type, e);
    return [];
  });
  const [screens, windows] = await Promise.all([get('screen'), get('window')]);
  const seen = new Set();
  if (win) seen.add(win.getMediaSourceId()); // don't offer to share DuoCall itself
  const sources = [...screens, ...windows].filter((s) => !seen.has(s.id) && seen.add(s.id));
  sourceCache = new Map(sources.map((s) => [s.id, s]));
  return sources.map((s) => ({
    id: s.id,
    name: s.name,
    kind: s.id.startsWith('screen') ? 'screen' : 'window',
    thumbnail: s.thumbnail.isEmpty() ? null : s.thumbnail.toDataURL(),
  }));
});

ipcMain.handle('select-source', (_e, id, withAudio) => {
  pendingSourceId = sourceCache.has(id) ? id : null;
  pendingAudio = !!withAudio;
  return !!pendingSourceId;
});

ipcMain.handle('version', () => app.getVersion());

// Noise suppression models (wasm) — fetch() can't read file:// URLs, so the renderer asks here.
ipcMain.handle('read-asset', (_e, name) => {
  if (!/^ns\/[\w.-]+\.wasm$/.test(String(name))) throw new Error('not allowed');
  return fs.readFileSync(path.join(__dirname, 'src', name));
});

// macOS screen recording permission: 'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown'
ipcMain.handle('screen-access', () =>
  process.platform === 'darwin' ? systemPreferences.getMediaAccessStatus('screen') : 'granted');
ipcMain.handle('open-screen-settings', () =>
  shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'));
ipcMain.handle('relaunch', () => {
  app.relaunch();
  app.quit(); // before-quit still stops a hosted room and its router port
});

// Chat history lives in a plain file (written atomically) rather than localStorage, which
// Chromium flushes lazily — a crash would lose the latest messages.
const chatFile = () => path.join(app.getPath('userData'), 'chat-history.json');
ipcMain.handle('chat-load', () => {
  try { return JSON.parse(fs.readFileSync(chatFile(), 'utf8')); } catch { return null; }
});
ipcMain.handle('chat-save', (_e, list) => {
  if (!Array.isArray(list)) return false;
  const tmp = chatFile() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list));
  fs.renameSync(tmp, chatFile());
  return true;
});
