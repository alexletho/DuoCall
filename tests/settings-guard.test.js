// Nothing on the start screen can break calls: the app has only name, "Start a room" and the
// invite code (1.1.2 removed TURN / codec / own-server settings — an invite code pasted into
// the TURN box used to make every connection fail).
const path = require('path');
const L = require('./lib');

L.run(async () => {
  L.step('the app\'s start screen');
  const { app, win: A } = await L.launchApp();
  await A.waitForTimeout(500);
  const visible = await A.evaluate(() => [...document.querySelectorAll('#join input, #join select, #join button, #join details')]
    .filter((e) => e.offsetParent !== null).map((e) => e.id || e.tagName.toLowerCase()));
  L.check('only name, avatar, Start a room, invite code + Join (and the corner buttons)',
    JSON.stringify(visible.sort()) === JSON.stringify(['avatarBtn', 'btnHost', 'btnJoinCode', 'btnSettingsJoin', 'btnThemeJoin', 'inviteCode', 'username'].sort()),
    JSON.stringify(visible));
  L.check('no TURN / codec settings exist at all', await A.evaluate(() => !document.getElementById('turnUrl') && !document.getElementById('codec') && !document.getElementById('screenAec')));
  await A.screenshot({ path: path.join(__dirname, 'out', 'start-screen.png') });
  await app.close();

  L.step('an old saved TURN value (an invite code, like the real mistake) is ignored');
  const browser = await L.launchBrowser();
  const B = await L.person(browser, 'Anya'), C = await L.person(browser, 'Borya');
  const invite = 'duo:eyJ2IjoxLCJhIjpbIjE5Mi4xNjguMC4xMCJdLCJwIjo0NzgwMCwiciI6ImFiYyIsImsiOiJ4eXoifQ';
  await B.goto(L.PAGE);
  await B.evaluate((v) => { const s = JSON.parse(localStorage.getItem('duocall') || '{}'); s.turnUrl = v; s.codec = 'video/VP8'; localStorage.setItem('duocall', JSON.stringify(s)); }, invite);
  const room = 'sg' + Date.now();
  await L.joinServer(B, room); await L.joinServer(C, room);
  L.check('the call connects', await L.waitPeers(B, 1).then(() => true, () => false));
  const servers = await B.evaluate(() => [...window.__duocall.peers.values()][0].pc.getConfiguration().iceServers.flatMap((s) => [].concat(s.urls)));
  L.check('only the direct-connection helper (STUN) is used', servers.every((u) => u.startsWith('stun:')), JSON.stringify(servers));

  L.step('browser version: invite code pasted into the server box');
  await B.click('#btnLeave');
  await B.evaluate(() => { document.getElementById('ownServer').open = true; });
  await B.fill('#serverUrl', invite);
  L.check('it moves to the invite box', (await B.inputValue('#inviteCode')) === invite && (await B.inputValue('#serverUrl')) === '');
  await browser.close();
});
