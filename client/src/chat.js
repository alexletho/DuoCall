'use strict';
// DuoCall chat: persistent history synced between participants, reactions, avatars and
// file attachments (up to 200 MB) — everything goes peer-to-peer over two DataChannels per
// connection: "chat" (JSON messages) and "files" (file transfers, so a big file never blocks
// the chat). Loaded after renderer.js and shares its globals (st, $, el, toast, …).
//
// Message: { id, a: author clientId, n: author name, t: ms, x: text,
//            f?: { name, size, mime, thumb? },           — attachment (content travels separately)
//            r?: { emoji: { clientId: [on 0|1, t, name] } } } — reactions, last write wins

const ATT_MAX = 200 * 1024 * 1024;
const CHUNK = 64 * 1024;              // DataChannel message size for file data
const READ_BLOCK = 1024 * 1024;       // read/write files in 1 MB blocks
const DC_HIGH = 8 * 1024 * 1024;      // pause sending above this much buffered data
const DC_LOW = 2 * 1024 * 1024;
const SYNC_BATCH = 180 * 1024;        // keep each sync message well under SCTP limits
const RENDER_PAGE = 150;              // messages rendered at once ("Show earlier" adds more)
// The first six are the original set (kept in this order for older history).
const REACTIONS = ['👍', '😂', '❤️', '🔥', '😮', '😢', '👎', '🤣', '😡', '🎉', '👏', '🙏',
  '💯', '🤔', '👀', '😎', '🥳', '😴', '🤯', '🤡', '💩', '🫡', '🍿', '🎮'];
const PROFILES_KEY = 'duocall-profiles';
const AVATAR_KEY = 'duocall-avatar';
const FILES_KEY = 'duocall-files';

st.profiles = {};        // clientId -> { n, av, t }
st.files = new Map();    // message id -> { state, path, blob, size, done, rate }
st.fileIndex = {};       // message id -> path on disk (app only), persisted
st.msgEls = new Map();   // message id -> rendered element
st.renderCount = RENDER_PAGE;
st.avatar = null;

const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
const openPeers = () => [...st.peers.values()].filter((p) => p.dc?.readyState === 'open');
const fmtSize = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;
const loadJSON = (k, d) => storeGet(k, d) ?? d;   // durable store (see renderer.js)
const saveJSON = (k, v) => storeSet(k, v);

// ---------------------------------------------------------------- persistence
// In the app the history is a file (see main.js); in a plain browser — localStorage.
async function loadChat() {
  let list = null;
  if (window.duocall?.chatLoad) list = await window.duocall.chatLoad().catch(() => null);
  if (!Array.isArray(list)) { try { list = JSON.parse(localStorage.getItem(CHAT_KEY)) || []; } catch { list = []; } }
  st.chat = Array.isArray(list) ? list.filter(validMsg).map(cleanMsg).sort((x, y) => x.t - y.t) : [];
  st.chatIds = new Set(st.chat.map((m) => m.id));
  st.profiles = loadJSON(PROFILES_KEY, {});
  st.fileIndex = loadJSON(FILES_KEY, {});
  st.avatar = loadJSON(AVATAR_KEY, null);
  showOwnAvatar();
}

function writeChat() {
  saveTimer = null;
  if (st.chat.length > CHAT_MAX) {
    st.chat = st.chat.slice(-CHAT_MAX);
    st.chatIds = new Set(st.chat.map((m) => m.id));
  }
  if (window.duocall?.chatSave) window.duocall.chatSave(st.chat).catch((e) => console.warn('chat save failed', e));
  else { try { localStorage.setItem(CHAT_KEY, JSON.stringify(st.chat)); } catch (e) { console.warn('chat save failed', e); } }
}

let saveTimer = null;
function saveChat() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(writeChat, 150); // coalesce bursts (history sync) into one write
}

function validMsg(m) {
  if (!m || typeof m.id !== 'string' || m.id.length > 64 || typeof m.x !== 'string' ||
    typeof m.t !== 'number' || !isFinite(m.t) || typeof m.a !== 'string') return false;
  if (m.f != null) {
    const f = m.f;
    if (typeof f !== 'object' || typeof f.name !== 'string' || !(f.size >= 0 && f.size <= ATT_MAX)) return false;
    if (f.thumb != null && !(typeof f.thumb === 'string' && f.thumb.startsWith('data:image/') && f.thumb.length < 400000)) return false;
  }
  return true;
}

