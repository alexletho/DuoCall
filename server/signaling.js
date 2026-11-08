// DuoCall signaling server: rooms of up to MAX_PEERS people, relays WebRTC signaling.
// Media never passes through here — every pair of participants connects directly (mesh).
//
// Protocol v2:
//   → {type:'join', v:2, room, password}
//   ← {type:'joined', id, peers:[id, …]}      to the newcomer (ids of people already inside)
//   ← {type:'peer-joined', id}                 to everyone else
//   ← {type:'peer-left', id}
//   → {…, to:id}  relayed to that peer as {…, from:myId}; without `to` — to everyone else.
// The same file is used by the app (embedded server) and by ../server (standalone).
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PROTOCOL = 2;
const MAX_PEERS = 3;

function createSignalingServer({ port, password = '', log = () => {}, host = '0.0.0.0' }) {
  const rooms = new Map(); // room -> Map<id, ws>
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('DuoCall signaling\n');
  });
  const wss = new WebSocketServer({ server, maxPayload: 1024 * 1024 });
  const send = (ws, msg) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));

  function leave(ws) {
    const peers = ws.room && rooms.get(ws.room);
    if (!peers) return;
    peers.delete(ws.id);
    for (const p of peers.values()) send(p, { type: 'peer-left', id: ws.id });
    if (!peers.size) rooms.delete(ws.room);
    log(`leave room=${ws.room} (${peers.size}/${MAX_PEERS})`);
    ws.room = null;
  }

  wss.on('connection', (ws, req) => {
    ws.isAlive = true;
    ws.id = crypto.randomBytes(6).toString('hex');
    ws.on('pong', () => (ws.isAlive = true));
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
        if (password && msg.password !== password) {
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
    ws.on('close', () => leave(ws));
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
          for (const ws of wss.clients) ws.terminate();
          wss.close();
          server.close(() => r());
        }),
      });
    });
  });
}

module.exports = { createSignalingServer, MAX_PEERS, PROTOCOL };
