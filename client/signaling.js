// Embedded signaling server (same protocol as ../server/server.js): rooms of 2, relays messages.
const http = require('http');
const { WebSocketServer } = require('ws');

function createSignalingServer({ port, password = '', log = () => {} }) {
  const rooms = new Map();
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('DuoCall\n');
  });
  const wss = new WebSocketServer({ server, maxPayload: 256 * 1024 });
  const send = (ws, msg) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));

  function leave(ws) {
    const peers = ws.room && rooms.get(ws.room);
    if (!peers) return;
    peers.delete(ws);
    for (const p of peers) send(p, { type: 'peer-left' });
    if (!peers.size) rooms.delete(ws.room);
    ws.room = null;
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
        if (password && msg.password !== password) {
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
        send(ws, { type: 'joined', peers: peers.size - 1 });
        for (const p of peers) if (p !== ws) send(p, { type: 'peer-joined' });
        log(`join from ${req.socket.remoteAddress} (${peers.size}/2)`);
        return;
      }
      if (msg.type === 'leave') return leave(ws);
      if (!ws.room) return;
      for (const p of rooms.get(ws.room) || []) if (p !== ws) send(p, msg);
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
    server.listen(port, '0.0.0.0', () => {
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

module.exports = { createSignalingServer };