function cleanReactions(r) {
  if (!r || typeof r !== 'object') return undefined;
  const out = {};
  for (const e of REACTIONS) {
    const byUser = r[e];
    if (!byUser || typeof byUser !== 'object') continue;
    for (const [cid, v] of Object.entries(byUser).slice(0, 10)) {
      if (cid.length > 64 || !Array.isArray(v) || typeof v[1] !== 'number') continue;
      (out[e] ||= {})[cid] = [v[0] ? 1 : 0, v[1], String(v[2] || '').slice(0, 32)];
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function cleanMsg(m) {
  const c = { id: m.id.slice(0, 64), a: m.a.slice(0, 64), n: String(m.n || '').slice(0, 32), t: m.t, x: m.x.slice(0, 4000) };
  if (m.f) {
    c.f = { name: m.f.name.slice(0, 160) || 'file', size: Math.floor(m.f.size), mime: String(m.f.mime || '').slice(0, 100) };
    if (m.f.thumb) c.f.thumb = m.f.thumb;
  }
  const r = cleanReactions(m.r);
  if (r) c.r = r;
  return c;
}

// Version of a message's reactions: the newest change. Used to sync reactions on messages
// both sides already have.
function reactVersion(m) {
  let v = 0;
  for (const users of Object.values(m.r || {})) for (const x of Object.values(users)) v = Math.max(v, x[1]);
  return v;
}

// Last-write-wins merge of reaction maps; returns true if anything changed.
function mergeReactions(m, r) {
  let changed = false;
  for (const [e, users] of Object.entries(r || {})) {
    for (const [cid, v] of Object.entries(users)) {
      const cur = m.r?.[e]?.[cid];
      if (!cur || v[1] > cur[1]) {
        ((m.r ||= {})[e] ||= {})[cid] = v;
        changed = true;
      }
    }
  }
  return changed;
}

// Insert messages we don't have yet and merge reactions into ones we do; returns the new ones.
function mergeMessages(list) {
  const added = [];
  const touched = [];
  for (const raw of list) {
    if (!validMsg(raw)) continue;
    const m = cleanMsg(raw);
    if (st.chatIds.has(m.id)) {
      const cur = st.chat.find((x) => x.id === m.id);
      if (cur && m.r && mergeReactions(cur, m.r)) touched.push(cur);
      continue;
    }
    st.chatIds.add(m.id);
    added.push(m);
  }
  if (touched.length) { saveChat(); touched.forEach(rerenderMessage); }
  if (!added.length) return added;
  added.sort((x, y) => x.t - y.t);
  const appendOnly = !st.chat.length || added[0].t >= st.chat[st.chat.length - 1].t;
  st.chat.push(...added);
  if (!appendOnly) st.chat.sort((x, y) => x.t - y.t);
  saveChat();
  if (appendOnly) added.forEach((m) => appendMessage(m, true));
  else renderChat(true);
  return added;
}

// ---------------------------------------------------------------- channels
function setupChatChannel(p) {
  // negotiated + fixed ids: both sides create them, no extra signaling needed.
  const dc = p.pc.createDataChannel('chat', { negotiated: true, id: 0, ordered: true });
  p.dc = dc;
  dc.onopen = () => {
    sendProfile(p);
    // Tell the other side which recent messages (and reaction versions) we have.
    const recent = st.chat.slice(-CHAT_SYNC);
    dc.send(JSON.stringify({
      type: 'chat-have',
      ids: recent.map((m) => `${m.id}:${reactVersion(m)}`),
      since: recent.length === CHAT_SYNC ? recent[0].t : 0,
    }));
    updateLayout();
  };
  dc.onclose = () => updateLayout();
  dc.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    onChatMessage(p, m);
  };
  setupFileChannel(p);
}

function onChatMessage(p, m) {
  switch (m.type) {
    case 'chat':
      if (m.msg) {
        // a live attachment: its content follows on the files channel
        if (m.msg.f && typeof m.msg.id === 'string' && !st.files.has(m.msg.id)) {
          st.files.set(m.msg.id, { state: 'waiting', size: Number(m.msg.f.size) || 0 });
        }
        const added = mergeMessages([m.msg]);
        if (added.length) notifyMessage(added[0]);
      }
      break;
    case 'react':
      applyReaction(m);
      break;
    case 'profile':
      onProfile(p, m);
      break;
    case 'chat-have': {
      if (!Array.isArray(m.ids)) return;
      const theirs = new Map();
      for (const s of m.ids) { const i = String(s).lastIndexOf(':'); theirs.set(String(s).slice(0, i), Number(String(s).slice(i + 1)) || 0); }
      const since = Number(m.since) || 0;
      const send = st.chat.slice(-CHAT_SYNC).filter((x) => x.t >= since &&
        (!theirs.has(x.id) || theirs.get(x.id) < reactVersion(x)));
      sendBatched(p.dc, 'chat-sync', send);
      break;
    }
    case 'chat-sync':
      if (Array.isArray(m.msgs)) {
        const added = mergeMessages(m.msgs.slice(0, CHAT_SYNC));
        if (added.length) {
          st.syncedCount = (st.syncedCount || 0) + added.length;
          clearTimeout(st.syncToast);
          st.syncToast = setTimeout(() => {
            toast(`Chat: got ${st.syncedCount} message${st.syncedCount === 1 ? '' : 's'} you missed`);
            st.syncedCount = 0;
          }, 400);
        }
      }
      break;
  }
}

// Large syncs (images carry thumbnails) are split so no single message gets too big.
function sendBatched(dc, type, msgs) {
  let batch = [];
  let size = 0;
  const flush = () => { if (batch.length) dc.send(JSON.stringify({ type, msgs: batch })); batch = []; size = 0; };
  for (const m of msgs) {
    const len = JSON.stringify(m).length;
    if (size + len > SYNC_BATCH) flush();
    batch.push(m);
    size += len;
  }
  flush();
}

function broadcast(obj) {
  const s = JSON.stringify(obj);
  for (const p of openPeers()) p.dc.send(s);
}

// ---------------------------------------------------------------- profiles / avatars
function sendProfile(p) {
  p.dc.send(JSON.stringify({ type: 'profile', a: st.clientId, n: st.settings?.username || '', av: st.avatar || null }));
}

function onProfile(p, m) {
  if (typeof m.a !== 'string' || m.a.length > 64) return;
  const av = typeof m.av === 'string' && m.av.startsWith('data:image/') && m.av.length < 120000 ? m.av : null;
  p.clientId = m.a;
  p.avatar = av;
  const old = st.profiles[m.a];
  st.profiles[m.a] = { n: String(m.n || '').slice(0, 32), av, t: Date.now() };
  // keep the 30 most recent
  const entries = Object.entries(st.profiles).sort((x, y) => y[1].t - x[1].t).slice(0, 30);
  st.profiles = Object.fromEntries(entries);
  saveJSON(PROFILES_KEY, st.profiles);
  if (!old || old.av !== av) renderChat(true);
  updateLayout();
}

function avatarFor(clientId) {
  return clientId === st.clientId ? st.avatar : st.profiles[clientId]?.av || null;
}

// Center-crop + downscale a picked image into a small JPEG data URL.
async function imageToDataUrl(file, size, square, quality = 0.82) {
  const bmp = await createImageBitmap(file);
  let sx = 0, sy = 0, sw = bmp.width, sh = bmp.height;
  if (square) {
    const s = Math.min(sw, sh);
    sx = (sw - s) / 2; sy = (sh - s) / 2; sw = sh = s;
  }
  const scale = Math.min(1, size / Math.max(sw, sh));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(sw * scale));
  c.height = Math.max(1, Math.round(sh * scale));
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, c.width, c.height);
  bmp.close?.();
  return c.toDataURL('image/jpeg', quality);
}

