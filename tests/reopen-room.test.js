// Host leaves → B (app) re-opens the room, C follows by itself; version warning; A comes back.
const path = require('path');
const L = require('./lib');
const { chromium, _electron } = L;
const fs = require('fs');
const { check } = L;
const CFG_B = L.tmpDir('b');
const UD = L.tmpDir('app');
const launch = (env = {}) => L.launchElectron({ userData: env.DUOCALL_USER_DATA || UD, env });
(async () => {
  fs.mkdirSync(CFG_B, { recursive: true });
  const appA = await launch(); const A = await appA.firstWindow(); A.name = 'A';
  const appB = await launch({ DUOCALL_USER_DATA: CFG_B }); const B = await appB.firstWindow(); B.name = 'B';
  for (const p of [A, B]) p.on('pageerror', (e) => console.log(p.name, 'PAGEERROR', e));
  const browser = await L.launchBrowser();
  const C = await (await browser.newContext({ permissions: ['microphone'] })).newPage();
  C.on('pageerror', (e) => console.log('C PAGEERROR', e));
  const peers = (p) => p.evaluate(() => [...window.__duocall.peers.values()].filter((x) => x.clientId && x.dc?.readyState === 'open').map((x) => x.remote.name).sort().join(','));
  const waitPeers = (p, n, t = 20000) => p.waitForFunction((n) => [...window.__duocall.peers.values()].filter((x) => x.clientId && x.dc?.readyState === 'open').length === n, n, { timeout: t });
  const toasts = (p) => p.$$eval('.toast', (t) => t.map((x) => x.textContent).join(' | '));
  const sounds = (p) => p.evaluate(() => { const s = (window.__duocall.soundLog || []).filter((k) => k === 'join' || k === 'leave').join(','); window.__duocall.soundLog = []; return s; });

  await A.fill('#username', 'Anya'); await A.click('#btnHost'); await A.waitForSelector('#call:not(.hidden)');
  const inviteA = await A.evaluate(() => window.__duocall.invite);
  const info = await A.evaluate(() => window.__duocall.hosting);
  await B.fill('#username', 'Borya'); await B.fill('#inviteCode', inviteA); await B.click('#btnJoinCode');
  await C.goto(`${L.PAGE}?server=127.0.0.1:${info.port}&room=${info.room}`);
  await C.evaluate(() => { window.__duocall.appVersion = '1.0.2'; }); // pretend C runs an old version
  await C.fill('#username', 'Vanya'); await C.click('details summary'); await C.fill('#password', info.password); await C.click('#btnJoinServer');
  await A.waitForTimeout(8000);
  for (const p of [A, B, C]) console.log(p.name || 'C', await p.evaluate(() => JSON.stringify({ st: document.getElementById('status').textContent, err: document.getElementById('joinError').textContent, call: !document.getElementById('call').classList.contains('hidden'), peers: [...window.__duocall.peers.values()].map((x) => [x.clientId, x.pc?.connectionState, x.dc?.readyState]) })));
  await waitPeers(A, 2); await waitPeers(B, 2); await waitPeers(C, 2);
  await A.waitForTimeout(800);

  console.log('version check');
  const tA = await A.evaluate(() => [...window.__duocall.peers.values()].map((p) => p.verWarn || '').join('|'));
  check('A is told Vanya runs another version', /Vanya has DuoCall 1\.0\.2, you have \d+\.\d+\.\d+/.test(tA), tA);
  check('no warning about Borya (same version)', !/Borya has/.test(tA));
  check('⚠️ on Vanya\'s card', await A.evaluate(() => [...window.__duocall.peers.values()].some((p) => p.remote.name === 'Vanya' && p.dom.flags.textContent.includes('⚠️'))));

  console.log('host leaves');
  await B.click('#btnChat'); await B.fill('#chatInput', 'abc hello'); await B.press('#chatInput', 'Enter');
  await B.evaluate(() => { window.__duocall.soundLog = []; }); await C.evaluate(() => { window.__duocall.soundLog = []; });
  await A.click('#btnLeave'); await B.waitForTimeout(1500);
  check('B and C still talk', (await peers(B)) === 'Vanya' && (await peers(C)) === 'Borya');
  check('B (app) gets "Open room again"', (await B.isVisible('#btnReopen')) && /host left/.test(await B.textContent('#netText')), await B.textContent('#netText'));
  check('C (no app) sees the note but no button', (await C.isVisible('#netBanner')) && (await C.isHidden('#btnReopen')));
  check('no reconnect attempts after a real host leave', await C.evaluate(() => !window.__duocall.net));
  await B.screenshot({ path: path.join(__dirname, 'out', 'r-hostleft.png') });

  console.log('B re-opens the room');
  C.on('console', (m) => console.log('C console:', m.text()));
  await B.click('#btnReopen');
  await C.waitForTimeout(5000);
  console.log('C toasts:', await toasts(C), '| B toasts:', await toasts(B));
  console.log('C', await C.evaluate(() => JSON.stringify({ st: document.getElementById('status').textContent, net: window.__duocall.net, ws: !!window.__duocall.ws, closed: window.__duocall.roomClosed, target: window.__duocall.target })));
  await C.waitForFunction(() => !!window.__duocall.ws, null, { timeout: 15000 });
  await waitPeers(B, 1); await waitPeers(C, 1);
  check('C followed into B\'s new room', (await peers(C)) === 'Borya' && await C.evaluate(() => !!window.__duocall.ws));
  check('B hosts now (invite button)', (await B.isVisible('#btnCopyInvite')) && await B.evaluate(() => !!window.__duocall.hosting));
  check('banner gone', (await B.isHidden('#netBanner')) && (await C.isHidden('#netBanner')));
  check('C was told', (await toasts(C)).includes('Borya opened the room again'));
  { const sb = await sounds(B), sc = await sounds(C); check('no join chime for friends coming back', !sb.includes('join') && !sc.includes('join'), `B: ${sb} / C: ${sc}`); }
  await B.fill('#chatInput', 'new room works'); await B.press('#chatInput', 'Enter'); await C.waitForTimeout(500);
  check('chat goes on in the same conversation', await C.evaluate(() => window.__duocall.chat.some((m) => m.x === 'new room works')));

  console.log('A comes back with B\'s new invite');
  const inviteB = await B.evaluate(() => window.__duocall.invite);
  check('new invite is different', inviteB && inviteB !== inviteA);
  await A.fill('#inviteCode', inviteB); await A.click('#btnJoinCode');
  await waitPeers(A, 2); await waitPeers(B, 2); await waitPeers(C, 2); await B.waitForTimeout(500);
  check('three again', (await peers(B)) === 'Anya,Vanya');
  check('B hears the join chime for Anya', (await sounds(B)).includes('join'));
  check('A sees the 3-person chat from before', await A.evaluate(() => [...document.querySelectorAll('#chatList .msg-body')].some((b) => b.textContent === 'abc hello')));

  await browser.close(); await appA.close(); await appB.close();
  L.done();
})().catch((e) => { console.error(e); process.exit(1); });
