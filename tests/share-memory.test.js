// Starting and stopping a screen share (with computer sound) many times doesn't make the app
// grow. It used to: ~0.7 MB per share, because the echo remover made a new audio engine and
// new voice inputs every time and Chromium never fully frees those.
const fs = require('fs');
const L = require('./lib');

L.run(async () => {
  const { app, win: A } = await L.launchApp({ args: ['--js-flags=--expose-gc'] });
  const { info } = await L.host(A, 'Anya');
  const browser = await L.launchBrowser();
  const B = await L.person(browser, 'Borya');
  await L.joinServer(B, info.room, { server: `127.0.0.1:${info.port}`, password: info.password });
  await L.waitPeers(A, 1); await L.waitPeers(B, 1);
  // like macOS: the capture comes with a system-sound track, so the echo remover is used
  await A.evaluate(() => {
    const c = new AudioContext(); const o = c.createOscillator(); const d = c.createMediaStreamDestination();
    o.connect(d); o.start();
    const orig = captureScreen;
    window.captureScreen = async (...a) => { const s = await orig(...a); if (!s.getAudioTracks().length) s.addTrack(d.stream.getAudioTracks()[0].clone()); return s; };
  });
  const share = async () => {
    await A.click('#btnShare'); await A.waitForTimeout(200);
    if (await A.isVisible('#picker')) await A.click('#pickerGrid .source');
    await A.waitForFunction(() => !!window.__duocall.local.screen, null, { timeout: 10000 });
    await A.waitForTimeout(800);
    await A.click('#btnShare');
    await A.waitForFunction(() => !window.__duocall.local.screen);
  };

  L.step('the echo remover reuses its audio engine');
  await share();
  const first = await A.evaluate(() => { window.__ctx1 = EchoRemoverGraph.shared; return !!window.__ctx1; });
  L.check('sharing with sound used the echo remover', first);
  for (let i = 0; i < 4; i++) await share();
  L.check('same audio engine for every share', await A.evaluate(() => EchoRemoverGraph.shared === window.__ctx1));
  L.check('paused between shares (no CPU)', await A.evaluate(() => EchoRemoverGraph.shared.state === 'suspended'));
  L.check('one voice input per friend stream, not one per share', await A.evaluate(() => EchoRemoverGraph.plugs.size <= 2), String(await A.evaluate(() => EchoRemoverGraph.plugs.size)));

  if (process.platform === 'linux') {
    L.step('memory over 30 shares');
    const tab = (await app.evaluate(({ app }) => app.getAppMetrics().filter((m) => m.type === 'Tab').map((m) => m.pid)))[0];
    const pss = async () => { await A.evaluate(() => window.gc?.()); await A.waitForTimeout(1200); return Number(/Pss:\s+(\d+)/.exec(fs.readFileSync(`/proc/${tab}/smaps_rollup`, 'utf8'))[1]) / 1024; };
    for (let i = 0; i < 5; i++) await share(); // warm-up: the first shares allocate caches
    const a = await pss();
    for (let i = 0; i < 30; i++) await share();
    const b = await pss();
    const perShare = ((b - a) / 30) * 1024;
    L.check('page memory grows less than 250 KB per share (was ~700)', perShare < 250, `${a.toFixed(1)} → ${b.toFixed(1)} MB, ${perShare.toFixed(0)} KB per share`);
  }
  await browser.close(); await app.close();
});
