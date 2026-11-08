// Avatars, files (picture + 30 MB, hash-checked), reactions, 200 MB limit, a newcomer gets nothing old.
const path = require('path');
const L = require('./lib');

L.run(async () => {
  const browser = await L.launchBrowser();
  const A = await L.person(browser, 'Anya'), B = await L.person(browser, 'Borya'), C = await L.person(browser, 'Vanya');
  const room = 'fl' + Date.now();
  await A.goto(L.PAGE);
  await A.setInputFiles('#avatarInput', path.join(L.FIXTURES, 'me.png')); await A.waitForTimeout(300);
  L.check('avatar picked: cropped to a square', (await A.$eval('#avatarPreview img', (i) => `${i.naturalWidth}x${i.naturalHeight}`)) === '192x192');
  await L.joinServer(A, room); await L.joinServer(B, room);
  await L.waitPeers(A, 1); await L.waitPeers(B, 1); await B.waitForTimeout(400);
  L.check('B sees A\'s avatar on the tile', (await B.$eval('.participant .avatar img', (i) => i.src.slice(0, 15)).catch(() => '')) === 'data:image/jpeg');

  L.step('files');
  await L.openChat(A); await L.openChat(B);
  const big = L.makeFile('big-30mb.bin', 30 * 1048576);
  const t0 = Date.now();
  await A.setInputFiles('#fileInput', [path.join(L.FIXTURES, 'photo.jpg'), big]);
  await B.waitForFunction(() => [...window.__duocall.files.values()].filter((f) => f.state === 'done').length === 2, null, { timeout: 120000 });
  L.check('B received a picture and a 30 MB file', true, `${((Date.now() - t0) / 1000).toFixed(1)} s`);
  const hash = (p) => p.evaluate(async () => {
    const f = [...window.__duocall.files.values()].find((x) => x.size > 1e7);
    const d = await crypto.subtle.digest('SHA-256', await f.blob.arrayBuffer());
    return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('');
  });
  L.check('same bytes on both sides (SHA-256)', (await hash(A)) === (await hash(B)));
  L.check('picture has a preview', (await B.$$('.file-card .file-thumb')).length === 1);

  L.step('reactions');
  await L.say(A, 'check this out');
  const id = await L.idOf(A, 'check this out');
  await B.hover(`.msg[data-id="${id}"]`); await B.click(`.msg[data-id="${id}"] .msg-tool[title="React"]`); await B.click('#reactPicker button:nth-child(2)');
  await A.waitForTimeout(300);
  await A.hover(`.msg[data-id="${id}"]`); await A.click(`.msg[data-id="${id}"] .msg-tool[title="React"]`); await A.click('#reactPicker button:nth-child(2)');
  await B.waitForTimeout(400);
  const chips = (p) => p.$$eval(`.msg[data-id="${id}"] .react-chip`, (c) => c.map((x) => x.textContent));
  L.check('both reactions counted on both sides', JSON.stringify(await chips(A)) === '["😂 2"]' && JSON.stringify(await chips(B)) === '["😂 2"]');
  await A.click(`.msg[data-id="${id}"] .react-chip`); await B.waitForTimeout(400);
  L.check('taking a reaction back', JSON.stringify(await chips(B)) === '["😂 1"]');

  L.step('limits and privacy');
  await A.setInputFiles('#fileInput', L.makeFile('too-big.bin', 210 * 1048576, true)); await A.waitForTimeout(300);
  L.check('210 MB file refused with a message', (await A.$$eval('.toast', (t) => t.map((x) => x.textContent).join())).includes('the limit is 200 MB'));
  await L.joinServer(C, room); await L.waitPeers(C, 2); await C.waitForTimeout(800);
  L.check('a newcomer starts a new 3-person chat: no old messages or files', (await L.stored(C)).length === 0 && (await C.$$('.file-card')).length === 0);

  await browser.close();
});
