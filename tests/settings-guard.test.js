// A wrong value in the TURN box can't break calls (an invite code pasted there once made
// every connection fail with "not a valid stun or turn URL").
const L = require('./lib');

L.run(async () => {
  const browser = await L.launchBrowser();
  const A = await L.person(browser, 'Anya'), B = await L.person(browser, 'Borya');
  const room = 'sg' + Date.now();
  const invite = 'duo:eyJ2IjoxLCJhIjpbIjE5Mi4xNjguMC4xMCJdLCJwIjo0NzgwMCwiciI6ImFiYyIsImsiOiJ4eXoifQ';

  L.step('invite code pasted into the TURN box');
  await A.goto(L.PAGE); await A.fill('#username', 'Anya'); await A.click('details summary');
  await A.fill('#turnUrl', invite);
  L.check('it moves to the invite box', (await A.inputValue('#inviteCode')) === invite && (await A.inputValue('#turnUrl')) === '');
  L.check('with a note', /invite code/.test(await A.textContent('#joinError')));
  await A.fill('#inviteCode', '');

  L.step('a bad TURN value already saved (like after the mistake)');
  await A.evaluate((v) => { const s = JSON.parse(localStorage.getItem('duocall') || '{}'); s.turnUrl = v; localStorage.setItem('duocall', JSON.stringify(s)); }, invite);
  await A.reload();
  L.check('a saved invite code is cleared from the TURN box on start', (await A.inputValue('#turnUrl')) === '');

  L.step('any other invalid TURN value');
  await A.evaluate(() => { const s = JSON.parse(localStorage.getItem('duocall') || '{}'); s.turnUrl = 'example.com:3478'; localStorage.setItem('duocall', JSON.stringify(s)); });
  await L.joinServer(A, room); await L.joinServer(B, room);
  const ok = await L.waitPeers(A, 1).then(() => true, () => false);
  L.check('the call still connects', ok);
  L.check('with a notice that the TURN address is ignored', (await A.$$eval('.toast', (t) => t.map((x) => x.textContent).join())).includes("isn't a valid address"));

  L.step('a valid TURN value is still used');
  await A.click('#btnLeave');
  await A.evaluate(() => { const s = JSON.parse(localStorage.getItem('duocall') || '{}'); s.turnUrl = 'turn:127.0.0.1:3478'; s.turnUser = 'u'; s.turnPass = 'p'; localStorage.setItem('duocall', JSON.stringify(s)); });
  await L.joinServer(A, room);
  await L.waitPeers(A, 1).catch(() => {});
  const servers = await A.evaluate(() => [...window.__duocall.peers.values()][0]?.pc.getConfiguration().iceServers.map((s) => [].concat(s.urls).join(',')));
  L.check('turn: address passed to WebRTC', (servers || []).some((u) => u.includes('turn:127.0.0.1:3478')), JSON.stringify(servers));
  await browser.close();
});