async function pickAvatar(file) {
  if (!file || !file.type.startsWith('image/')) return;
  try {
    st.avatar = await imageToDataUrl(file, 192, true, 0.85);
    saveJSON(AVATAR_KEY, st.avatar);
    showOwnAvatar();
  } catch (e) {
    joinError("Couldn't read that picture");
  }
}

function showOwnAvatar() {
  const box = $('avatarPreview');
  box.textContent = '';
  if (st.avatar) {
    const img = el('img');
    img.src = st.avatar;
    img.alt = '';
    box.append(img);
  } else {
    box.textContent = ($('username').value.trim()[0] || '+').toUpperCase();
  }
  $('avatarRemove').classList.toggle('hidden', !st.avatar);
}

// ---------------------------------------------------------------- reactions
function toggleReaction(msgId, emoji) {
  const m = st.chat.find((x) => x.id === msgId);
  if (!m || !REACTIONS.includes(emoji)) return;
  const cur = m.r?.[emoji]?.[st.clientId];
  const on = cur && cur[0] ? 0 : 1;
  const v = [on, Math.max(Date.now(), (cur?.[1] || 0) + 1), st.settings?.username || ''];
  ((m.r ||= {})[emoji] ||= {})[st.clientId] = v;
  saveChat();
  rerenderMessage(m);
  broadcast({ type: 'react', id: msgId, e: emoji, a: st.clientId, v });
}

function applyReaction(r) {
  if (!REACTIONS.includes(r.e) || typeof r.a !== 'string' || !Array.isArray(r.v)) return;
  const m = st.chat.find((x) => x.id === r.id);
  if (!m) return;
  const v = [r.v[0] ? 1 : 0, Number(r.v[1]) || 0, String(r.v[2] || '').slice(0, 32)];
  if (mergeReactions(m, { [r.e]: { [r.a]: v } })) {
    saveChat();
    rerenderMessage(m);
  }
}

