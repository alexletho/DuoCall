// Electron host + browser guests: legacy migration on disk, history file re-download per conversation.
const path = require('path');
const L = require('./lib');
const { chromium, _electron } = L;
const fs = require('fs');
const { check } = L;
const UD = L.tmpDir('app');
const launch = (env = {}) => L.launchElectron({ userData: env.DUOCALL_USER_DATA || UD, env });
const HIST = path.join(UD, 'chat-history.json');
(async () => {
  fs.copyFileSync(path.join(L.FIXTURES, 'legacy-history.json'), HIST); // history as DuoCall ≤ 1.0.0 saved it
  const before = JSON.parse(fs.readFileSync(HIST, 'utf8'));
  let app = await launch(); let h = await app.firstWindow();
  await h.waitForTimeout(800);
  const after = fs.readFileSync(path.join(UD, 'chat-log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  check('legacy file migrated on disk', after.length === before.length && after.every((m) => m.g), JSON.stringify(after.map((m) => m.g)));
  await h.fill('#username', 'Host'); await h.click('#btnHost'); await h.waitForSelector('#call:not(.hidden)');
  await h.click('#btnChat');
  check('alone: no old chat shown', (await h.$$('#chatList .msg')).length === 0, await h.textContent('#chatEmpty'));
  const info = await h.evaluate(() => window.__duocall.hosting);
  const browser = await L.launchBrowser();
  const mk = async () => (await browser.newContext({ permissions: ['microphone'] })).newPage();
  const join = async (g, name) => {
    await g.goto(`${L.PAGE}?server=127.0.0.1:${info.port}&room=${info.room}`);
    await g.fill('#username', name); await g.click('details summary'); await g.fill('#password', info.password); await g.click('#btnJoinServer');
    await g.waitForFunction(() => [...window.__duocall.peers.values()].some((x) => x.clientId && x.fdc?.readyState === 'open'), null, { timeout: 15000 });
    await g.click('#btnChat');
  };
  const G = await mk();
  await join(G, 'Guest');
  await h.waitForTimeout(500);
  check('guest did not get legacy history', (await G.evaluate(() => window.__duocall.chat.length)) === 0);
  await h.setInputFiles('#fileInput', path.join(L.FIXTURES, 'photo.jpg'));
  await G.waitForFunction(() => [...window.__duocall.files.values()].some((f) => f.state === 'done' && f.size === 105818), null, { timeout: 30000 });
  check('guest received photo live', true);
  await G.click('#btnLeave');
  // reload guest: browser blobs are gone, history stays (localStorage) -> Download from host
  await join(G, 'Guest');
  await G.waitForSelector('.file-card .file-btn:has-text("Download")', { timeout: 10000 });
  await G.click('.file-card .file-btn:has-text("Download")');
  await G.waitForFunction(() => [...window.__duocall.files.values()].some((f) => f.state === 'done' && f.size === 105818), null, { timeout: 30000 });
  check('guest re-downloaded the photo from its own chat', true);
  // a different guest can't fetch it
  const X = await mk();
  await G.click('#btnLeave');
  await join(X, 'Other');
  const fid = await h.evaluate(() => window.__duocall.chat.find((m) => m.f).id);
  const got = await X.evaluate((id) => new Promise((res) => {
    let got = false;
    for (const p of window.__duocall.peers.values()) {
      p.fdc.onmessage = (e) => { if (typeof e.data === 'string' && e.data.includes(id)) got = true; };
      p.fdc.send(JSON.stringify({ type: 'file-req', id }));
      p.fdc.send(JSON.stringify({ type: 'file-get', id }));
    }
    setTimeout(() => res(got), 1500);
  }), fid);
  check('other friend cannot pull the photo', !got);
  check('other friend sees empty chat', (await X.$$('#chatList .msg')).length === 0 && (await h.$$('#chatList .msg')).length === 0);
  await browser.close(); await app.close();
  L.done();
})().catch((e) => { console.error(e); process.exit(1); });
