const { app, BrowserWindow, ipcMain, desktopCapturer, session, systemPreferences, clipboard, shell, screen, utilityProcess } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { createSignalingServer } = require('./signaling');
const { mapPort } = require('./upnp');
const { PipeWireShare } = require('./pipewire-share');

// App-level settings that must be known before Chromium starts (userData/config.json).
// Tests run the app with their own data folder, so they never touch your real history.
if (process.env.DUOCALL_USER_DATA) app.setPath('userData', path.resolve(process.env.DUOCALL_USER_DATA));
const configFile = path.join(app.getPath('userData'), 'config.json');
function readConfig() {
  try { return JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { return {}; }
}
function writeConfig(patch) {
  const next = { ...readConfig(), ...patch };
  try { fs.mkdirSync(path.dirname(configFile), { recursive: true }); fs.writeFileSync(configFile, JSON.stringify(next, null, 2)); } catch {}
  return next;
}
const config = readConfig();

if (process.platform === 'darwin') {
  // System audio for screen sharing: CoreAudio taps (macOS 14.2+), ScreenCaptureKit fallback (13+).
  app.commandLine.appendSwitch('enable-features',
    'MacCatapLoopbackAudioForScreenShare,MacLoopbackAudioForScreenShare,MacSckSystemAudioLoopbackOverride');
}
if (process.platform === 'linux') {
  // Linux/Wayland: capture screens & windows through PipeWire + xdg-desktop-portal.
  const features = ['WebRTCPipeWireCapturer'];
  if (config.hwVideo) {
    // Opt-in (Advanced): encode/decode video on the GPU via VA-API. Chromium falls back to
    // software if the driver can't do it; the stats overlay shows which encoder is in use.
    features.push('AcceleratedVideoEncoder', 'VaapiVideoEncoder', 'AcceleratedVideoDecodeLinuxGL', 'VaapiVideoDecodeLinuxGL');
    app.commandLine.appendSwitch('ignore-gpu-blocklist');
  }
  app.commandLine.appendSwitch('enable-features', features.join(','));
  // Electron 36 may pick GTK 4 while system libs (input methods, appindicator) load GTK 3,
  // which aborts with "GTK 2/3 symbols detected" (seen on Linux Mint). Force GTK 3.
  app.commandLine.appendSwitch('gtk-version', '3');
}

let win;
let sourceCache = new Map();   // id -> DesktopCapturerSource
let pendingSourceId = null;    // source picked in our UI, consumed by getDisplayMedia
let pendingAudio = false;      // also capture system audio

// Restore the last window size/position if it is still on a connected display.
function savedBounds() {
  const b = config.bounds;
  if (!b || !(b.width > 200) || !(b.height > 200)) return { width: 1280, height: 800 };
  const visible = screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return b.x < a.x + a.width - 80 && b.x + b.width > a.x + 80 && b.y < a.y + a.height - 80 && b.y + b.height > a.y;
  });
  return visible ? b : { width: b.width, height: b.height };
}

function createWindow() {
  win = new BrowserWindow({
    ...savedBounds(),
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
      spellcheck: false,           // no dictionary downloads / extra memory
    },
  });
  if (config.maximized) win.maximize();
  let boundsTimer = null;
  const rememberBounds = () => {
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      const maximized = win.isMaximized();
      writeConfig(maximized ? { maximized } : { maximized, bounds: win.getBounds() });
    }, 500);
  };
  win.on('resize', rememberBounds);
  win.on('move', rememberBounds);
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
  stopGlobalPtt();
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
// Settings → About: the third-party licenses (shipped in Resources/licenses).
ipcMain.handle('open-licenses', () =>
  shell.openPath(app.isPackaged ? path.join(process.resourcesPath, 'licenses') : path.join(__dirname, 'licenses')));

// Small durable key/value store (settings, avatar, avatar cache, file index): one JSON file per
// key, written atomically right away. localStorage alone is flushed lazily and loses recent
// changes if the app crashes or the machine powers off.
const storeDir = () => path.join(app.getPath('userData'), 'store');
const storeKey = (k) => /^[\w-]{1,40}$/.test(String(k));
ipcMain.on('store-get-sync', (e, key) => {
  // NB: the reply is sent on the first assignment to returnValue — assign exactly once.
  let value = null;
  if (storeKey(key)) {
    try { value = fs.readFileSync(path.join(storeDir(), key + '.json'), 'utf8'); } catch {}
  }
  e.returnValue = value;
});
ipcMain.handle('store-set', (_e, key, json) => {
  if (!storeKey(key) || typeof json !== 'string' || json.length > 2_000_000) return false;
  fs.mkdirSync(storeDir(), { recursive: true });
  const file = path.join(storeDir(), key + '.json');
  fs.writeFileSync(file + '.tmp', json);
  fs.renameSync(file + '.tmp', file);
  return true;
});