let pickerFor = null;
function openReactionPicker(msgId, anchor) {
  const pk = $('reactPicker');
  if (pickerFor === msgId && !pk.classList.contains('hidden')) { pk.classList.add('hidden'); pickerFor = null; return; }
  pickerFor = msgId;
  pk.classList.remove('hidden');
  const a = anchor.getBoundingClientRect();
  const w = pk.offsetWidth, h = pk.offsetHeight;
  pk.style.left = `${Math.min(Math.max(8, a.left + a.width / 2 - w / 2), window.innerWidth - w - 8)}px`;
  pk.style.top = `${a.top - h - 6 < 8 ? a.bottom + 6 : a.top - h - 6}px`;
}

// ---------------------------------------------------------------- attachments: local side
function indexFile(id, path) {
  if (!path) return;
  st.fileIndex[id] = path;
  const keys = Object.keys(st.fileIndex);
  if (keys.length > 3000) for (const k of keys.slice(0, keys.length - 3000)) delete st.fileIndex[k];
  saveJSON(FILES_KEY, st.fileIndex);
}

// Where can we read this attachment from? Resolves lazily for history (file may be gone).
async function localFile(id) {
  const f = st.files.get(id);
  if (f?.blob) return { blob: f.blob, size: f.blob.size };
  const path = f?.path || st.fileIndex[id];
  if (path && window.duocall?.attInfo) {
    const info = await window.duocall.attInfo(path);
    if (info.exists) return { path, size: info.size };
  }
  return null;
}

async function readBlock(src, offset, length) {
  if (src.blob) return src.blob.slice(offset, offset + length).arrayBuffer();
  const u8 = await window.duocall.attRead(src.path, offset, length);
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
}

async function makeThumb(file) {
  if (!file.type.startsWith('image/') || file.size > 60 * 1024 * 1024) return undefined;
  try {
    let url = await imageToDataUrl(file, 480, false, 0.75);
    if (url.length > 250000) url = await imageToDataUrl(file, 320, false, 0.6);
    return url.length < 400000 ? url : undefined;
  } catch {
    return undefined; // e.g. HEIC — just no preview
  }
}

async function attachFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  if (!openPeers().length) { toast('You can send files once a friend is in the call'); return; }
  for (const file of files) {
    if (file.size > ATT_MAX) { toast(`“${file.name}” is ${fmtSize(file.size)} — the limit is 200 MB`); continue; }
    if (file.size === 0) continue;
    const id = uuid();
    const name = file.name || `pasted-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.png`;
    let path = (await window.duocall?.registerFile?.(file)) || null;
    if (window.duocall && !path) {
      // pasted image / dragged from a browser: keep a copy so it can be re-sent later
      try { path = await window.duocall.attSave(id, name, new Uint8Array(await file.arrayBuffer())); } catch {}
    }
    st.files.set(id, { state: 'done', path, blob: path ? null : file, size: file.size, mine: true });
    indexFile(id, path);
    const msg = {
      id, a: st.clientId, n: st.settings.username, t: Date.now(), x: '',
      f: { name, size: file.size, mime: file.type || '' },
    };
    const thumb = await makeThumb(file);
    if (thumb) msg.f.thumb = thumb;
    broadcast({ type: 'chat', msg });
    mergeMessages([msg]);
    for (const p of openPeers()) queueSend(p, id);
  }
  $('chatList').scrollTop = $('chatList').scrollHeight;
}

// ---------------------------------------------------------------- attachments: transfer
// "files" channel protocol: JSON control strings + binary chunks.
//   file-start {id,size,name} → chunks… → file-end {id}      (one transfer at a time per peer)
//   file-req {id} → file-have {id} → file-get {id}           (fetch a file you missed)
//   file-skip {id}                                            (receiver already has it)
function setupFileChannel(p) {
  const dc = p.pc.createDataChannel('files', { negotiated: true, id: 1, ordered: true });
  dc.binaryType = 'arraybuffer';
  dc.bufferedAmountLowThreshold = DC_LOW;
  p.fdc = dc;
  p.txQueue = [];
  p.txBusy = false;
  p.skip = new Set();
  p.rx = null;
  dc.onmessage = (e) => {
    if (typeof e.data === 'string') {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      onFileControl(p, m).catch((err) => console.warn('file control', err));
    } else {
      onFileChunk(p, e.data);
    }
  };
  dc.onclose = () => {
    if (p.rx) failReceive(p, 'Connection lost');
    p.txQueue = [];
  };
}

function queueSend(p, id) {
  if (!p.fdc || p.fdc.readyState !== 'open') return;
  if (!p.txQueue.includes(id)) p.txQueue.push(id);
  pumpSend(p);
}

function waitDrain(dc) {
  if (dc.bufferedAmount < DC_HIGH) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { dc.removeEventListener('bufferedamountlow', done); dc.removeEventListener('close', done); resolve(); };
    dc.addEventListener('bufferedamountlow', done);
    dc.addEventListener('close', done);
  });
}

