// Settings → Devices (mic / speakers / camera, mic test) and the picture viewer.
const path = require('path');
const L = require('./lib');

L.run(async () => {
  const browser = await L.launchBrowser();
  const A = await L.person(browser, 'Anya'), B = await L.person(browser, 'Borya');
  const room = 'dv' + Date.now();

  L.step('devices');
  await A.goto(L.PAGE); await A.fill('#username', 'Anya');
  await A.click('#btnSettingsJoin'); await A.waitForTimeout(800);
  const mics = await A.$$eval('#micDevice option', (o) => o.map((x) => x.textContent));
  const cams = await A.$$eval('#camDevice option', (o) => o.map((x) => x.textContent));
  L.check('microphones listed by name (+ System default)', mics[0] === 'System default' && mics.length >= 2, JSON.stringify(mics));
  L.check('cameras listed', cams.length >= 2, JSON.stringify(cams));
  L.check('speakers list exists', (await A.$$('#spkDevice option')).length >= 1);
  let level = 0; // the fake microphone beeps: watch the bar for a while
  for (let i = 0; i < 25; i++) { await A.waitForTimeout(80); level = Math.max(level, await A.$eval('#micMeter', (e) => parseFloat(e.style.width) || 0)); }
  L.check('mic test bar moves (fake mic plays a tone)', level > 5, level + '%');
  const micPick = await A.$$eval('#micDevice option', (o) => o[o.length - 1].textContent);
  await A.selectOption('#micDevice', { label: micPick });
  const camPick = await A.$$eval('#camDevice option', (o) => o[o.length - 1].textContent);
  await A.selectOption('#camDevice', { label: camPick });
  await A.screenshot({ path: path.join(__dirname, 'out', 'settings-devices.png') });
  await A.click('#settingsClose');
  L.check('meter stops when Settings closes', await A.$eval('#micMeter', (e) => e.style.width) === '0%');

  await L.joinServer(A, room); await L.joinServer(B, room);
  await L.waitPeers(A, 1); await L.waitPeers(B, 1);
  const micUsed = await A.evaluate(() => window.__duocall.local.mic.getAudioTracks()[0].label);
  L.check('the call uses the chosen microphone (found by name after a restart)', micUsed === micPick, micUsed);
  await A.click('#btnCam'); await A.waitForTimeout(500);
  L.check('camera uses the chosen camera', await A.evaluate(() => window.__duocall.local.cam.getVideoTracks()[0].label) === camPick);
  // switch mic during the call → the friend keeps getting audio on the same sender
  await A.click('#btnSettingsCall'); await A.waitForTimeout(600);
  L.check('Settings shows the chosen mic selected', (await A.$eval('#micDevice', (s) => s.selectedOptions[0].textContent)) === micPick);
  const firstMic = await A.$$eval('#micDevice option', (o) => o[1].textContent);
  await A.selectOption('#micDevice', { label: firstMic }); await A.waitForTimeout(800);
  L.check('switching the mic in a call', await A.evaluate((l) => window.__duocall.local.mic.getAudioTracks()[0].label === l, firstMic));
  L.check('…and it is sent to the friend', await A.evaluate(() => {
    const p = [...window.__duocall.peers.values()][0];
    return p.transceiver(0).sender.track === window.__duocall.micSend && window.__duocall.micSend.readyState === 'live';
  }));
  await A.click('#settingsClose');
  L.check('device choice saved (id + name)', await A.evaluate((l) => { const s = JSON.parse(localStorage.getItem('duocall')); return !!s.micId && s.deviceNames.mic === l; }, firstMic));

  L.step('picture viewer');
  await L.openChat(A); await L.openChat(B);
  await A.setInputFiles('#fileInput', [path.join(L.FIXTURES, 'photo.jpg'), path.join(L.FIXTURES, 'me.png')]);
  await B.waitForFunction(() => [...window.__duocall.files.values()].filter((f) => f.state === 'done').length === 2, null, { timeout: 30000 });
  await B.waitForTimeout(300);
  await B.click('.file-card:has-text("photo.jpg") .file-thumb');
  await B.waitForFunction(() => document.getElementById('viewerImg').src.startsWith('blob:') && document.getElementById('viewerImg').complete, null, { timeout: 10000 });
  const nat = await B.$eval('#viewerImg', (i) => [i.naturalWidth, i.naturalHeight]);
  L.check('viewer shows the full picture (not the small preview)', nat[0] === 1600 && nat[1] === 1000, nat.join('x'));
  L.check('name and "1 of 2"', (await B.textContent('#viewerName')) === 'photo.jpg' && (await B.textContent('#viewerCount')) === '1 of 2');
  await B.screenshot({ path: path.join(__dirname, 'out', 'viewer.png') });
  await B.keyboard.press('ArrowRight'); await B.waitForTimeout(500);
  L.check('→ goes to the next picture', (await B.textContent('#viewerName')) === 'me.png' && (await B.textContent('#viewerCount')) === '2 of 2');
  L.check('no "next" on the last one', await B.isHidden('#viewerNext'));
  await B.keyboard.press('KeyM'); await B.waitForTimeout(200);
  L.check('call shortcuts are off while viewing (M did not mute)', await B.evaluate(() => window.__duocall.micOn === true));
  await B.keyboard.press('Escape');
  L.check('Esc closes', await B.isHidden('#viewer'));
  await B.click('.file-card:has-text("me.png") .file-thumb'); await B.waitForTimeout(300);
  await B.click('.viewer-stage', { position: { x: 5, y: 5 } });
  L.check('click beside the picture closes', await B.isHidden('#viewer'));

  await browser.close();
});
