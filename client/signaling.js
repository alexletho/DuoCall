// DuoCall signaling server: rooms of up to MAX_PEERS people, relays WebRTC signaling.
// Media never passes through here — every pair of participants connects directly (mesh).
//
// Protocol v3:
//   ← {type:'hello', v:3, nonce}              on connect
//   → {type:'join', v:3, room, proof}         proof = HMAC(SHA-256('duocall-v3-join|' + secret),
//                                              'join|' + room + '|' + nonce) — the secret itself
//                                              (invite key / server password) never travels
//   ← {type:'joined', id, peers:[id, …]}      to the newcomer (ids of people already inside)
//   ← {type:'peer-joined', id}                 to everyone else
//   ← {type:'peer-left', id, lost?}         lost: their connection to this server broke (they didn't
//                                              press Leave), so the direct call may still be fine
//   → {…, to:id}  relayed to that peer as {…, from:myId}; without `to` — to everyone else.
//   → {type:'ping'} ← {type:'pong'}          client keep-alive (spots a dead connection fast)
//   ← {type:'room-closed'}                   the host closed the room (not a network problem)
// Clients wrap everything they send to each other in AES-GCM boxes keyed by the same secret,
// so this server (and anyone on the network) can neither read nor alter offers/answers.
// The same file is used by the app (embedded server) and by ../server (standalone).
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PROTOCOL = 3;

function joinProof(secret, room, nonce) {
  const key = crypto.createHash('sha256').update('duocall-v3-join|' + secret).digest();
  return crypto.createHmac('sha256', key).update(`join|${room}|${nonce}`).digest('hex');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
const MAX_PEERS = 3;

function createSignalingServer({ port, password = '', log = () => {}, host = '0.0.0.0' }) {
  const rooms = new Map(); // room -> Map<id, ws>
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('DuoCall signaling\n');
  });
  const wss = new WebSocketServer({ server, maxPayload: 1024 * 1024 });
  const send = (ws, msg) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));

  function leave(ws, lost = false) {
    const peers = ws.room && rooms.get(ws.room);
    if (!peers) return;
    peers.delete(ws.id);
    for (const p of peers.values()) send(p, { type: 'peer-left', id: ws.id, ...(lost && { lost }) });
    if (!peers.size) rooms.delete(ws.room);
    log(`leave room=${ws.room} (${peers.size}/${MAX_PEERS})`);
    ws.room = null;
  }

  wss.on('connection', (ws, req) => {
    ws.isAlive = true;
    ws.id = crypto.randomBytes(6).toString('hex');
    ws.nonce = crypto.randomBytes(16).toString('base64url');
    ws.on('pong', () => (ws.isAlive = true));
    send(ws, { type: 'hello', v: PROTOCOL, nonce: ws.nonce, auth: !!password });
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === 'join') {
        if (ws.room) return;
        if ((msg.v || 1) < PROTOCOL) {
          send(ws, { type: 'error', error: 'old-version' });
          return ws.close();
        }
        const name = String(msg.room || '').trim().slice(0, 64);
        if (!name) return send(ws, { type: 'error', error: 'no-room' });
        if (password && !safeEqual(msg.proof, joinProof(password, name, ws.nonce))) {
          send(ws, { type: 'error', error: 'bad-password' });
          return ws.close();
        }
        let peers = rooms.get(name);
        if (!peers) rooms.set(name, (peers = new Map()));
        if (peers.size >= MAX_PEERS) {
          send(ws, { type: 'error', error: 'room-full', max: MAX_PEERS });
          return ws.close();
        }
        const existing = [...peers.keys()];
        ws.room = name;
        peers.set(ws.id, ws);
        send(ws, { type: 'joined', id: ws.id, peers: existing, max: MAX_PEERS });
        for (const id of existing) send(peers.get(id), { type: 'peer-joined', id: ws.id });
        log(`join room=${name} from ${req.socket.remoteAddress} (${peers.size}/${MAX_PEERS})`);
        return;
      }
      if (msg.type === 'leave') return leave(ws);
      if (msg.type === 'ping') return send(ws, { type: 'pong' });
      if (!ws.room) return;

      const peers = rooms.get(ws.room);
      if (!peers) return;
      const out = { ...msg, from: ws.id };
      if (msg.to) {
        const target = peers.get(msg.to);
        if (target) send(target, out);
      } else {
        for (const [id, p] of peers) if (id !== ws.id) send(p, out);
      }
    });
    ws.on('close', () => leave(ws, true));
  });

  const timer = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, 15000);

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve({
        port: server.address().port,
        close: () => new Promise((r) => {
          clearInterval(timer);
          // say goodbye first, so guests know the host left on purpose (no reconnecting)
          for (const ws of wss.clients) send(ws, { type: 'room-closed' });
          for (const ws of wss.clients) ws.close();
          setTimeout(() => { for (const ws of wss.clients) ws.terminate(); }, 300);
          wss.close();
          setTimeout(() => server.close(() => r()), 350);
        }),
      });
    });
  });
}

module.exports = { createSignalingServer, joinProof, MAX_PEERS, PROTOCOL };