ipcMain.handle('config-get', () => ({ ...readConfig(), platform: process.platform }));
ipcMain.handle('config-set', (_e, patch) => {
  const allowed = {};
  if (patch && typeof patch.hwVideo === 'boolean') allowed.hwVideo = patch.hwVideo;
  return writeConfig(allowed);
});

// Unread chat messages: badge on the dock/taskbar icon + window title.
ipcMain.handle('set-unread', (_e, n) => {
  n = Math.max(0, Math.min(999, Number(n) || 0));
  try { app.setBadgeCount(n); } catch {}
  if (win && !win.isDestroyed()) win.setTitle(n ? `(${n}) DuoCall` : 'DuoCall');
});
ipcMain.handle('focus-window', () => { if (win && !win.isDestroyed()) { win.show(); win.focus(); } });

// ---------------------------------------------------------------- chat attachments
// Received files go to <userData>/attachments/<message id>/<name>. Files you send are read
// from where you picked them. The renderer streams chunks in/out through these handlers.
const ATT_MAX = 200 * 1024 * 1024;
const attDir = () => path.join(app.getPath('userData'), 'attachments');
const writing = new Map(); // id -> { fd, file, size }
const safeId = (id) => /^[\w-]{8,64}$/.test(String(id));
// Which files the renderer may read/open: anything inside the attachments folder, plus files
// the user picked to send. Picked paths are registered by the preload straight from the File
// object (webUtils.getPathForFile), so a compromised page can't make up arbitrary paths.
const allowedFile = () => path.join(app.getPath('userData'), 'allowed-files.json');
let allowed = null;
function allowedSet() {
  if (!allowed) {
    try { allowed = new Set(JSON.parse(fs.readFileSync(allowedFile(), 'utf8'))); } catch { allowed = new Set(); }
  }
  return allowed;
}
function realOrNull(p) { try { return fs.realpathSync(String(p)); } catch { return null; } }
function mayAccess(file) {
  const real = realOrNull(file);
  if (!real) return null;
  const root = realOrNull(attDir());
  if (root && real.startsWith(root + path.sep)) return real;
  return allowedSet().has(real) ? real : null;
}
ipcMain.handle('att-register', (_e, file) => {
  const real = realOrNull(file);
  if (!real || !fs.statSync(real).isFile()) return null;
  const set = allowedSet();
  set.delete(real);
  set.add(real);
  const list = [...set].slice(-5000);
  allowed = new Set(list);
  try { fs.writeFileSync(allowedFile(), JSON.stringify(list)); } catch {}
  return real;
});

// macOS: mark received files as downloaded, so Gatekeeper checks them when opened (like browsers do).
function quarantine(file) {
  if (process.platform !== 'darwin') return;
  const value = `0081;${Math.floor(Date.now() / 1000).toString(16)};DuoCall;`;
  require('child_process').execFile('xattr', ['-w', 'com.apple.quarantine', value, file], () => {});
}