async function pumpSend(p) {
  if (p.txBusy) return;
  p.txBusy = true;
  const dc = p.fdc;
  try {
    while (p.txQueue.length && dc.readyState === 'open') {
      const id = p.txQueue.shift();
      const src = await localFile(id);
      if (!src) continue;
      const meta = st.chat.find((m) => m.id === id)?.f;
      dc.send(JSON.stringify({ type: 'file-start', id, size: src.size, name: meta?.name || 'file' }));
      const tx = { sent: 0, size: src.size, t0: performance.now() };
      (st.tx ||= new Map()).set(`${id}|${p.id}`, tx);
      let aborted = false;
      for (let off = 0; off < src.size && !aborted;) {
        const block = await readBlock(src, off, READ_BLOCK);
        if (!block.byteLength) break;
        for (let i = 0; i < block.byteLength; i += CHUNK) {
          await waitDrain(dc);
          if (dc.readyState !== 'open' || p.skip.has(id)) { aborted = true; break; }
          dc.send(block.slice(i, i + CHUNK));
        }
        off += block.byteLength;
        tx.sent = off;
        throttleCard(id);
      }
      if (!aborted && dc.readyState === 'open') dc.send(JSON.stringify({ type: 'file-end', id }));
      p.skip.delete(id);
      st.tx.delete(`${id}|${p.id}`);
      throttleCard(id, true);
    }
  } finally {
    p.txBusy = false;
  }
}

async function onFileControl(p, m) {
  const id = String(m.id || '');
  switch (m.type) {
    case 'file-start': {
      if (p.rx) failReceive(p, 'interrupted');
      const have = st.files.get(id);
      if (have?.state === 'done' || (st.fileIndex[id] && await localFile(id))) {
        p.fdc.send(JSON.stringify({ type: 'file-skip', id }));
        p.rx = { id, size: Number(m.size) || 0, got: 0, skipping: true };
        return;
      }
      const size = Math.min(Number(m.size) || 0, ATT_MAX);
      const name = st.chat.find((x) => x.id === id)?.f?.name || String(m.name || 'file');
      const rx = { id, size, got: 0, t0: performance.now(), parts: [], pending: 0, chain: Promise.resolve(), path: null };
      p.rx = rx;
      st.files.set(id, { state: 'receiving', size, done: 0 });
      if (window.duocall?.attBegin) rx.chain = window.duocall.attBegin(id, name).then((path) => { rx.path = path; });
      throttleCard(id, true);
      break;
    }
    case 'file-end': {
      const rx = p.rx;
      if (!rx || rx.id !== id) return;
      p.rx = null;
      if (rx.skipping) return;
      try {
        if (window.duocall?.attBegin) {
          flushRx(rx);
          await rx.chain;
          const path = await window.duocall.attEnd(id);
          st.files.set(id, { state: 'done', path, size: rx.got });
          indexFile(id, path);
        } else {
          const mime = st.chat.find((x) => x.id === id)?.f?.mime || '';
          st.files.set(id, { state: 'done', blob: new Blob(rx.parts, { type: mime }), size: rx.got });
        }
      } catch (e) {
        st.files.set(id, { state: 'failed', size: rx.size });
        window.duocall?.attAbort(id);
      }
      throttleCard(id, true);
      break;
    }
    case 'file-skip':
      p.skip.add(id);
      break;
    case 'file-req': {
      const src = await localFile(id);
      if (src) p.fdc.send(JSON.stringify({ type: 'file-have', id }));
      break;
    }
    case 'file-have': {
      const f = st.files.get(id);
      if (f?.state === 'requesting') {
        st.files.set(id, { ...f, state: 'waiting' });
        p.fdc.send(JSON.stringify({ type: 'file-get', id }));
        throttleCard(id, true);
      }
      break;
    }
    case 'file-get':
      queueSend(p, id);
      break;
  }
}

function onFileChunk(p, buf) {
  const rx = p.rx;
  if (!rx) return;
  rx.got += buf.byteLength;
  if (rx.skipping) return;
  if (rx.got > ATT_MAX) { failReceive(p, 'too large'); return; }
  rx.parts.push(buf);
  rx.pending += buf.byteLength;
  if (window.duocall?.attBegin && rx.pending >= READ_BLOCK) flushRx(rx);
  const f = st.files.get(rx.id);
  if (f) { f.done = rx.got; f.rate = rx.got / ((performance.now() - rx.t0) / 1000); }
  throttleCard(rx.id);
}

// Hand buffered chunks to the main process as one write (keeps IPC calls few).
function flushRx(rx) {
  if (!rx.parts.length) return;
  const total = rx.parts.reduce((s, b) => s + b.byteLength, 0);
  const data = new Uint8Array(total);
  let o = 0;
  for (const b of rx.parts) { data.set(new Uint8Array(b), o); o += b.byteLength; }
  rx.parts = [];
  rx.pending = 0;
  rx.chain = rx.chain.then(() => window.duocall.attWrite(rx.id, data));
}

