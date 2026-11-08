// Shared helpers for DuoCall's end-to-end tests (see README.md in this folder).
// Browser tests load client/src as a plain web page; app tests launch Electron with a
// throw-away data folder (DUOCALL_USER_DATA), so your real chat history is never touched.
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CLIENT = path.join(ROOT, 'client');
const FIXTURES = path.join(__dirname, 'fixtures');
const PAGE = process.env.DUOCALL_PAGE || 'http://localhost:8091/index.html';
const SIGNAL = process.env.DUOCALL_SIGNAL || 'localhost:8090';

// Playwright: the copy installed for the tests, else a global one.
let pw;
try { pw = require('playwright'); } catch { pw = require(require.resolve('playwright', { paths: [CLIENT, ROOT, '/usr/lib/node_modules'] })); }
const { chromium, _electron } = pw;

const tmpDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `duocall-${name}-`));

// Direct connections only: a system proxy would otherwise get in the way of LAN addresses.
function cleanEnv() {
  const e = { ...process.env };
  for (const k of Object.keys(e)) if (/proxy/i.test(k)) delete e[k];
  return e;
}

const MEDIA_FLAGS = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'];

async function launchBrowser() {
  return chromium.launch({ env: cleanEnv(), args: ['--no-proxy-server', ...MEDIA_FLAGS] });
}

// A browser "person": its own context (= own localStorage / identity).
async function person(browser, name, viewport = { width: 1280, height: 800 }) {
  const ctx = await browser.newContext({ permissions: ['microphone', 'camera'], viewport });
  const p = await ctx.newPage();
  p.name = name;
  p.on('pageerror', (e) => console.log(`[${name}] PAGEERROR ${e}`));
  return p;
}

// DUOCALL_EXE=<packaged binary> tests a built app (e.g. client/dist/linux-unpacked/duocall-bin)
// instead of the source folder.
function electronPath() {
  return process.env.DUOCALL_EXE || require(path.join(CLIENT, 'node_modules', 'electron'));
}
const appDir = () => (process.env.DUOCALL_EXE ? [] : [CLIENT]);

// The real app with its own data folder. Returns { app, win, userData }.
// fakeMedia: fake camera / mic / screen (default). Off = the real screen is captured.
async function launchApp({ userData = tmpDir('app'), env = {}, args = [], fakeMedia = true } = {}) {
  const extra = process.platform === 'linux' ? ['--no-sandbox', '--gtk-version=3'] : [];
  const app = await _electron.launch({
    executablePath: electronPath(),
    args: [...appDir(), ...extra, '--no-proxy-server', ...(fakeMedia ? MEDIA_FLAGS : MEDIA_FLAGS.slice(2)), ...args],
    env: { ...cleanEnv(), DUOCALL_USER_DATA: userData, ...env },
  });
  const win = await app.firstWindow();
  win.on('pageerror', (e) => console.log(`[app] PAGEERROR ${e}`));
  return { app, win, userData };
}

// Raw Electron launch (for tests that relaunch or need the ElectronApplication itself).
function launchElectron({ userData = tmpDir('app'), env = {}, args = [] } = {}) {
  const extra = process.platform === 'linux' ? ['--no-sandbox', '--gtk-version=3'] : [];
  return _electron.launch({
    executablePath: electronPath(),
    args: [...appDir(), ...extra, '--no-proxy-server', ...MEDIA_FLAGS, ...args],
    env: { ...cleanEnv(), ...env, DUOCALL_USER_DATA: userData },
  });
}

// A file of `size` bytes in a temp folder (random content, so transfers can be hash-checked;
// sparse when `sparse` — for files that are only checked for size, never sent).
function makeFile(name, size, sparse = false) {
  const file = path.join(tmpDir('files'), name);
  if (sparse) { fs.writeFileSync(file, ''); fs.truncateSync(file, size); return file; }
  const fd = fs.openSync(file, 'w');
  const chunk = require('crypto').randomBytes(1024 * 1024);
  for (let left = size; left > 0; left -= chunk.length) fs.writeSync(fd, chunk, 0, Math.min(chunk.length, left));
  fs.closeSync(fd);
  return file;
}

// Standalone signaling server (server/server.js) on a port; resolves once it listens.
function startSignaling(port) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [path.join(ROOT, 'server', 'server.js')], { env: { ...process.env, PORT: String(port) } });
    const t = setTimeout(() => reject(new Error('signaling server did not start')), 5000);
    proc.stdout.on('data', (d) => { if (/signaling on/.test(d)) { clearTimeout(t); resolve(proc); } });
    proc.on('exit', () => clearTimeout(t));
  });
}

// ---- in-page helpers
async function joinServer(p, room, { server = SIGNAL, password = '' } = {}) {
  await p.goto(`${PAGE}?server=${server}&room=${room}`);
  await p.fill('#username', p.name);
  await p.click('details summary');
  if (password) await p.fill('#password', password);
  await p.click('#btnJoinServer');
}
async function host(win, name = 'Anya') {
  await win.fill('#username', name);
  await win.click('#btnHost');
  await win.waitForSelector('#call:not(.hidden)');
  return win.evaluate(() => ({ info: window.__duocall.hosting, invite: window.__duocall.invite }));
}
const waitPeers = (p, n, timeout = 20000) => p.waitForFunction((n) => [...window.__duocall.peers.values()]
  .filter((x) => x.clientId && x.dc?.readyState === 'open').length === n, n, { timeout });
const openChat = async (p) => { if (await p.isHidden('#chat')) await p.click('#btnChat'); };
async function say(p, text) {
  await openChat(p);
  await p.fill('#chatInput', text);
  await p.press('#chatInput', 'Enter');
  await p.waitForTimeout(350);
}
const shown = async (p) => { await openChat(p); return p.$$eval('#chatList .msg .msg-body', (b) => b.map((x) => x.textContent)); };
const stored = (p) => p.evaluate(() => window.__duocall.chat.map((m) => m.x));
const idOf = (p, x) => p.evaluate((x) => window.__duocall.chat.find((m) => m.x === x || m.o === x)?.id, x);

// ---- tiny test runner: check() prints, done() exits with the right code
let fails = 0;
function check(label, cond, extra = '') {
  console.log(`  ${cond ? '✓' : '✗'} ${label}${extra !== '' ? '  ' + extra : ''}`);
  if (!cond) fails++;
}
const step = (s) => console.log('\n' + s);
function done() {
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
  process.exit(fails ? 1 : 0);
}
function run(fn) {
  fn().then(done, (e) => { console.error(e); process.exit(1); });
}

module.exports = {
  ROOT, CLIENT, FIXTURES, PAGE, SIGNAL, chromium, _electron, tmpDir, cleanEnv, launchBrowser, person, launchApp, launchElectron, makeFile,
  startSignaling, joinServer, host, waitPeers, openChat, say, shown, stored, idOf, check, step, run, done,
};