const safeName = (name) => (String(name).replace(/[\/\\:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '').slice(0, 160) || 'file');

ipcMain.handle('att-begin', (_e, id, name) => {
  if (!safeId(id)) throw new Error('bad id');
  const dir = path.join(attDir(), id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, safeName(name));
  const old = writing.get(id);
  if (old) { try { fs.closeSync(old.fd); } catch {} }
  writing.set(id, { fd: fs.openSync(file, 'w'), file, size: 0 });
  return file;
});
ipcMain.handle('att-write', (_e, id, chunk) => {
  const w = writing.get(id);
  if (!w) throw new Error('not open');
  const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (w.size + buf.length > ATT_MAX) throw new Error('too big');
  fs.writeSync(w.fd, buf);
  w.size += buf.length;
  return w.size;
});
ipcMain.handle('att-end', (_e, id) => {
  const w = writing.get(id);
  if (!w) throw new Error('not open');
  fs.closeSync(w.fd);
  writing.delete(id);
  quarantine(w.file);
  return w.file;
});
ipcMain.handle('att-abort', (_e, id) => {
  const w = writing.get(id);
  writing.delete(id);
  if (w) {
    try { fs.closeSync(w.fd); } catch {}
    try { fs.rmSync(path.dirname(w.file), { recursive: true, force: true }); } catch {}
  }
});
ipcMain.handle('att-save', (_e, id, name, data) => { // small things like pasted screenshots
  if (!safeId(id)) throw new Error('bad id');
  const dir = path.join(attDir(), id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, safeName(name));
  fs.writeFileSync(file, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  return file;
});
ipcMain.handle('att-info', (_e, file) => {
  const real = mayAccess(file);
  if (!real) return { exists: false, size: 0 };
  try { const s = fs.statSync(real); return { exists: s.isFile(), size: s.size }; } catch { return { exists: false, size: 0 }; }
});
ipcMain.handle('att-read', async (_e, file, offset, length) => {
  const real = mayAccess(file);
  if (!real) throw new Error('not allowed');
  const fh = await fs.promises.open(real, 'r');
  try {
    const buf = Buffer.alloc(Math.min(length, 4 * 1024 * 1024));
    const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
});
ipcMain.handle('att-open', (_e, file) => {
  const real = mayAccess(file);
  return real ? shell.openPath(real) : 'not allowed';
});
ipcMain.handle('att-show', (_e, file) => {
  const real = mayAccess(file);
  if (real) shell.showItemInFolder(real);
});
// A message with a file was deleted: remove our copy — only copies inside the attachments
// folder, never the original file someone picked to send.
ipcMain.handle('att-delete', (_e, id) => {
  if (!safeId(id) || writing.has(id)) return false;
  fs.rmSync(path.join(attDir(), id), { recursive: true, force: true });
  return true;
});
// ---------------------------------------------------------------- global push to talk
// Only while in a call and only when switched on: a helper process (ptt-hook.js) watches the
// push-to-talk key in every app. When DuoCall itself is in front, the page handles the key
// (so typing a space in the chat doesn't open the mic).
let ptt = null; // { proc, down }
function stopGlobalPtt() {
  if (!ptt) return;
  const p = ptt;
  ptt = null;
  try { p.proc.kill(); } catch {}
  if (p.down && win && !win.isDestroyed()) win.webContents.send('ptt-global', false);
}
ipcMain.handle('ptt-global', async (_e, code) => {
  if (!code) { stopGlobalPtt(); return { ok: true }; }
  if (process.platform === 'darwin' && !systemPreferences.isTrustedAccessibilityClient(false)) {
    systemPreferences.isTrustedAccessibilityClient(true); // shows macOS's "allow in Accessibility" prompt
    return { ok: false, reason: 'mac-permission' };
  }
  if (process.platform === 'linux' && !process.env.DISPLAY) return { ok: false, reason: 'no-x11' };
  if (!ptt) {
    const proc = utilityProcess.fork(path.join(__dirname, 'ptt-hook.js'), [], { serviceName: 'DuoCall push to talk' });
    const p = { proc, down: false };
    ptt = p;
    const ready = await new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), 4000);
      proc.on('message', (m) => {
        if (m?.type === 'ready') { clearTimeout(t); resolve(true); }
        if (ptt !== p || !win || win.isDestroyed()) return;
        if (m?.type === 'down' && !win.isFocused()) { p.down = true; win.webContents.send('ptt-global', true); }
        if (m?.type === 'up' && p.down) { p.down = false; win.webContents.send('ptt-global', false); }
      });
      proc.once('exit', () => { clearTimeout(t); resolve(false); if (ptt === p) stopGlobalPtt(); });
    });
    if (!ready) { stopGlobalPtt(); return { ok: false, reason: 'unavailable' }; }
  }
  ptt.proc.postMessage({ type: 'key', code });
  return { ok: true, wayland: process.env.XDG_SESSION_TYPE === 'wayland' };
});

