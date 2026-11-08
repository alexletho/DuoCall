// Separate conversations: A+B, A+C, A+B+C must not see each other's history.
const path = require('path');
const L = require('./lib');
const { chromium } = L;
const { check } = L;
(async () => {
  const browser = await L.launchBrowser();
  const mk = async (name) => {
    const ctx = await browser.newContext({ permissions: ['microphone', 'camera'], viewport: { width: 1280, height: 800 } });
    const p = await ctx.newPage();
    p.on('pageerror', (e) => console.log(`[${name}] PAGEERROR ${e}`));
    p.on('console', (m) => m.type() === 'error' && console.log(`[${name}] ${m.text()}`));
    p.name = name;
    await p.goto(L.PAGE);
    await p.fill('#username', name);
    return p;
  };
  const join = async (p, room) => {
    await p.goto(`${L.PAGE}?server=${L.SIGNAL}&room=${room}`);
    await p.fill('#username', p.name);
    await p.click('details summary'); await p.click('#btnJoinServer');
  };
  const conn = (p, n) => p.waitForFunction((n) => [...window.__duocall.peers.values()].filter((x) => x.clientId && x.fdc?.readyState === 'open').length === n, n, { timeout: 20000 }).catch(async (e) => { console.log(p.name, await p.evaluate(() => JSON.stringify([...window.__duocall.peers.values()].map((x) => [x.clientId, x.connected, x.dc?.readyState, x.fdc?.readyState])) + " status=" + document.getElementById("status").textContent + " err=" + document.getElementById("joinError").textContent)); throw e; });
  const say = async (p, text) => { await p.fill('#chatInput', text); await p.press('#chatInput', 'Enter'); await p.waitForTimeout(300); };
  const shown = (p) => p.$$eval('#chatList .msg .msg-body', (b) => b.map((x) => x.textContent));
  const stored = (p) => p.evaluate(() => window.__duocall.chat.map((m) => m.x));
  const leave = async (...ps) => { for (const p of ps) { await p.click('#btnLeave'); } await ps[0].waitForTimeout(300); };
  const openChat = async (p) => { if (await p.isHidden('#chat')) await p.click('#btnChat'); };

  const A = await mk('Anya'), B = await mk('Borya'), C = await mk('Vanya');
  const room = (s) => s + Date.now();

  // 1. A + B
  let r = room('ab');
  await join(A, r); await join(B, r); await conn(A, 1); await conn(B, 1);
  await openChat(A); await openChat(B);
  await say(A, 'hi Borya'); await say(B, 'hi Anya');
  check('A+B see their chat', JSON.stringify(await shown(B)) === '["hi Borya","hi Anya"]', JSON.stringify(await shown(B)));
  check('chat header names the friend', (await A.textContent('#chatWith')) === 'with Borya', await A.textContent('#chatWith'));
  await leave(A, B);

  // 2. A + C: C must get nothing of A+B, A must not show it
  r = room('ac');
  await join(A, r); await join(C, r); await conn(A, 1); await conn(C, 1);
  await openChat(A); await openChat(C); await C.waitForTimeout(800);
  check('C got none of A+B history', (await stored(C)).length === 0, JSON.stringify(await stored(C)));
  check('A shows empty chat with C', (await shown(A)).length === 0, JSON.stringify(await shown(A)));
  await say(A, 'hi Vanya'); await say(C, 'yo');
  check('A+C chat', JSON.stringify(await shown(A)) === '["hi Vanya","yo"]', JSON.stringify(await shown(A)));
  await leave(A, C);

  // 3. A + B again: only their history
  r = room('ab2');
  await join(A, r); await join(B, r); await conn(A, 1); await conn(B, 1);
  await openChat(A); await openChat(B); await B.waitForTimeout(800);
  check('A sees only A+B chat', JSON.stringify(await shown(A)) === '["hi Borya","hi Anya"]', JSON.stringify(await shown(A)));
  check('B never got A+C messages', !(await stored(B)).some((x) => /Vanya|yo/.test(x)), JSON.stringify(await stored(B)));

  // 4. B deletes the chat, A syncs it back (only A+B)
  B.once('dialog', (d) => d.accept());
  await B.click('#btnChatClear');
  check('B cleared', (await stored(B)).length === 0);
  await leave(A, B);
  r = room('ab3');
  await join(A, r); await join(B, r); await conn(A, 1); await conn(B, 1);
  await openChat(A); await openChat(B); await B.waitForTimeout(800);
  check('B re-synced A+B history only', JSON.stringify(await stored(B)) === '["hi Borya","hi Anya"]', JSON.stringify(await stored(B)));

  // 5. C joins A+B mid-call
  await say(A, 'Vanya is coming');
  await join(C, r); await conn(A, 2); await conn(B, 2); await conn(C, 2);
  await openChat(C); await C.waitForTimeout(800);
  check('C sees nothing from before', (await shown(C)).length === 0, JSON.stringify(await shown(C)));
  check('C stores nothing private', (await stored(C)).every((x) => ['hi Vanya', 'yo'].includes(x)), JSON.stringify(await stored(C)));
  check('A switched to the new 3-person chat', (await shown(A)).length === 0, JSON.stringify(await shown(A)));
  check('header with both', (await C.textContent('#chatWith')).includes('&'), await C.textContent('#chatWith'));
  await say(C, 'hello all'); await A.waitForTimeout(300);
  check('group message reaches A and B', (await shown(A)).includes('hello all') && (await shown(B)).includes('hello all'));
  // reaction on a group message
  const gid = await A.evaluate(() => window.__duocall.chat.find((m) => m.x === 'hello all').id);
  await A.hover(`.msg[data-id="${gid}"]`); await A.click(`.msg[data-id="${gid}"] .msg-tool[title="React"]`); await A.click('#reactPicker button:nth-child(1)');
  await C.waitForTimeout(400);
  check('reaction reaches C', (await C.$$eval(`.msg[data-id="${gid}"] .react-chip`, (c) => c.map((x) => x.textContent))).join() === '👍 1');
  // C asks for a file id that belongs to A+B: must be refused
  const abId = await A.evaluate(() => window.__duocall.chat.find((m) => m.x === 'hi Borya').id);
  const leaked = await C.evaluate((id) => new Promise((res) => {
    let got = false;
    for (const p of window.__duocall.peers.values()) {
      const old = p.fdc.onmessage;
      p.fdc.onmessage = (e) => { if (typeof e.data === 'string' && e.data.includes(id)) got = true; old(e); };
      p.fdc.send(JSON.stringify({ type: 'file-req', id }));
      p.dc.send(JSON.stringify({ type: 'chat-have', ids: [], since: 0 }));
    }
    setTimeout(() => res(got), 1000);
  }), abId);
  check('file-req for another chat ignored', !leaked);
  check('chat-have from C still returns nothing private', (await stored(C)).every((x) => ['hi Vanya', 'yo', 'hello all'].includes(x)), JSON.stringify(await stored(C)));
  await C.click('#btnLeave'); await A.waitForTimeout(800);
  check('after C leaves, A is back in A+B chat', JSON.stringify(await shown(A)) === '["hi Borya","hi Anya","Vanya is coming"]', JSON.stringify(await shown(A)));
  await leave(A, B);

  // 6. legacy migration (pre-1.0.1 history without conversations)
  const res = await A.evaluate(() => {
    const me = window.__duocall.clientId;
    const list = [
      { id: '1', a: 'bob', n: 'B', t: 1, x: 'b1' },
      { id: '2', a: me, n: 'A', t: 2, x: 'a-near-bob' },
      { id: '3', a: 'cat', n: 'C', t: 100, x: 'c1' },
      { id: '4', a: me, n: 'A', t: 99, x: 'a-near-cat' },
      { id: '5', a: me, n: 'A', t: 101, x: 'a-near-cat2' },
    ].sort((x, y) => x.t - y.t);
    migrateLegacy(list);
    const k = (o) => groupKey([me, o]);
    return list.map((m) => m.g === k('bob') ? 'bob' : m.g === k('cat') ? 'cat' : m.g).join(',');
  });
  check('legacy history split by friend', res === 'bob,bob,cat,cat,cat', res);

  await browser.close();
  L.done();
})().catch((e) => { console.error(e); process.exit(1); });
