// Only the guest's connection to the room breaks (VPN, router) while the host's app is fine:
// the call goes on directly. If the host's side drops us too, we get back in by ourselves.
const net = require('net');
const L = require('./lib');
const { check } = L;

L.run(async () => {
  const { app, win: A } = await L.launchApp();
  const { info } = await L.host(A, 'Anya');
  const browser = await L.launchBrowser();
  const B = await L.person(browser, 'Borya');

  // the guest reaches the room through a proxy that we can cut
  const socks = new Set();
  const proxy = net.createServer((c) => {
    const u = net.connect(info.port, '127.0.0.1');
    for (const s of [c, u]) { socks.add(s); s.on('error', () => {}); s.on('close', () => socks.delete(s)); }
    c.pipe(u); u.pipe(c);
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const cut = () => { for (const s of socks) s.resetAndDestroy(); };

  await L.joinServer(B, info.room, { server: `127.0.0.1:${proxy.address().port}`, password: info.password });
  await L.waitPeers(A, 1); await L.waitPeers(B, 1);
  const mark = (p) => p.evaluate(() => { window.__peer = [...window.__duocall.peers.values()][0]; });
  const same = (p) => p.evaluate(() => { const l = [...window.__duocall.peers.values()]; return l.length === 1 && l[0] === window.__peer && l[0].connected; });
  await mark(A); await mark(B);

  L.step('the room connection breaks, the call itself is fine');
  cut();
  await B.waitForTimeout(25000); // longer than WebRTC needs to give up on a dead connection
  check('guest: still in the same call', await same(B), await B.textContent('#status'));
  check('host: still in the same call', await same(A), await A.textContent('#status'));
  check('no alarm in the banner', await B.isHidden('#netBanner'), await B.textContent('#netText'));
  await L.say(B, 'still here'); await L.say(A, 'me too');
  check('chat works both ways', (await L.shown(A)).includes('still here') && (await L.shown(B)).includes('me too'));
  const micSeen = (p, on) => p.waitForFunction((on) => [...window.__duocall.peers.values()][0].remote.mic === on, on, { timeout: 5000 }).then(() => true, () => false);
  await B.click('#btnMic');
  check('host sees the guest mute', await micSeen(A, false));
  await A.click('#btnMic');
  check('guest sees the host mute', await micSeen(B, false));

  L.step('the direct connection ends too (as with an older DuoCall on the host side)');
  await A.evaluate(() => window.__peer.pc.close());
  const back = await B.waitForFunction(() => window.__duocall.ws &&
    [...window.__duocall.peers.values()].some((p) => p !== window.__peer && p.dc?.readyState === 'open'), null, { timeout: 15000 }).then(() => true, () => false);
  check('back in the call without pressing anything', back, await B.textContent('#netText'));
  await A.waitForTimeout(1000);
  check('host has no leftover of the old connection', await A.evaluate(() => window.__duocall.peers.size) === 1);

  L.step('it all breaks again right away');
  cut();
  await A.evaluate(() => [...window.__duocall.peers.values()].forEach((p) => p.pc.close()));
  await B.waitForFunction(() => /Trying again/.test(document.querySelector('#netText').textContent), null, { timeout: 10000 }).catch(() => {});
  const text = await B.textContent('#netText');
  check('no reconnect loop: waits, and offers Retry now', /^Lost the connection to Anya\. Trying again in \d+ s/.test(text) && await B.isVisible('#btnRetry'), text);

  proxy.close(); cut();
  await browser.close(); await app.close();
});