function failReceive(p, why) {
  const rx = p.rx;
  p.rx = null;
  if (!rx || rx.skipping) return;
  window.duocall?.attAbort(rx.id);
  st.files.set(rx.id, { state: 'failed', size: rx.size, why });
  throttleCard(rx.id, true);
}

function requestFile(id) {
  const peers = openPeers().filter((p) => p.fdc?.readyState === 'open');
  if (!peers.length) { toast('Nobody is in the call to get it from'); return; }
  const size = st.chat.find((m) => m.id === id)?.f?.size || 0;
  st.files.set(id, { state: 'requesting', size, done: 0 });
  throttleCard(id, true);
  for (const p of peers) p.fdc.send(JSON.stringify({ type: 'file-req', id }));
  setTimeout(() => {
    if (st.files.get(id)?.state === 'requesting') {
      st.files.set(id, { state: 'missing', size });
      throttleCard(id, true);
      toast('Nobody in the call has this file anymore');
    }
  }, 6000);
}

async function openFile(id, reveal) {
  const src = await localFile(id);
  if (!src) return;
  if (src.path) return reveal ? window.duocall.attShow(src.path) : window.duocall.attOpen(src.path);
  const a = el('a');
  a.href = URL.createObjectURL(src.blob);
  a.download = st.chat.find((m) => m.id === id)?.f?.name || 'file';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

// ---------------------------------------------------------------- rendering
const URL_RE = /(https?:\/\/[^\s<>"']+)/g;
function renderText(target, text) {
  for (const part of text.split(URL_RE)) {
    if (/^https?:\/\//.test(part)) {
      const a = el('a', null, part);
      a.href = part;
      a.target = '_blank';
      a.rel = 'noreferrer';
      target.append(a);
    } else if (part) {
      target.append(part);
    }
  }
}

function dayLabel(t) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const day = new Date(t); day.setHours(0, 0, 0, 0);
  const diff = Math.round((today - day) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return day.toLocaleDateString('en-US', {
    day: 'numeric', month: 'long', year: day.getFullYear() === today.getFullYear() ? undefined : 'numeric',
  });
}

function avatarEl(clientId, name, cls) {
  const box = el('div', cls);
  const av = avatarFor(clientId);
  if (av) {
    const img = el('img');
    img.src = av;
    img.alt = '';
    box.append(img);
  } else {
    box.textContent = (name || '?').trim()[0]?.toUpperCase() || '?';
  }
  return box;
}

function fileState(id) {
  const f = st.files.get(id);
  if (f) return f;
  if (st.fileIndex[id]) return { state: 'checking' };
  return { state: 'missing' };
}

function buildFileCard(m) {
  const card = el('div', 'file-card');
  card.dataset.fid = m.id;
  if (m.f.thumb) {
    const img = el('img', 'file-thumb');
    img.src = m.f.thumb;
    img.alt = m.f.name;
    img.onclick = () => openFile(m.id);
    card.append(img);
  }
  const row = el('div', 'file-row');
  row.append(el('span', 'file-ico', m.f.thumb ? '🖼' : '📄'));
  const info = el('div', 'file-info');
  info.append(el('div', 'file-name', m.f.name), el('div', 'file-meta'));
  row.append(info);
  card.append(row);
  const bar = el('div', 'file-progress hidden');
  bar.append(el('div', 'file-bar'));
  card.append(bar);
  card.append(el('div', 'file-actions'));
  updateFileCard(card, m);
  return card;
}

function updateFileCard(card, m) {
  const f = fileState(m.id);
  let sending = null;
  if (st.tx) for (const [k, t] of st.tx) if (k.startsWith(m.id + '|')) (sending ||= []).push(t);
  const meta = card.querySelector('.file-meta');
  const bar = card.querySelector('.file-progress');
  const actions = card.querySelector('.file-actions');
  actions.textContent = '';
  const btn = (label, fn) => { const b = el('button', 'file-btn', label); b.onclick = fn; actions.append(b); };
  let pct = null;
  let status = fmtSize(m.f.size);
  if (sending) {
    const sent = sending.reduce((s, t) => s + t.sent, 0);
    const total = sending.reduce((s, t) => s + t.size, 0) || 1;
    const secs = (performance.now() - Math.min(...sending.map((t) => t.t0))) / 1000;
    pct = sent / total;
    status = `Sending${sending.length > 1 ? ` to ${sending.length}` : ''} · ${Math.round(pct * 100)}% · ${fmtSize(sent / Math.max(secs, 0.1))}/s`;
  } else if (f.state === 'receiving') {
    pct = f.size ? f.done / f.size : 0;
    status = `Receiving · ${fmtSize(f.done || 0)} of ${fmtSize(f.size)}${f.rate ? ` · ${fmtSize(f.rate)}/s` : ''}`;
  } else if (f.state === 'requesting' || f.state === 'waiting') {
    status = `${fmtSize(m.f.size)} · asking friends…`;
  } else if (f.state === 'failed') {
    status = `${fmtSize(m.f.size)} · transfer failed`;
    btn('Try again', () => requestFile(m.id));
  } else if (f.state === 'missing') {
    status = `${fmtSize(m.f.size)} · not on this computer`;
    btn('Download', () => requestFile(m.id));
  } else if (f.state === 'checking') {
    status = fmtSize(m.f.size);
    localFile(m.id).then((src) => {
      st.files.set(m.id, src ? { state: 'done', path: src.path, size: src.size } : { state: 'missing' });
      updateFileCard(card, m);
    });
  } else if (f.state === 'done') {
    btn('Open', () => openFile(m.id));
    if (window.duocall) btn('Show in folder', () => openFile(m.id, true));
  }
  meta.textContent = status;
  bar.classList.toggle('hidden', pct == null);
  if (pct != null) bar.firstChild.style.width = `${Math.max(2, pct * 100).toFixed(1)}%`;
  card.classList.toggle('ready', f.state === 'done');
}

// Progress updates arrive per 64 KB chunk — repaint cards at most ~5×/s.
const cardTimers = new Map();
function throttleCard(id, now) {
  if (!now && cardTimers.has(id)) return;
  clearTimeout(cardTimers.get(id));
  cardTimers.set(id, setTimeout(() => {
    cardTimers.delete(id);
    const m = st.chat.find((x) => x.id === id);
    const card = st.msgEls.get(id)?.querySelector('.file-card');
    if (m && card) updateFileCard(card, m);
  }, now ? 0 : 200));
}

function buildReactions(m) {
  const wrap = el('div', 'reacts');
  for (const e of REACTIONS) {
    const users = Object.entries(m.r?.[e] || {}).filter(([, v]) => v[0]);
    if (!users.length) continue;
    const mine = users.some(([cid]) => cid === st.clientId);
    const chip = el('button', 'react-chip' + (mine ? ' mine' : ''), `${e} ${users.length}`);
    chip.title = users.map(([cid, v]) => (cid === st.clientId ? 'You' : v[2] || st.profiles[cid]?.n || 'Friend')).join(', ');
    chip.onclick = () => toggleReaction(m.id, e);
    wrap.append(chip);
  }
  return wrap;
}

function buildMessage(m) {
  const mine = m.a === st.clientId;
  const box = el('div', 'msg ' + (mine ? 'me' : 'remote'));
  box.dataset.id = m.id;
  if (!mine) box.append(avatarEl(m.a, m.n, 'msg-av'));
  const col = el('div', 'msg-col');
  const d = new Date(m.t);
  const head = el('div', 'msg-head', (mine ? 'You' : (m.n || 'No name')) + ' · ' +
    d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }));
  head.title = d.toLocaleString();
  col.append(head);
  if (m.x) {
    const body = el('div', 'msg-body');
    renderText(body, m.x);
    col.append(body);
  }
  if (m.f) col.append(buildFileCard(m));
  col.append(buildReactions(m));
  box.append(col);
  const add = el('button', 'react-add', '☺');
  add.title = 'React';
  add.onclick = (e) => { e.stopPropagation(); openReactionPicker(m.id, add); };
  box.append(add);
  return box;
}

let lastRenderedDay = null;
function appendMessage(m, live) {
  const list = $('chatList');
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  const day = new Date(m.t).toDateString();
  if (day !== lastRenderedDay) {
    list.append(el('div', 'day-sep', dayLabel(m.t)));
    lastRenderedDay = day;
  }
  const box = buildMessage(m);
  st.msgEls.set(m.id, box);
  list.append(box);
  $('chatEmpty').classList.add('hidden');
  if (!live || atBottom || m.a === st.clientId) list.scrollTop = list.scrollHeight;
}

function rerenderMessage(m) {
  const old = st.msgEls.get(m.id);
  if (!old) return;
  const box = buildMessage(m);
  st.msgEls.set(m.id, box);
  old.replaceWith(box);
}

// Only the newest RENDER_PAGE messages are in the DOM; "Show earlier" adds more.
function renderChat(keepScroll) {
  const list = $('chatList');
  const fromBottom = list.scrollHeight - list.scrollTop;
  list.querySelectorAll('.msg, .day-sep, .show-earlier').forEach((x) => x.remove());
  st.msgEls.clear();
  lastRenderedDay = null;
  const start = Math.max(0, st.chat.length - st.renderCount);
  if (start > 0) {
    const more = el('button', 'show-earlier', `Show earlier messages (${start})`);
    more.onclick = () => { st.renderCount += RENDER_PAGE; renderChat(true); };
    list.append(more);
  }
  for (let i = start; i < st.chat.length; i++) appendMessage(st.chat[i], false);
  $('chatEmpty').classList.toggle('hidden', st.chat.length > 0);
  list.scrollTop = keepScroll ? list.scrollHeight - fromBottom : list.scrollHeight;
}

function notifyMessage(m) {
  if (m.a === st.clientId) return;
  const chatVisible = !$('chat').classList.contains('hidden') && !document.fullscreenElement;
  if (!chatVisible) st.unread++;
  if (!chatVisible || !document.hasFocus()) beep();
  const who = m.n || 'Friend';
  const text = m.f ? `📎 ${m.f.name}` : m.x;
  if (document.fullscreenElement) toast(`${who}: ${text}`);
  if (!document.hasFocus() && 'Notification' in window) {
    try {
      const n = new Notification(who, { body: text.slice(0, 200), silent: true, icon: avatarFor(m.a) || 'logo.png' });
      n.onclick = () => { window.duocall?.focusWindow(); toggleChat(true); };
    } catch {}
  }
  updateLayout();
}

function clearChat() {
  if (!st.chat.length) return;
  if (!confirm('Delete the chat history on this computer?\n\nReceived files stay on disk. Others keep their history, and it may sync back on your next call.')) return;
  st.chat = [];
  st.chatIds.clear();
  try { localStorage.removeItem(CHAT_KEY); } catch {}
  writeChat();
  renderChat();
}

function sendChat() {
  const input = $('chatInput');
  const text = input.value.trim();
  if (!text || !openPeers().length) return;
  const msg = { id: uuid(), a: st.clientId, n: st.settings.username, t: Date.now(), x: text };
  broadcast({ type: 'chat', msg });
  mergeMessages([msg]);
  input.value = '';
  autosizeChatInput();
  $('chatList').scrollTop = $('chatList').scrollHeight;
}

function toggleChat(force) {
  const chat = $('chat');
  const show = force ?? chat.classList.contains('hidden');
  chat.classList.toggle('hidden', !show);
  $('btnChat').classList.toggle('on', show);
  if (show) {
    st.unread = 0;
    $('chatList').scrollTop = $('chatList').scrollHeight;
    if (!$('chatInput').disabled) $('chatInput').focus();
  }
  updateLayout();
}

function autosizeChatInput() {
  const t = $('chatInput');
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight, 140) + 'px';
}

