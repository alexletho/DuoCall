// Host app crash (SIGKILL) → guests are told it's the host, not their network. Volume menu sliders.
const path = require('path');
const L = require('./lib');
const { chromium, _electron } = L;
const fs = require('fs');
const { check } = L;
const CFG_B = L.tmpDir('b');
const UD = L.tmpDir('app');
const launch = (env = {}) => L.launchElectron({ userData: env.DUOCALL_USER_DATA || UD, env });
const waitPeers = (p, n, t = 20000) => p.waitForFunction((n) => [...window.__duocall.peers.values()].filter((x) => x.clientId && x.dc?.readyState === 'open').length === n, n, { timeout: t });
(async () => {
  const browser = await L.launchBrowser();
  const guest = async (name, info) => {
    const p = await (await browser.newContext({ permissions: ['microphone'] })).newPage();
    p.on('pageerror', (e) => console.log(name, 'PAGEERROR', e));
    await p.goto(`${L.PAGE}?server=127.0.0.1:${info.port}&room=${info.room}`);
    await p.fill('#username', name); await p.click('details summary'); await p.fill('#password', info.password); await p.click('#btnJoinServer');
    return p;
  };
  const host = async () => {
    const app = await launch(); const A = await app.firstWindow();
    await A.fill('#username', 'Anya'); await A.click('#btnHost'); await A.waitForSelector('#call:not(.hidden)');
    return { app, A, info: await A.evaluate(() => window.__duocall.hosting), invite: await A.evaluate(() => window.__duocall.invite) };
  };

  console.log('1:1 — host crashes');
  let { app, A, info } = await host();
  const B1 = await guest('Borya', info);
  await waitPeers(A, 1); await waitPeers(B1, 1);
  await B1.click('#btnSound');
  check('volume menu: one slider, named Anya', (await B1.$$eval('#friendVols .friend-vol', (r) => r.map((x) => x.querySelector('.vol-name').textContent).join())) === 'Anya');
  await B1.screenshot({ path: path.join(__dirname, 'out', 'c-vol1.png') });
  await B1.click('#btnSound');
  app.process().kill('SIGKILL');
  await B1.waitForFunction(() => /Trying again/.test(document.querySelector('#netText').textContent), null, { timeout: 20000 });
  const t1 = await B1.textContent('#netText');
  check('banner names the host we lost', /Lost the connection to Anya\. Trying again/.test(t1), t1);
  check('status too', /Lost the connection to Anya/.test(await B1.textContent('#status')), await B1.textContent('#status'));
  check('Retry now offered', await B1.isVisible('#btnRetry'));
  await B1.screenshot({ path: path.join(__dirname, 'out', 'c-crash1.png') });
  await B1.evaluate(() => { window.__duocall.net.tries = 2; window.__duocall.net.next = Date.now(); });
  await B1.waitForFunction(() => window.__duocall.net && window.__duocall.net.next == null, null, { timeout: 20000 });
  check('after the tries: "can\'t reach the room, ask for a new invite"', /Can't reach Anya's room/.test(await B1.textContent('#netText')), await B1.textContent('#netText'));
  await B1.click('#btnLeave');

  console.log('3 people — host crashes');
  ({ app, A, info } = await host());
  const inviteA = await A.evaluate(() => window.__duocall.invite);
  const appB = await launch({ DUOCALL_USER_DATA: CFG_B }); const B = await appB.firstWindow();
  await B.fill('#username', 'Borya'); await B.fill('#inviteCode', inviteA); await B.click('#btnJoinCode');
  const C = await guest('Vanya', info);
  await waitPeers(A, 2); await waitPeers(B, 2); await waitPeers(C, 2);
  await C.click('#btnSound');
  check('volume menu: two sliders', (await C.$$eval('#friendVols .friend-vol', (r) => r.map((x) => x.querySelector('.vol-name').textContent).sort().join())) === 'Anya,Borya');
  await C.$eval('#friendVols .friend-vol input', (i) => { i.value = '0.4'; i.dispatchEvent(new Event('input')); });
  check('slider changes only that friend', await C.evaluate(() => [...window.__duocall.peers.values()].map((p) => p.dom.voice.volume).sort().join()) === '0.4,1');
  await C.screenshot({ path: path.join(__dirname, 'out', 'c-vol2.png') });
  await C.click('#btnSound');
  app.process().kill('SIGKILL');
  // DuoCall first listens ~3 s for the host's direct connection, then calls it a crash
  for (const p of [B, C]) await p.waitForFunction(() => document.querySelector('#netText').textContent !== '', null, { timeout: 8000 }).catch(() => {});
  check('B and C still talk', await C.evaluate(() => [...window.__duocall.peers.values()].filter((p) => p.dc?.readyState === 'open').map((p) => p.remote.name).join()) === 'Borya');
  const tC = await C.textContent('#netText');
  check('banner names the crash', /Anya's DuoCall closed unexpectedly, so nobody new can join/.test(tC), tC);
  check('no pointless reconnect tries', await C.evaluate(() => !window.__duocall.net));
  check('B can open the room again', await B.isVisible('#btnReopen'));
  await B.screenshot({ path: path.join(__dirname, 'out', 'c-crash3.png') });
  await B.click('#btnReopen');
  await C.waitForFunction(() => !!window.__duocall.ws, null, { timeout: 15000 }).catch(() => {});
  await waitPeers(B, 1); await waitPeers(C, 1); await C.waitForTimeout(500);
  check('…and C follows', await C.evaluate(() => !!window.__duocall.ws) && (await C.isHidden('#netBanner')));

  await browser.close(); await appB.close();
  L.done();
})().catch((e) => { console.error(e); process.exit(1); });
