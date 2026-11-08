// 1.0.4 browser tests: replies, push to talk, friend volume, auto-reconnect.
const path = require('path');
const L = require('./lib');
const { chromium } = L;
const { spawn } = require('child_process');
const { check } = L;
const PORT = 8097;
let srv;
const startServer = () => new Promise((res) => {
  srv = spawn(process.execPath, [path.join(L.ROOT, 'server', 'server.js')], { env: { ...process.env, PORT: String(PORT) } });
  srv.stdout.on('data', (d) => { if (/signaling on/.test(d)) res(); });
});
(async () => {
  await startServer();
  const browser = await L.launchBrowser();
  const mk = async (name) => { const p = await (await browser.newContext({ permissions: ['microphone', 'camera'], viewport: { width: 1280, height: 800 } })).newPage(); p.name = name; p.on('pageerror', (e) => console.log(name, 'PAGEERROR', e)); return p; };
  const A = await mk('Anya'), B = await mk('Borya');
  const room = 'f' + Date.now();
  const join = async (p) => {
    await p.goto(`${L.PAGE}?server=localhost:${PORT}&room=${room}`);
    await p.fill('#username', p.name); await p.click('details summary'); await p.click('#btnJoinServer');
  };
  const waitPeers = (p, n, t = 20000) => p.waitForFunction((n) => [...window.__duocall.peers.values()].filter((x) => x.clientId && x.dc?.readyState === 'open').length === n, n, { timeout: t });
  const openChat = async (p) => { if (await p.isHidden('#chat')) await p.click('#btnChat'); };
  const say = async (p, t) => { await openChat(p); await p.fill('#chatInput', t); await p.press('#chatInput', 'Enter'); await p.waitForTimeout(400); };
  const idOf = (p, x) => p.evaluate((x) => window.__duocall.chat.find((m) => m.x === x)?.id, x);
  await join(A); await join(B); await waitPeers(A, 1); await waitPeers(B, 1);

  console.log('replies');
  await say(A, 'pizza tonight?');
  const id = await idOf(B, 'pizza tonight?');
  await openChat(B);
  await B.hover(`.msg[data-id="${id}"]`); await B.click(`.msg[data-id="${id}"] .msg-tool[title="Reply"]`);
  check('reply bar shows the message', (await B.textContent('#replyBar')).includes('pizza tonight?') && (await B.isVisible('#replyBar')));
  await B.fill('#chatInput', 'yes!'); await B.press('#chatInput', 'Enter'); await A.waitForTimeout(400);
  check('reply bar closes after sending', await B.isHidden('#replyBar'));
  const rid = await idOf(A, 'yes!');
  check('A sees the quote above the reply', (await A.textContent(`.msg[data-id="${rid}"] .msg-quote`)) === 'Youpizza tonight?', await A.textContent(`.msg[data-id="${rid}"] .msg-quote`));
  check('your own message is quoted as "You"', (await A.textContent(`.msg[data-id="${rid}"] .quote-name`)) === 'You');
  await A.evaluate((id) => editMessage(window.__duocall.chat.find((m) => m.id === id), 'pizza tomorrow?'), id);
  await A.evaluate((id) => rerenderMessage(window.__duocall.chat.find((m) => m.id === id)), id);
  await B.waitForTimeout(400);
  check('quote follows an edit (both sides)', (await A.textContent(`.msg[data-id="${rid}"] .quote-text`)) === 'pizza tomorrow?' && (await B.textContent(`.msg[data-id="${rid}"] .quote-text`)) === 'pizza tomorrow?');
  await A.evaluate((id) => { window.confirm = () => true; deleteMessage(window.__duocall.chat.find((m) => m.id === id)); }, id);
  await B.waitForTimeout(400);
  check('quote shows "Message deleted" after delete', (await B.textContent(`.msg[data-id="${rid}"] .quote-text`)) === 'Message deleted');
  // Esc cancels a reply
  await B.hover(`.msg[data-id="${rid}"]`); await B.click(`.msg[data-id="${rid}"] .msg-tool[title="Reply"]`);
  await B.press('#chatInput', 'Escape');
  check('Esc cancels the reply', await B.isHidden('#replyBar'));
  // click on a quote jumps + flashes
  for (let i = 0; i < 25; i++) await say(A, 'filler ' + i);
  await say(A, 'jump target');
  const jt = await idOf(A, 'jump target');
  for (let i = 0; i < 25; i++) await say(A, 'more ' + i);
  await B.hover(`.msg[data-id="${jt}"]`).catch(() => {});
  await B.evaluate((id) => startReply(window.__duocall.chat.find((m) => m.id === id)), jt);
  await B.fill('#chatInput', 'about that'); await B.press('#chatInput', 'Enter'); await B.waitForTimeout(300);
  const rid2 = await idOf(B, 'about that');
  await B.click(`.msg[data-id="${rid2}"] .msg-quote`); await B.waitForTimeout(700);
  check('click on quote scrolls to it and flashes', await B.evaluate((id) => { const e = document.querySelector(`.msg[data-id="${id}"]`); const r = e.getBoundingClientRect(); const l = document.getElementById('chatList').getBoundingClientRect(); return e.classList.contains('flash') && r.top >= l.top && r.bottom <= l.bottom; }, jt));
  await B.screenshot({ path: path.join(__dirname, 'out', 'f-reply.png') });

  console.log('friend volume');
  await A.click('#btnSound');
  check('volume menu lists Borya', (await A.textContent('#friendVols')).includes('Borya'));
  await A.$eval('#friendVols input', (i) => { i.value = '0.3'; i.dispatchEvent(new Event('input')); });
  check('Borya plays at 30%', await A.evaluate(() => [...window.__duocall.peers.values()][0].dom.voice.volume === 0.3));
  await A.click('#btnSound');
  check('remembered', await A.evaluate(() => Object.values(JSON.parse(localStorage.getItem('duocall-volumes'))).includes(0.3)));

  console.log('push to talk');
  const micOf = (p) => p.evaluate(() => [...window.__duocall.peers.values()][0].remote.mic);
  await A.click('#btnSettingsCall'); await A.click('label:has(#pttOn)'); await A.click('#settingsClose');
  await B.waitForTimeout(500);
  check('turning it on mutes the mic', (await micOf(B)) === false);
  await A.click('#stage', { position: { x: 50, y: 50 } }).catch(() => {});
  await A.keyboard.down('Space'); await B.waitForTimeout(500);
  check('holding Space → friend sees mic on', (await micOf(B)) === true);
  await A.keyboard.up('Space'); await B.waitForTimeout(500);
  check('release → mic off', (await micOf(B)) === false);
  await A.focus('#chatInput'); await A.keyboard.press('Space'); await B.waitForTimeout(300);
  check('typing a space in chat doesn\'t talk', (await micOf(B)) === false && (await A.inputValue('#chatInput')) === ' ');
  await A.fill('#chatInput', '');
  // change key to T
  await A.click('#btnSettingsCall'); await A.click('#pttKey'); await A.keyboard.press('KeyT');
  check('key picker shows T', (await A.textContent('#pttKey')) === 'T');
  await A.click('#settingsClose');
  await A.click('#stage', { position: { x: 50, y: 50 } }).catch(() => {});
  await A.keyboard.down('KeyT'); await B.waitForTimeout(400);
  const onT = await micOf(B);
  await A.keyboard.up('KeyT'); await B.waitForTimeout(400);
  check('new key T works', onT === true && (await micOf(B)) === false);
  check('M while push-to-talk shows a hint instead of unmuting', await (async () => { await A.keyboard.press('KeyM'); await B.waitForTimeout(300); return (await micOf(B)) === false && (await A.$$eval('.toast', (t) => t.map((x) => x.textContent).join())).includes('hold T'); })());
  check('settings saved', await A.evaluate(() => { const s = JSON.parse(localStorage.getItem('duocall')); return s.pttOn === true && s.pttKey === 'KeyT'; }));
  await A.click('#btnSettingsCall'); await A.click('label:has(#pttOn)'); await A.click('#settingsClose');

  console.log('own server stops while both still connected');
  srv.kill(); await A.waitForTimeout(1500);
  check('keep talking, banner says the server stopped', /room server stopped/.test(await A.textContent('#netText')) && await A.evaluate(() => !window.__duocall.net) && (await idOf(A, 'yes!')), await A.textContent('#netText'));
  await say(B, 'still here'); await A.waitForTimeout(300);
  check('chat still works directly', !!(await idOf(A, 'still here')));
  await A.click('#btnLeave'); await B.click('#btnLeave');
  await startServer();

  console.log('reconnect (your network / server gone, nobody to talk to directly)');
  await join(A); await waitPeers(A, 0).catch(() => {}); await A.waitForFunction(() => !!window.__duocall.ws);
  await A.evaluate(() => { window.__duocall.retryEverySec = 3; });
  srv.kill(); await A.waitForTimeout(1500);
  check('banner: connection lost + Retry now', (await A.isVisible('#netBanner')) && /^Connection lost/.test(await A.textContent('#netText')) && (await A.isVisible('#btnRetry')), await A.textContent('#netText'));
  await A.screenshot({ path: path.join(__dirname, 'out', 'f-lost.png') });
  await A.waitForFunction(() => !window.__duocall.net || window.__duocall.net.next == null, null, { timeout: 30000 });
  check('stops after 3 failed tries', await A.evaluate(() => window.__duocall.net?.tries === 3 && /Couldn't reconnect after 3 tries/.test(document.getElementById('netText').textContent)), await A.textContent('#netText'));
  await A.waitForTimeout(4000);
  check('no more automatic tries', await A.evaluate(() => window.__duocall.net.tries === 3));
  check('Retry now still offered', await A.isVisible('#btnRetry'));
  await startServer();
  await A.click('#btnRetry');
  await A.waitForFunction(() => !!window.__duocall.ws && !window.__duocall.net, null, { timeout: 15000 });
  check('Retry now → back in the room', await A.isHidden('#netBanner'), await A.textContent('#status'));
  await join(B); await waitPeers(A, 1); await waitPeers(B, 1);
  await say(B, 'back!');
  check('friend joins, same chat as before', (await idOf(A, 'back!')) && (await A.evaluate(() => window.__duocall.chat.some((m) => m.x === 'yes!'))));
  await B.click('#btnLeave');
  srv.kill(); await A.waitForTimeout(1000); await startServer();
  await A.waitForFunction(() => !!window.__duocall.ws && !window.__duocall.net, null, { timeout: 30000 });
  check('automatic retry gets back in by itself', true);

  await browser.close(); srv.kill();
  L.done();
})().catch((e) => { console.error(e); srv?.kill(); process.exit(1); });
