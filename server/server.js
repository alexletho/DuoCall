// DuoCall signaling server: rooms of max 2 people, relays WebRTC signaling messages.
// Media never passes through here — it goes peer-to-peer (or via TURN).
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 8080;
const PASSWORD = process.env.DUOCALL_PASSWORD || ''; // optional shared secret

const rooms = new Map(); // roomName -> Set<ws>

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('DuoCall signaling server is running\n');
});

const wss = new WebSocketServer({ server, maxPayload: 256 * 1024 });

function send(ws, msg) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function leave(ws) {
  const peers = ws.room && rooms.get(ws.room);
  if (!peers) return;
  peers.delete(ws);
  for (const p of peers) send(p, { type: 'peer-left' });
  if (peers.size === 0) rooms.delete(ws.room);
  log(`leave room="${ws.room}" (${peers.size} left)`);
  ws.room = null;
}

function log(s) {
  console.log(new Date().toISOString(), s);
}

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'join') {
      if (ws.room) return;
      const name = String(msg.room || '').trim().slice(0, 64);
      if (!name) return send(ws, { type: 'error', error: 'no-room' });
      if (PASSWORD && msg.password !== PASSWORD) {
        send(ws, { type: 'error', error: 'bad-password' });
        return ws.close();
      }
      let peers = rooms.get(name);
      if (!peers) rooms.set(name, (peers = new Set()));
      if (peers.size >= 2) {
        send(ws, { type: 'error', error: 'room-full' });
        return ws.close();
      }
      ws.room = name;
      peers.add(ws);
      // "host" = was already in the room, creates the offer. "guest" = answers.
      send(ws, { type: 'joined', peers: peers.size - 1 });
      for (const p of peers) if (p !== ws) send(p, { type: 'peer-joined' });
      log(`join room="${name}" from ${req.socket.remoteAddress} (${peers.size}/2)`);
      return;
    }

    if (msg.type === 'leave') return leave(ws);

    // Everything else (offer/answer/ice/state) is relayed to the other peer.
    if (!ws.room) return;
    for (const p of rooms.get(ws.room) || []) if (p !== ws) send(p, msg);
  });

  ws.on('close', () => leave(ws));
});

// Drop dead connections so the room frees up.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 15000);

server.listen(PORT, () => log(`DuoCall signaling on :${PORT}${PASSWORD ? ' (password protected)' : ''}`));
