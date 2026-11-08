// Electron: append-only chat log, deleting a file message removes the received copy, files limit.
const L = require('./lib');
const { chromium, _electron } = L;
const fs = require('fs');
const path = require('path');
const { check } = L;
const UD = L.tmpDir('app');
const launch = (env = {}) => L.launchElectron({ userData: env.DUOCALL_USER_DATA || UD, env });
const LOG = UD + '/chat-log.jsonl', OLD = UD + '/chat-history.json', ATT = UD + '/attachments';
(async () => {
  fs.copyFileSync(path.join(L.FIXTURES, 'legacy-history.json'), OLD); // history as DuoCall ≤ 1.0.2 saved it
  check('start: old chat-history.json present', fs.existsSync(OLD));
  const app = await launch(); const A = await app.firstWindow();
  A.on('pageerror', (e) => console.log('A PAGEERROR', e));
  await A.waitForTimeout(1000);
  check('old history converted to chat-log.jsonl', fs.existsSync(LOG) && !fs.existsSync(OLD));
  await A.fill('#username', 'Host'); await A.click('#btnHost'); await A.waitForSelector('#call:not(.hidden)');
  const info = await A.evaluate(() => window.__duocall.hosting);
  const browser = await L.launchBrowser();
  const B = await (await browser.newContext({ permissions: ['microphone'] })).newPage();
  await B.goto(`${L.PAGE}?server=127.0.0.1:${info.port}&room=${info.room}`);
  await B.fill('#username', 'Guest'); await B.click('details summary'); await B.fill('#password', info.password); await B.click('#btnJoinServer');
  await A.waitForFunction(() => [...window.__duocall.peers.values()].some((x) => x.clientId && x.fdc?.readyState === 'open'), null, { timeout: 15000 });
  await B.click('#btnChat'); await A.click('#btnChat');

  // pictures make history big: a new message must only append a little
  await B.setInputFiles('#fileInput', path.join(L.FIXTURES, 'photo.jpg'));
  await A.waitForFunction(() => [...window.__duocall.files.values()].some((f) => f.state === 'done' && f.size === 105818), null, { timeout: 30000 });
  await A.waitForTimeout(500);
  const size1 = fs.statSync(LOG).size;
  await B.fill('#chatInput', 'small message'); await B.press('#chatInput', 'Enter'); await A.waitForTimeout(600);
  const size2 = fs.statSync(LOG).size;
  check('a text message appends < 1 KB to the log', size2 - size1 > 0 && size2 - size1 < 1024, `${size2 - size1} bytes`);

  const fid = await A.evaluate(() => window.__duocall.chat.filter((m) => m.f && m.f.size === 105818).pop().id);
  check('host has the received photo on disk', fs.existsSync(path.join(ATT, fid)));
  // guest deletes the photo message
  await B.evaluate((id) => { window.confirm = () => true; deleteMessage(window.__duocall.chat.find((m) => m.id === id)); }, fid);
  await A.waitForTimeout(800);
  check('host shows "Message deleted"', (await A.textContent(`.msg[data-id="${fid}"] .msg-body`)) === 'Message deleted');
  check('host\'s received copy is deleted from disk', !fs.existsSync(path.join(ATT, fid)));

  // files limit: fake old attachments, 3 × 200 MB (sparse), then set 500 MB
  const fakes = ['old-aaaaaaaa1', 'old-aaaaaaaa2', 'old-aaaaaaaa3'];
  fakes.forEach((id, i) => {
    fs.mkdirSync(path.join(ATT, id), { recursive: true });
    const f = path.join(ATT, id, 'big.bin');
    fs.writeFileSync(f, ''); fs.truncateSync(f, 200 * 1024 * 1024);
    const t = new Date(Date.now() - (10 - i) * 86400000); fs.utimesSync(f, t, t);
  });
  await A.click('#btnLeave'); await A.click('#btnSettingsJoin');
  await A.selectOption('#filesLimit', '500'); await A.waitForTimeout(800);
  await A.click('#btnSettingsJoin').catch(() => {}); await A.evaluate(() => renderStorage()); await A.waitForTimeout(300);
  console.log('  storage line:', await A.textContent('#storageUsed'));
  await A.screenshot({ path: path.join(__dirname, 'out', 'el-settings.png') });
  const left = fakes.filter((id) => fs.existsSync(path.join(ATT, id)));
  const total = require('child_process').execSync(`du -sb --apparent-size ${ATT}`).toString().split('\t')[0] / 1048576;
  check('500 MB limit: oldest removed first, folder now under 500 MB', JSON.stringify(left) === JSON.stringify(fakes.slice(fakes.length - left.length)) && total <= 500, `${JSON.stringify(left)} total ${total.toFixed(0)} MB`);
  check('limit saved', JSON.parse(await A.evaluate(() => window.duocall.storeGet('duocall'))).filesLimit === '500');
  await A.selectOption('#filesLimit', '2048');
  fakes.forEach((id) => fs.rmSync(path.join(ATT, id), { recursive: true, force: true }));

  // restart: history from the log, deleted message stays deleted
  await browser.close(); await app.close();
  const app2 = await launch(); const A2 = await app2.firstWindow(); await A2.waitForTimeout(1000);
  const st = await A2.evaluate((id) => { const m = window.__duocall.chat.find((x) => x.id === id); return [window.__duocall.chat.length, m && m.d > 0, window.__duocall.chat.some((x) => x.x === 'small message')]; }, fid);
  check('after restart: history loaded, deletion kept', st[1] && st[2], JSON.stringify(st));
  const lines = fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).length;
  check('log compacted on start (one line per message)', lines === st[0], `${lines} lines / ${st[0]} messages`);
  await app2.close();
  L.done();
})().catch((e) => { console.error(e); process.exit(1); });
