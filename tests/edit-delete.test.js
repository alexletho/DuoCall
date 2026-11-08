// Edit / delete / notes / message sounds / paused timers (browser, 3 people).
const path = require('path');
const L = require('./lib');
const { chromium } = L;
const { check } = L;
(async () => {
  const browser = await L.launchBrowser();
  const mk = async (name) => { const p = await (await browser.newContext({ permissions: ['microphone', 'camera'], viewport: { width: 1280, height: 800 } })).newPage(); p.name = name; p.on('pageerror', (e) => console.log(name, 'PAGEERROR', e)); return p; };
  const A = await mk('Anya'), B = await mk('Borya'), C = await mk('Vanya');
  let room;
  const join = async (p) => {
    await p.goto(`${L.PAGE}?server=${L.SIGNAL}&room=${room}`);
    await p.fill('#username', p.name); await p.click('details summary');
    await p.evaluate(() => { window.__duocall.soundLog = []; });
    await p.click('#btnJoinServer');
  };
  const waitPeers = (p, n) => p.waitForFunction((n) => [...window.__duocall.peers.values()].filter((x) => x.clientId && x.dc?.readyState === 'open').length === n && window.__duocall.peers.size === n, n, { timeout: 20000 });
  const openChat = async (p) => { if (await p.isHidden('#chat')) await p.click('#btnChat'); };
  const say = async (p, t) => { await openChat(p); await p.fill('#chatInput', t); await p.press('#chatInput', 'Enter'); await p.waitForTimeout(400); };
  const bodies = async (p) => { await openChat(p); return (await p.$$eval('#chatList .msg .msg-body', (b) => b.map((x) => x.textContent))).join(' | '); };
  const idOf = (p, x) => p.evaluate((x) => window.__duocall.chat.find((m) => m.x === x || m.o === x)?.id, x);
  const sounds = (p) => p.evaluate(() => { const s = window.__duocall.soundLog.join(','); window.__duocall.soundLog = []; return s; });
  const leave = async (p) => { await p.click('#btnLeave'); await p.waitForTimeout(800); };
  room = 'ed' + Date.now();
  await join(A); await join(B); await waitPeers(A, 1); await waitPeers(B, 1);
  await openChat(A); await openChat(B);

  console.log('sounds');
  await sounds(A); await sounds(B);
  await say(A, 'hello wrold');
  check('sender hears "send" pop', (await sounds(A)) === 'send');
  check('receiver hears "message" chime (chat open and focused too)', (await sounds(B)) === 'message');

  console.log('edit');
  const id1 = await idOf(A, 'hello wrold');
  await A.hover(`.msg[data-id="${id1}"]`);
  await A.click(`.msg[data-id="${id1}"] .msg-tool[title="Edit"]`);
  await A.fill(`.msg[data-id="${id1}"] .msg-edit`, 'hello world');
  await A.press(`.msg[data-id="${id1}"] .msg-edit`, 'Enter');
  await B.waitForTimeout(400);
  check('B sees edited text', (await bodies(B)) === 'hello world', await bodies(B));
  check('"edited · see original" under it', (await B.textContent(`.msg[data-id="${id1}"] .msg-edited`)) === 'edited · see original');
  await B.click(`.msg[data-id="${id1}"] .msg-edited`);
  check('click shows original', (await B.textContent(`.msg[data-id="${id1}"] .msg-original`)) === 'Originalhello wrold', await B.textContent(`.msg[data-id="${id1}"] .msg-original`));
  check('B has no Edit/Delete on A\'s message', (await B.$$(`.msg[data-id="${id1}"] .msg-tool[title="Edit"], .msg[data-id="${id1}"] .msg-tool[title^="Delete"]`)).length === 0);
  check('Esc cancels an edit', await (async () => {
    await A.hover(`.msg[data-id="${id1}"]`); await A.click(`.msg[data-id="${id1}"] .msg-tool[title="Edit"]`);
    await A.fill(`.msg[data-id="${id1}"] .msg-edit`, 'nope'); await A.press(`.msg[data-id="${id1}"] .msg-edit`, 'Escape');
    await B.waitForTimeout(300); return (await bodies(A)) === 'hello world' && (await bodies(B)) === 'hello world';
  })());
  // B forges an edit + delete of A's message
  await B.evaluate((id) => { for (const p of window.__duocall.peers.values()) { p.dc.send(JSON.stringify({ type: 'edit', id, x: 'HACKED', e: Date.now() + 1e6 })); p.dc.send(JSON.stringify({ type: 'del', id, d: Date.now() + 1e6 })); } }, id1);
  await A.waitForTimeout(400);
  check('A ignores B editing/deleting A\'s message', (await bodies(A)) === 'hello world');

  console.log('delete');
  await say(A, 'oops secret');
  const id2 = await idOf(A, 'oops secret');
  await B.hover(`.msg[data-id="${id2}"]`); await B.click(`.msg[data-id="${id2}"] .msg-tool[title="React"]`); await B.click('#reactPicker button:nth-child(1)');
  await A.waitForTimeout(300);
  A.once('dialog', (d) => d.accept());
  await A.hover(`.msg[data-id="${id2}"]`); await A.click(`.msg[data-id="${id2}"] .msg-tool[title^="Delete"]`);
  await B.waitForTimeout(400);
  check('B sees "Message deleted"', (await B.textContent(`.msg[data-id="${id2}"] .msg-body`)) === 'Message deleted');
  check('text and reactions are gone from B\'s storage', await B.evaluate((id) => { const m = window.__duocall.chat.find((x) => x.id === id); return m.x === '' && !m.r && m.d > 0; }, id2));
  check('no tools on a deleted message', (await B.$$(`.msg[data-id="${id2}"] .msg-tool`)).length === 0);

  console.log('offline friend gets edits and deletes later');
  await say(A, 'will delete'); await say(A, 'will edit');
  const id3 = await idOf(A, 'will delete'), id4 = await idOf(A, 'will edit');
  await leave(B); await waitPeers(A, 0).catch(() => {});
  await A.evaluate(([d, e]) => { const s = window.__duocall; const m3 = s.chat.find((x) => x.id === d); const m4 = s.chat.find((x) => x.id === e);
    window.confirm = () => true; deleteMessage(m3); editMessage(m4, 'edited offline'); }, [id3, id4]);
  await join(B); await waitPeers(B, 1); await B.waitForTimeout(1000);
  check('B now sees the deletion', (await B.textContent(`.msg[data-id="${id3}"] .msg-body`)) === 'Message deleted');
  check('B now sees the edit', (await B.textContent(`.msg[data-id="${id4}"] .msg-body`)) === 'edited offline');

  console.log('notes when people join / leave');
  await join(C); await waitPeers(C, 2); await waitPeers(A, 2); await A.waitForTimeout(500);
  check('join note in chat', (await A.textContent('.chat-note')) === "New chat with Borya and Vanya. Your chat with Borya comes back when it's just you again.", await A.textContent('.chat-note').catch(() => 'none'));
  await leave(C); await waitPeers(A, 1); await A.waitForTimeout(400);
  check('leave note in chat', (await A.textContent('.chat-note')) === "Vanya left. You're back in your chat with Borya.", await A.textContent('.chat-note').catch(() => 'none'));
  check('A+B messages are back above the note', (await bodies(A)).startsWith('hello world'));
  await say(A, 'after note');
  check('new messages go below the note', await A.evaluate(() => { const l = [...document.querySelectorAll('#chatList > *')]; return l.indexOf(document.querySelector('.chat-note')) < l.length - 1 && l[l.length - 1].textContent.includes('after note'); }));
  await A.screenshot({ path: path.join(__dirname, 'out', 'edit-A.png') });
  await openChat(B); await B.click(`.msg[data-id="${id1}"] .msg-edited`); await B.hover(`.msg[data-id="${id1}"]`);
  await B.screenshot({ path: path.join(__dirname, 'out', 'edit-B.png') });

  console.log('sounds switch');
  await A.evaluate(() => { const c = document.getElementById('msgSounds'); c.checked = false; c.dispatchEvent(new Event('change')); });
  await sounds(A); await say(A, 'quiet'); await say(B, 'quiet too');
  check('message sounds off → silent', (await sounds(A)) === '');

  console.log('timers pause when the window is hidden');
  const t = await A.evaluate(async () => {
    const before = !!window.__duocall.levelTimer;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
    const hidden = !!window.__duocall.levelTimer;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    document.dispatchEvent(new Event('visibilitychange'));
    return [before, hidden, !!window.__duocall.levelTimer];
  });
  check('running → paused → running', JSON.stringify(t) === '[true,false,true]', JSON.stringify(t));

  await browser.close();
  L.done();
})().catch((e) => { console.error(e); process.exit(1); });