// ---------------------------------------------------------------- wiring
$('btnChat').onclick = () => toggleChat();
$('btnChatClose').onclick = () => toggleChat(false);
$('btnChatClear').onclick = clearChat;
$('btnChatSend').onclick = sendChat;
$('btnAttach').onclick = () => $('fileInput').click();
$('fileInput').onchange = (e) => { attachFiles(e.target.files); e.target.value = ''; };
$('chatInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendChat(); }
});
$('chatInput').addEventListener('input', autosizeChatInput);
$('chatInput').addEventListener('paste', (e) => {
  const files = e.clipboardData?.files;
  if (files && files.length) { e.preventDefault(); attachFiles(files); }
});

// drag & drop anywhere in the call
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
$('call').addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  if (dragDepth++ === 0) { toggleChat(true); $('chat').classList.add('dropping'); }
});
$('call').addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
$('call').addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('chat').classList.remove('dropping'); } });
$('call').addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $('chat').classList.remove('dropping');
  attachFiles(e.dataTransfer.files);
});

// reaction picker
for (const e of REACTIONS) {
  const b = el('button', null, e);
  b.onclick = () => { if (pickerFor) toggleReaction(pickerFor, e); $('reactPicker').classList.add('hidden'); pickerFor = null; };
  $('reactPicker').append(b);
}
document.addEventListener('click', (e) => {
  if (!e.target.closest?.('#reactPicker')) { $('reactPicker').classList.add('hidden'); pickerFor = null; }
});
$('chatList').addEventListener('scroll', () => { $('reactPicker').classList.add('hidden'); pickerFor = null; });

// avatar on the start screen
$('avatarBtn').onclick = () => $('avatarInput').click();
$('avatarInput').onchange = (e) => { pickAvatar(e.target.files[0]); e.target.value = ''; };
$('avatarRemove').onclick = () => { st.avatar = null; saveJSON(AVATAR_KEY, null); showOwnAvatar(); };
$('username').addEventListener('input', () => { if (!st.avatar) showOwnAvatar(); });

window.addEventListener('beforeunload', () => { if (saveTimer) { clearTimeout(saveTimer); writeChat(); } });
loadChat().then(() => renderChat());
