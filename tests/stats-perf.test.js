// Connection details panel (I) + how much CPU / memory DuoCall uses in typical calls.
// The numbers are printed for the record; checks only make sure they are shown and sane.
// Note: in a VM without a GPU everything (video encoding, drawing) runs on the CPU, so
// real computers use noticeably less.
const path = require('path');
const L = require('./lib');

L.run(async () => {
  const browser = await L.launchBrowser();
  const results = [];
  const measure = async (A, label, secs = 6) => {
    await A.evaluate(() => window.duocall.appMetrics()); // start a fresh measuring window
    let cpu = 0, mem = 0, n = 0;
    for (let i = 0; i < secs; i++) {
      await A.waitForTimeout(1000);
      const m = await A.evaluate(() => window.duocall.appMetrics());
      cpu += m.cpu; mem = Math.max(mem, m.memMB); n++;
    }
    results.push([label, Math.round(cpu / n), Math.round(mem)]);
    console.log(`  · ${label.padEnd(40)} CPU ${String(Math.round(cpu / n)).padStart(3)}% of a core · RAM ${Math.round(mem)} MB`);
  };
  const start = async (opts) => {
    const { app, win: A } = await L.launchApp(opts);
    const { info } = await L.host(A, 'Anya');
    const guest = async (name) => {
      const p = await L.person(browser, name);
      await L.joinServer(p, info.room, { server: `127.0.0.1:${info.port}`, password: info.password });
      return p;
    };
    return { app, A, guest };
  };

  L.step('measurements: voice and camera (fake camera and mic)');
  let { app, A, guest } = await start();
  let B = await guest('Borya');
  await L.waitPeers(A, 1); await L.waitPeers(B, 1); await A.waitForTimeout(3000);
  await measure(A, '1:1 voice (AI noise filter)');
  await A.click('#btnCam'); await A.waitForTimeout(3000);
  await measure(A, '1:1 voice + camera 1080p');
  await app.close();

  L.step('measurements: sharing the real screen (moving picture, 1080p60, no mic here)');
  // moving content on the screen DuoCall shares (a separate browser, not counted as DuoCall)
  const anim = await L.chromium.launch({ headless: false, env: L.cleanEnv(), args: ['--window-position=0,0', '--window-size=1920,1080', '--kiosk'] });
  const ap = await anim.newPage({ viewport: null });
  await ap.setContent(`<body style="margin:0;overflow:hidden;background:#000"><canvas id=c></canvas><script>
    const c=document.getElementById('c'),x=c.getContext('2d');c.width=innerWidth;c.height=innerHeight;let t=0;
    (function f(){t++;for(let i=0;i<40;i++){x.fillStyle='hsl('+((t*7+i*9)%360)+',80%,50%)';x.fillRect((i*97+t*13)%c.width,(i*53+t*7)%c.height,180,120);}requestAnimationFrame(f)})();
  </script></body>`);
  ({ app, A, guest } = await start({ fakeMedia: false }));
  B = await guest('Borya');
  await L.waitPeers(A, 1); await L.waitPeers(B, 1);
  await A.click('#btnShare');
  await A.waitForTimeout(800);
  if (await A.isVisible('#picker')) await A.click('#pickerGrid .source');
  await A.waitForFunction(() => !!window.__duocall.local.screen, null, { timeout: 10000 });
  await A.waitForTimeout(8000); // let the bitrate ramp up
  await measure(A, '1:1 sharing screen 1080p60');
  const C = await guest('Vanya');
  await L.waitPeers(A, 2); await L.waitPeers(C, 2); await A.waitForTimeout(10000);
  await measure(A, '3 people, sharing to 2 viewers');

  L.step('connection details panel');
  await A.click('#btnStats'); await A.waitForTimeout(2500);
  const panel = await A.evaluate(() => {
    const s = document.getElementById('stats');
    return { text: s.innerText, w: s.offsetWidth, h: s.offsetHeight, blocks: s.querySelectorAll('.st-block').length };
  });
  console.log(panel.text.split('\n').map((l) => '    | ' + l).join('\n'));
  L.check('shows this computer\'s CPU and RAM', /This computer[\s\S]*CPU \d+%[\s\S]*RAM (≤ )?\d+ MB/.test(panel.text));
  L.check('one block per friend (+ this computer)', panel.blocks === 3, String(panel.blocks));
  L.check('your shared screen: resolution, fps, bitrate, codec', /you send\s+\d{3,4}p · \d+ fps · [\d.]+ Mb\/s · H264/.test(panel.text));
  L.check('compact (fits in a corner)', panel.w <= 380 && panel.h < 360, `${panel.w}×${panel.h}`);
  L.check('measured numbers are plausible', results.every(([, cpu, mem]) => cpu > 0 && mem > 50));
  await A.screenshot({ path: path.join(__dirname, 'out', 'stats.png') });
  await B.click('#btnStats'); await B.waitForTimeout(2500);
  L.check('browser version says CPU is app-only', (await B.innerText('#stats')).includes('in the app only'));
  await B.screenshot({ path: path.join(__dirname, 'out', 'stats-viewer.png') });
  require('fs').writeFileSync(path.join(__dirname, 'out', 'perf.json'), JSON.stringify(results, null, 1));

  await anim.close(); await browser.close(); await app.close();
});
