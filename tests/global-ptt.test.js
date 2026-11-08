// Push to talk in other apps: the app is minimized, a key press anywhere opens the mic.
// Needs an X display (run-all.sh uses xvfb-run on Linux). Keys are pressed with libuiohook's
// own XTest helper from a separate process, like a real keyboard would.
const { execFileSync } = require('child_process');
const path = require('path');
const L = require('./lib');

const press = (dir) => execFileSync(process.execPath, ['-e',
  `const {uIOhook,UiohookKey}=require('uiohook-napi'); uIOhook.keyToggle(UiohookKey.Space, '${dir}');`],
  { cwd: L.CLIENT, env: process.env });

L.run(async () => {
  const { app, win: A } = await L.launchApp();
  const { info } = await L.host(A, 'Anya');
  const browser = await L.launchBrowser();
  const B = await L.person(browser, 'Borya');
  await L.joinServer(B, info.room, { server: `127.0.0.1:${info.port}`, password: info.password });
  await L.waitPeers(A, 1); await L.waitPeers(B, 1);
  const micAtB = () => B.evaluate(() => [...window.__duocall.peers.values()][0].remote.mic);

  L.step('switch on: push to talk + also in other apps');
  await A.click('#btnSettingsCall');
  await A.click('label:has(#pttOn)');
  await A.click('label:has(#pttGlobal)');
  await A.waitForTimeout(1500);
  L.check('hint: works in every app', /Works in every app/.test(await A.textContent('#pttHint')), await A.textContent('#pttHint'));
  await A.click('#settingsClose');
  await B.waitForTimeout(400);
  L.check('mic off until the key is held', (await micAtB()) === false);

  L.step('DuoCall minimized, Space pressed in "another app"');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize());
  await A.waitForTimeout(500);
  press('down'); await B.waitForTimeout(700);
  L.check('holding Space → friend hears you', (await micAtB()) === true);
  press('up'); await B.waitForTimeout(700);
  L.check('release → mic off again', (await micAtB()) === false);

  L.step('switched off again');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].restore());
  await A.click('#btnSettingsCall'); await A.click('label:has(#pttGlobal)'); await A.click('#settingsClose');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize());
  await A.waitForTimeout(500);
  press('down'); await B.waitForTimeout(700); press('up');
  L.check('key in another app does nothing now', (await micAtB()) === false);
  L.check('no key watcher left running', await app.evaluate(({ app }) => !app.getAppMetrics().some((m) => m.serviceName === 'DuoCall push to talk')));

  await browser.close(); await app.close();
});
