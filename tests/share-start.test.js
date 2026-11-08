// The first screen share in a call starts at full resolution (it used to start at 270p and
// take 10–20 s to climb, while a second share started at 1080p right away).
const path = require('path');
const L = require('./lib');

L.run(async () => {
  // moving content on the shared screen (a separate browser, needs a 1080p screen: run-all.sh)
  const anim = await L.chromium.launch({ headless: false, env: L.cleanEnv(), args: ['--window-position=0,0', '--window-size=1920,1080', '--kiosk'] });
  const ap = await anim.newPage({ viewport: null });
  await ap.setContent(`<body style="margin:0;overflow:hidden;background:#000"><canvas id=c></canvas><script>
    const c=document.getElementById('c'),x=c.getContext('2d');c.width=innerWidth;c.height=innerHeight;let t=0;
    (function f(){t++;for(let i=0;i<40;i++){x.fillStyle='hsl('+((t*7+i*9)%360)+',80%,50%)';x.fillRect((i*97+t*13)%c.width,(i*53+t*7)%c.height,180,120);}requestAnimationFrame(f)})();
  </script></body>`);
  const { app, win: A } = await L.launchApp({ fakeMedia: false });
  const { info } = await L.host(A, 'Anya');
  const browser = await L.launchBrowser();
  const B = await L.person(browser, 'Borya');
  await L.joinServer(B, info.room, { server: `127.0.0.1:${info.port}`, password: info.password });
  await L.waitPeers(A, 1); await L.waitPeers(B, 1); await A.waitForTimeout(1500);

  L.check('start bitrate is in the descriptions', await A.evaluate(() =>
    [...window.__duocall.peers.values()][0].pc.remoteDescription.sdp.includes('x-google-start-bitrate=')));
  const height = () => B.evaluate(async () => {
    let r = null;
    (await [...window.__duocall.peers.values()][0].transceiver(2).receiver.getStats()).forEach((x) => { if (x.type === 'inbound-rtp') r = x; });
    return r?.frameHeight || 0;
  });
  await A.click('#btnShare'); await A.waitForTimeout(300);
  if (await A.isVisible('#picker')) await A.click('#pickerGrid .source');
  await A.waitForFunction(() => !!window.__duocall.local.screen, null, { timeout: 10000 });
  const t0 = Date.now();
  let h = 0;
  while (Date.now() - t0 < 6000 && h < 1080) { await A.waitForTimeout(250); h = await height(); }
  const secs = (Date.now() - t0) / 1000;
  L.check('first share reaches 1080p within 5 s (used to take 15+ s)', h >= 1080 && secs <= 5, `${h}p after ${secs.toFixed(1)} s`);
  await B.screenshot({ path: path.join(__dirname, 'out', 'share-start.png') });
  await anim.close(); await browser.close(); await app.close();
});
