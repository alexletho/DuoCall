// Join/leave combinations with A = host (Electron app), B and C = guests (browser).
const path = require('path');
const L = require('./lib');
const { chromium, _electron } = L;
const { check } = L;
const step = (s) => console.log('\n' + s);
const UD = L.tmpDir('app');
const launch = (env = {}) => L.launchElectron({ userData: env.DUOCALL_USER_DATA || UD, env });

(async () => {
  const app = await launch();
  const A = await app.firstWindow(); A.name = 'A';
  const browser = await L.launchBrowser();
  const mk = async (name) => { const p = await (await browser.newContext({ permissions: ['microphone', 'camera'] })).newPage(); p.name = name; p.on('pageerror', (e) => console.log(name, 'PAGEERROR', e)); return p; };
  const B = await mk('B'), C = await mk('C');
  for (const p of [A]) p.on('pageerror', (e) => console.log('A PAGEERROR', e));
  let info;
  const host = async () => {
    await A.evaluate(() => { window.__duocall.soundLog = []; });
    await A.fill('#username', 'Anya'); await A.click('#btnHost'); await A.waitForSelector('#call:not(.hidden)');
    await A.waitForFunction(() => window.__duocall.soundLog.length, null, { timeout: 5000 });
    await A.waitForTimeout(300);
    info = await A.evaluate(() => window.__duocall.hosting);
  };
  const join = async (p, name) => {
    await p.goto(`${L.PAGE}?server=127.0.0.1:${info.port}&room=${info.room}`);
    await p.fill('#username', name); await p.click('details summary'); await p.fill('#password', info.password);
    await p.evaluate(() => { window.__duocall.soundLog = []; });
    await p.click('#btnJoinServer');
  };
  const peers = (p) => p.evaluate(() => [...window.__duocall.peers.values()].filter((x) => x.clientId && x.dc?.readyState === 'open').map((x) => x.remote.name || '?').sort().join(','));
  const waitPeers = (p, n) => p.waitForFunction((n) => [...window.__duocall.peers.values()].filter((x) => x.clientId && x.dc?.readyState === 'open').length === n && window.__duocall.peers.size === n, n, { timeout: 20000 });
  const openChat = async (p) => { if (await p.isHidden('#chat')) await p.click('#btnChat'); };
  const say = async (p, t) => { await openChat(p); await p.fill('#chatInput', t); await p.press('#chatInput', 'Enter'); await p.waitForTimeout(400); };
  const shown = async (p) => { await openChat(p); return (await p.$$eval('#chatList .msg .msg-body', (b) => b.map((x) => x.textContent))).join(' | '); };
  const sounds = (p) => p.evaluate(() => { const s = window.__duocall.soundLog.filter((k) => k !== 'message' && k !== 'send').join(','); window.__duocall.soundLog = []; return s; });
  const status = (p) => p.textContent('#status');
  const leave = async (p) => { await p.click('#btnLeave'); await p.waitForTimeout(900); };

  step('1. A starts a room');
  await host();
  check('A hears the "room open" chime', (await sounds(A)) === 'open');

  step('2. B joins → A+B chat');
  await join(B, 'Borya'); await waitPeers(A, 1); await waitPeers(B, 1);
  check('A hears "join"', (await sounds(A)) === 'join');
  check('B hears "join"', (await sounds(B)) === 'join');
  await say(A, 'ab: secret for Borya'); await say(B, 'ab: ok');
  check('A+B see their chat', (await shown(B)) === 'ab: secret for Borya | ab: ok', await shown(B));
  check('header', (await A.textContent('#chatWith')) === 'with Borya');

  step('3. C joins A+B');
  await join(C, 'Vanya'); await waitPeers(C, 2); await waitPeers(A, 2); await waitPeers(B, 2);
  await C.waitForTimeout(800);
  { const a = await sounds(A), b = await sounds(B); check('A and B hear "join"', a === 'join' && b === 'join', a + ' / ' + b); }
  check('C hears one "join" (not two)', (await sounds(C)) === 'join');
  check('C sees an empty, new 3-person chat', (await shown(C)) === '', await shown(C));
  check('C received none of the A+B messages', (await C.evaluate(() => window.__duocall.chat.length)) === 0);
  check('A and B switch to the new 3-person chat (empty)', (await shown(A)) === '' && (await shown(B)) === '', await shown(A));
  check('A gets a note about it', (await A.$$eval('.toast', (t) => t.map((x) => x.textContent).join())).includes('comes back'));
  check('header for C: with both', /Anya/.test(await C.textContent('#chatWith')) && /Borya/.test(await C.textContent('#chatWith')), await C.textContent('#chatWith'));
  await say(C, 'abc: hi all');
  check('everyone gets the group message', (await shown(A)) === 'abc: hi all' && (await shown(B)) === 'abc: hi all');

  step('4. C leaves (A+B remain)');
  await leave(C); await waitPeers(A, 1); await waitPeers(B, 1); await A.waitForTimeout(300);
  check('A and B hear "leave"', (await sounds(A)) === 'leave' && (await sounds(B)) === 'leave');
  check('A and B are back in their A+B chat', (await shown(A)) === 'ab: secret for Borya | ab: ok' && (await shown(B)) === 'ab: secret for Borya | ab: ok', await shown(A));
  check('header back to Borya', (await A.textContent('#chatWith')) === 'with Borya');

  step('5. C comes back');
  await join(C, 'Vanya'); await waitPeers(C, 2); await waitPeers(A, 2); await C.waitForTimeout(800);
  check('C gets the 3-person history back, nothing from A+B', (await shown(C)) === 'abc: hi all', await shown(C));

  step('6. B leaves, A+C remain');
  await leave(B); await waitPeers(A, 1); await waitPeers(C, 1); await A.waitForTimeout(300);
  check('A and C get a new A+C chat (empty)', (await shown(A)) === '' && (await shown(C)) === '', `${await shown(A)} / ${await shown(C)}`);
  await say(C, 'ac: just us');
  check('A+C chat works', (await shown(A)) === 'ac: just us');
  check('header with Vanya', (await A.textContent('#chatWith')) === 'with Vanya');

  step('7. B returns (3 people again)');
  await join(B, 'Borya'); await waitPeers(B, 2); await waitPeers(A, 2); await B.waitForTimeout(800);
  check('B sees the 3-person history, not the A+C one', (await shown(B)) === 'abc: hi all', await shown(B));
  check('B never got "ac: just us"', !(await B.evaluate(() => window.__duocall.chat.some((m) => m.x.startsWith('ac:')))));

  step('8. Host A leaves, B+C remain');
  await sounds(B); await sounds(C);
  await leave(A); await B.waitForTimeout(1500);
  check('B and C still connected to each other', (await peers(B)) === 'Vanya' && (await peers(C)) === 'Borya', `${await peers(B)} / ${await peers(C)}`);
  check('B and C hear "leave"', (await sounds(B)) === 'leave' && (await sounds(C)) === 'leave');
  check('status explains', /room closed to new people/.test(await status(B)), await status(B));
  check('toast explains', (await B.$$eval('.toast', (t) => t.map((x) => x.textContent).join())).includes('host left'));
  await say(B, 'bc: still here');
  check('B+C can chat (new B+C chat)', (await shown(C)) === 'bc: still here', await shown(C));
  check('B+C chat is its own conversation', (await C.textContent('#chatWith')) === 'with Borya');

  step('9. C leaves too → B is alone in a closed room');
  await leave(C); await B.waitForTimeout(2500);
  check('B sees nobody', (await peers(B)) === '', await peers(B));
  check('B hears "leave"', (await sounds(B)) === 'leave');
  check('status: room closed', /Room closed/.test(await status(B)), await status(B));
  check('placeholder says how to continue', /start a new one/.test(await B.textContent('#placeholderText')));
  await leave(B);

  step('10. A starts a new room, B joins again');
  await host(); await join(B, 'Borya'); await waitPeers(A, 1); await waitPeers(B, 1); await B.waitForTimeout(800);
  check('A+B history is back, nothing from other chats', (await shown(A)) === 'ab: secret for Borya | ab: ok', await shown(A));

  step('11. Sounds can be turned off');
  await A.evaluate(() => { const c = document.getElementById('callSounds'); c.checked = false; c.dispatchEvent(new Event('change')); });
  const off = await A.evaluate(() => !document.getElementById('callSounds').checked);
  await sounds(A);
  await join(C, 'Vanya'); await waitPeers(A, 2); await A.waitForTimeout(500);
  check('switch off → no chime', off && (await sounds(A)) === '');
  check('setting saved', await A.evaluate(() => JSON.parse(window.duocall.storeGet('duocall')).sounds === false));
  await A.evaluate(() => { const c = document.getElementById('callSounds'); c.checked = true; c.dispatchEvent(new Event('change')); });
  await A.screenshot({ path: path.join(__dirname, 'out', 'cases-A.png') });
  await A.click('#btnSound'); await A.waitForTimeout(300);
  await A.screenshot({ path: path.join(__dirname, 'out', 'cases-sound.png') });

  await browser.close(); await app.close();
  L.done();
})().catch((e) => { console.error(e); process.exit(1); });