// Connection details (I): CPU and memory of every DuoCall process. CPU is "% of one core since the
// last call" (like Activity Monitor), memory is the working set.
ipcMain.handle('app-metrics', () => {
  let cpu = 0, mem = 0, fair = 0, fairOk = process.platform === 'linux';
  const parts = {};
  for (const m of app.getAppMetrics()) {
    // Linux: PSS splits memory shared between processes fairly (the plain sum counts it twice)
    if (fairOk) {
      try { fair += Number(/Pss:\s+(\d+)/.exec(fs.readFileSync(`/proc/${m.pid}/smaps_rollup`, 'utf8'))[1]); } catch { fairOk = false; }
    }
    const kind = m.type === 'Browser' ? 'app' : m.type === 'Tab' || m.type === 'Renderer' ? 'page' : m.type === 'GPU' ? 'GPU'
      : /audio/i.test(m.serviceName || '') ? 'audio' : /network/i.test(m.serviceName || '') ? 'network'
      : /video capture/i.test(m.serviceName || '') ? 'capture' : 'other';
    cpu += m.cpu.percentCPUUsage;
    mem += m.memory.workingSetSize;
    parts[kind] = (parts[kind] || 0) + m.cpu.percentCPUUsage;
  }
  return { cpu, memMB: (fairOk ? fair : mem) / 1024, memExact: fairOk, cores: os.cpus().length, parts };
});

// Settings → Storage: how much the received files take, and a button to open the folder.
ipcMain.handle('att-usage', () => {
  let total = 0;
  try {
    for (const d of fs.readdirSync(attDir(), { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      for (const f of fs.readdirSync(path.join(attDir(), d.name))) {
        try { total += fs.statSync(path.join(attDir(), d.name, f)).size; } catch {}
      }
    }
  } catch {}
  return total;
});
ipcMain.handle('att-open-folder', () => {
  fs.mkdirSync(attDir(), { recursive: true });
  return shell.openPath(attDir());
});
// Keep the attachments folder under `limit` bytes (0 = no limit): oldest files go first.
// Returns the message ids whose files were removed.
ipcMain.handle('att-enforce', (_e, limit, keepId) => {
  limit = Number(limit) || 0;
  if (!limit) return [];
  let entries = [];
  try { entries = fs.readdirSync(attDir(), { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return []; }
  const items = [];
  let total = 0;
  for (const d of entries) {
    const dir = path.join(attDir(), d.name);
    let size = 0, t = 0;
    try {
      for (const f of fs.readdirSync(dir)) { const s = fs.statSync(path.join(dir, f)); size += s.size; t = Math.max(t, s.mtimeMs); }
    } catch {}
    total += size;
    if (d.name !== keepId && !writing.has(d.name)) items.push({ id: d.name, dir, size, t });
  }
  items.sort((a, b) => a.t - b.t);
  const removed = [];
  for (const it of items) {
    if (total <= limit) break;
    try { fs.rmSync(it.dir, { recursive: true, force: true }); total -= it.size; removed.push(it.id); } catch {}
  }
  return removed;
});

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

// Chat history is an append-only log (one JSON message per line; a later line with the same
// id replaces the earlier one). A new message or reaction appends a line instead of rewriting
// the whole history (with all picture previews) every time. The log is compacted on load.
// Before 1.0.3 the history was one JSON array in chat-history.json — read once, then replaced.
const chatLog = () => path.join(app.getPath('userData'), 'chat-log.jsonl');
const legacyChatFile = () => path.join(app.getPath('userData'), 'chat-history.json');
function writeChatLog(list) {
  const tmp = chatLog() + '.tmp';
  fs.writeFileSync(tmp, list.map((m) => JSON.stringify(m) + '\n').join(''));
  fs.renameSync(tmp, chatLog());
}
ipcMain.handle('chat-load', () => {
  let text = null;
  try { text = fs.readFileSync(chatLog(), 'utf8'); } catch {}
  if (text == null) {
    try { return JSON.parse(fs.readFileSync(legacyChatFile(), 'utf8')); } catch { return null; }
  }
  const byId = new Map();
  let lines = 0;
  for (const line of text.split('\n')) {
    if (!line) continue;
    lines++;
    try { const m = JSON.parse(line); if (m && typeof m.id === 'string') { byId.delete(m.id); byId.set(m.id, m); } } catch {}
  }
  const list = [...byId.values()];
  if (lines > list.length * 1.3 + 50) { try { writeChatLog(list); } catch {} } // compact
  return list;
});
ipcMain.handle('chat-save', (_e, list) => { // full rewrite: after deletes, pruning, migration
  if (!Array.isArray(list)) return false;
  writeChatLog(list);
  try { fs.rmSync(legacyChatFile(), { force: true }); } catch {}
  return true;
});
ipcMain.handle('chat-append', (_e, list) => {
  if (!Array.isArray(list) || !list.length) return false;
  fs.appendFileSync(chatLog(), list.map((m) => JSON.stringify(m) + '\n').join(''));
  return true;
});
