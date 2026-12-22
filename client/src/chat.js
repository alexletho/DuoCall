'use strict';
// DuoCall chat: persistent history synced between participants, reactions, avatars and
// file attachments (up to 200 MB) — everything goes peer-to-peer over two DataChannels per
// connection: "chat" (JSON messages) and "files" (file transfers, so a big file never blocks
// the chat). Loaded after renderer.js and shares its globals (st, $, el, toast, …).
//
// Conversations: every message carries g — the sorted clientIds of everyone in the call when
// it was sent ("alice,bob"). The chat shows the conversation of exactly the people in the call
// now: someone joins → the bigger group's chat, they leave → back to the previous one. History
// is only ever synced to someone who was part of that conversation, so calling a different
// friend never shows them your chats.
//
// Message: { id, g: conversation, a: author clientId, n: author name, t: ms, x: text,
//            f?: { name, size, mime, thumb? },           — attachment (content travels separately)
//            r?: { emoji: { clientId: [on 0|1, t, name] } },  — reactions, last write wins
//            e?: edited at, o?: original text (kept so friends can see what was changed),
//            q?: { id, a, n, x } — the message this one replies to (a short copy of it),
//            d?: deleted at — a deleted message stays as a "Message deleted" stub, so the
//                deletion syncs to friends who were offline and never comes back }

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
st.chatGroup = null;     // conversation shown right now (null until someone joins)
st.byId = new Map();     // message id -> message (st.chat is the time-ordered list)
st.chatNote = null;      // { g, text }: grey line explaining the last chat switch
st.showOrig = new Set(); // edited messages whose original text is unfolded
st.replyTo = null;       // message id the composer is replying to
const reindex = () => { st.byId = new Map(st.chat.map((m) => [m.id, m])); };

const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
const openPeers = () => [...st.peers.values()].filter((p) => p.dc?.readyState === 'open');
const fmtSize = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;
const loadJSON = (k, d) => storeGet(k, d) ?? d;   // durable store (see renderer.js)
const saveJSON = (k, v) => storeSet(k, v);

// ---------------------------------------------------------------- conversations
const groupKey = (ids) => [...new Set(ids)].sort().join(',');
const groupHas = (m, cid) => !!cid && typeof m.g === 'string' && m.g.split(',').includes(cid);
const visible = (m) => st.chatGroup != null && m.g === st.chatGroup;
const groupNames = (g) => joinNames(g.split(',').filter((c) => c !== st.clientId).map((c) => st.profiles[c]?.n || 'Friend'));
// Peers we can chat with and know who they are (their profile arrived).
const chatPeers = () => openPeers().filter((p) => p.clientId);
// Peers that belong to the conversation of a message.
const peersOf = (m) => chatPeers().filter((p) => groupHas(m, p.clientId));

function currentGroup() {
  const ids = chatPeers().map((p) => p.clientId);
  return ids.length ? groupKey([st.clientId, ...ids]) : null;
}

// Re-pick the conversation when people join or leave. With nobody left we keep showing
// the last one (read-only) instead of blanking the chat.
function refreshChatGroup() {
  const g = currentGroup();
  const prev = st.chatGroup;
  if (g && g !== prev) {
    st.chatGroup = g;
    st.renderCount = RENDER_PAGE;
    cancelReply();
    // mid-call switch: say where the old messages went (popup + grey line in the chat)
    st.chatNote = null;
    if (prev) {
      const was = prev.split(','), now = g.split(',');
      const name = (c) => st.profiles[c]?.n || 'Friend';
      const left = joinNames(was.filter((c) => !now.includes(c)).map(name));
      let text;
      const ordered = [...was.filter((c) => now.includes(c)), ...now.filter((c) => !was.includes(c))]
        .filter((c) => c !== st.clientId).map(name); // friends already here first, newcomers last
      if (now.length > was.length) text = `New chat with ${joinNames(ordered)}. Your chat with ${groupNames(prev)} comes back when it's just you again.`;
      else if (left) text = `${left} left. You're back in your chat with ${groupNames(g)}.`;
      else text = `Now chatting with ${groupNames(g)}.`;
      st.chatNote = { g, text };
      toast(text);
    }
    renderChat();
  }
  renderChatWith();
}

function renderChatWith() {
  const g = st.chatGroup;
  const names = g ? g.split(',').filter((c) => c !== st.clientId).map((c) => st.profiles[c]?.n || 'Friend') : [];
  $('chatWith').textContent = names.length ? `with ${names.join(' & ')}` : '';
  $('chatWith').title = names.length ? `Only you and ${joinNames(names)} see this chat` : '';
}

// Called when a call starts or ends: forget the conversation and this call's messages.
function resetChatSession() {
  st.chatGroup = null;
  st.chatNote = null;
  st.renderCount = RENDER_PAGE;
  renderChat();
  renderChatWith();
}

// History from before 1.0.1 has no conversation. A message from a friend belongs to the chat
// with that friend; your own messages go to the chat of the nearest message from someone else.
function migrateLegacy(list) {
  let changed = false;
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (m.g) continue;
    changed = true;
    let who = m.a !== st.clientId ? m.a : null;
    if (!who) {
      let best = Infinity;
      for (let j = i - 1; j >= 0; j--) if (list[j].a !== st.clientId) { best = m.t - list[j].t; who = list[j].a; break; }
      for (let j = i + 1; j < list.length; j++) if (list[j].a !== st.clientId) { if (list[j].t - m.t < best) who = list[j].a; break; }
    }
    m.g = who ? groupKey([st.clientId, who]) : 'legacy';
  }
  return changed;
}

// ---------------------------------------------------------------- persistence
// In the app the history is a file (see main.js); in a plain browser — localStorage.
async function loadChat() {
  let list = null;
  if (window.duocall?.chatLoad) list = await window.duocall.chatLoad().catch(() => null);
  if (!Array.isArray(list)) { try { list = JSON.parse(localStorage.getItem(CHAT_KEY)) || []; } catch { list = []; } }
  st.chat = Array.isArray(list) ? list.filter(validMsg).map(cleanMsg).sort((x, y) => x.t - y.t) : [];
  migrateLegacy(st.chat);
  reindex();
  if (st.chat.length) saveChat(); // one full write per start: compacts the log / converts old history
  st.profiles = loadJSON(PROFILES_KEY, {});
  st.fileIndex = loadJSON(FILES_KEY, {});
  st.avatar = loadJSON(AVATAR_KEY, null);
  showOwnAvatar();
}

// Saving: changed messages are appended to the log (a few KB); the whole history is only
// rewritten after deletes/pruning and once per start. In a plain browser: localStorage.
const dirty = new Set();
let fullSave = false;
function writeChat() {
  saveTimer = null;
  if (st.chat.length > CHAT_MAX) {
    // keep the newest CHAT_MAX messages of every conversation
    const count = {};
    const before = st.chat.length;
    st.chat = st.chat.reverse().filter((m) => (count[m.g] = (count[m.g] || 0) + 1) <= CHAT_MAX).reverse();
    if (st.chat.length !== before) { reindex(); fullSave = true; }
  }
  const changed = [...dirty].map((id) => st.byId.get(id)).filter(Boolean);
  dirty.clear();
  const full = fullSave || !window.duocall?.chatAppend;
  fullSave = false;
  const fail = (e) => console.warn('chat save failed', e);
  if (window.duocall?.chatSave) {
    if (full) window.duocall.chatSave(st.chat).catch(fail);
    else if (changed.length) window.duocall.chatAppend(changed).catch(fail);
  } else {
    try { localStorage.setItem(CHAT_KEY, JSON.stringify(st.chat)); } catch (e) { fail(e); }
  }
}

let saveTimer = null;
function scheduleSave() {
  if (!saveTimer) saveTimer = setTimeout(writeChat, 150); // coalesce bursts (history sync)
}
function markDirty(m) { dirty.add(m.id); scheduleSave(); }
function saveChat() { fullSave = true; scheduleSave(); }

function validMsg(m) {
  if (!m || typeof m.id !== 'string' || m.id.length > 64 || typeof m.x !== 'string' ||
    typeof m.t !== 'number' || !isFinite(m.t) || typeof m.a !== 'string') return false;
  if (m.g != null && !(typeof m.g === 'string' && m.g.length <= 400)) return false;
  for (const k of ['e', 'd']) if (m[k] != null && !(typeof m[k] === 'number' && isFinite(m[k]))) return false;
  if (m.o != null && typeof m.o !== 'string') return false;
  if (m.q != null && !(typeof m.q === 'object' && typeof m.q.id === 'string')) return false;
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
  if (m.g) c.g = m.g;
  if (m.f) {
    c.f = { name: m.f.name.slice(0, 160) || 'file', size: Math.floor(m.f.size), mime: String(m.f.mime || '').slice(0, 100) };
    if (m.f.thumb) c.f.thumb = m.f.thumb;
  }
  const r = cleanReactions(m.r);
  if (r) c.r = r;
  if (m.e) { c.e = m.e; if (m.o != null) c.o = m.o.slice(0, 4000); }
  if (m.q) c.q = { id: m.q.id.slice(0, 64), a: String(m.q.a || '').slice(0, 64), n: String(m.q.n || '').slice(0, 32), x: String(m.q.x || '').slice(0, 160) };
  if (m.d) { c.x = ''; c.d = m.d; delete c.f; delete c.r; delete c.e; }
  return c;
}

// Newest change of any kind (reaction, edit, delete): lets two sides spot messages that
// changed since they last synced.
function msgVersion(m) {
  return Math.max(reactVersion(m), m.e || 0, m.d || 0);
}

// Apply an incoming version of a message we already have; returns true if it changed.
function applyUpdate(cur, m) {
  if (cur.d) return false;                        // deleted stays deleted
  if (m.d) { tombstone(cur, m.d); return true; }
  let changed = false;
  if (m.e && m.e > (cur.e || 0)) {
    if (cur.o == null) cur.o = m.o != null ? m.o : cur.x;
    cur.x = m.x;
    cur.e = m.e;
    changed = true;
  }
  if (m.r && mergeReactions(cur, m.r)) changed = true;
  return changed;
}

function tombstone(m, d) {
  if (m.f) dropLocalFile(m.id);
  m.x = '';
  m.d = d;
  for (const k of ['f', 'o', 'e', 'r', 'q']) delete m[k];
  st.showOrig.delete(m.id);
}

// Our copy of a deleted message's file (only copies DuoCall stored — never the original you picked).
function dropLocalFile(id) {
  window.duocall?.attDelete?.(id).catch(() => {});
  st.files.delete(id);
  if (st.fileIndex[id]) { delete st.fileIndex[id]; saveJSON(FILES_KEY, st.fileIndex); }
  for (const p of st.peers.values()) p.skip?.add(id); // stop sending it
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
    if (!validMsg(raw) || !raw.g) continue;
    const m = cleanMsg(raw);
    const cur = st.byId.get(m.id);
    if (cur) {
      if (applyUpdate(cur, m)) touched.push(cur);
      continue;
    }
    st.byId.set(m.id, m);
    added.push(m);
  }
  if (touched.length) { touched.forEach((m) => { markDirty(m); rerenderMessage(m); }); }
  if (!added.length) return added;
  added.sort((x, y) => x.t - y.t);
  const appendOnly = !st.chat.length || added[0].t >= st.chat[st.chat.length - 1].t;
  st.chat.push(...added);
  if (!appendOnly) st.chat.sort((x, y) => x.t - y.t);
  added.forEach(markDirty);
  const shown = added.filter(visible);
  if (shown.length) {
    if (shown[0].t >= lastShownT) shown.forEach((m) => appendMessage(m, true));
    else renderChat(true);
  }
  return added;
}

// ---------------------------------------------------------------- channels
function setupChatChannel(p) {
  // negotiated + fixed ids: both sides create them, no extra signaling needed.
  const dc = p.pc.createDataChannel('chat', { negotiated: true, id: 0, ordered: true });
  p.dc = dc;
  dc.onopen = () => {
    sendProfile(p); // history sync starts once we know who they are (see onProfile)
    updateLayout();
  };
  dc.onclose = () => {
    // no room server (the host left): a closed channel means this friend left too
    if ((!st.ws || p.direct) && !st.leaving && st.peers.get(p.id) === p) return directEnded(p);
    refreshChatGroup();
    updateLayout();
  };
  dc.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    onChatMessage(p, m);
  };
  setupFileChannel(p);
}

function onChatMessage(p, m) {
  switch (m.type) {
    case 'chat': {
      const msg = m.msg;
      if (!msg || !p.clientId || msg.a !== p.clientId) return;
      // DuoCall 1.0.0 doesn't tag messages: they belong to the conversation we're in now
      if (msg.g == null) msg.g = currentGroup();
      if (!groupHas(msg, st.clientId) || !groupHas(msg, p.clientId)) return;
      // a live attachment: its content follows on the files channel
      if (msg.f && typeof msg.id === 'string' && !st.files.has(msg.id)) {
        st.files.set(msg.id, { state: 'waiting', size: Number(msg.f.size) || 0 });
      }
      const added = mergeMessages([msg]);
      if (added.length) notifyMessage(added[0]);
      // sent a split second before they saw who else joined: it went to the smaller chat
      if (added.length && !visible(added[0])) toast(`${msg.n || 'Friend'} (chat with ${groupNames(msg.g)}): ${msg.f ? '📎 ' + msg.f.name : msg.x}`);
      break;
    }
    case 'react':
      applyReaction(p, m);
      break;
    case 'edit':
    case 'del': {
      const cur = st.byId.get(String(m.id));
      // only the author can change their message
      if (!cur || cur.a !== p.clientId || !groupHas(cur, p.clientId)) return;
      const upd = m.type === 'del' ? { d: Number(m.d) || Date.now() }
        : { e: Number(m.e) || Date.now(), x: String(m.x || '').slice(0, 4000), o: typeof m.o === 'string' ? m.o : undefined };
      if (upd.x === '') return;
      if (applyUpdate(cur, upd)) { markDirty(cur); rerenderMessage(cur); }
      break;
    }
    case 'state': // only while the room server can't carry it (see sendState)
      applyState(p, m);
      break;
    case 'profile':
      onProfile(p, m);
      break;
    case 'rehost':
      if (typeof m.invite === 'string' && m.invite.length < 4000) followRoom(p, m.invite);
      break;
    case 'chat-have': {
      if (!Array.isArray(m.ids) || !p.clientId) return;
      const theirs = new Map();
      for (const s of m.ids.slice(0, CHAT_SYNC * 2)) { const i = String(s).lastIndexOf(':'); theirs.set(String(s).slice(0, i), Number(String(s).slice(i + 1)) || 0); }
      const since = Number(m.since) || 0;
      // only conversations they were part of
      const send = sharedWith(p.clientId).filter((x) => x.t >= since &&
        (!theirs.has(x.id) || theirs.get(x.id) < msgVersion(x)));
      sendBatched(p.dc, 'chat-sync', send);
      break;
    }
    case 'chat-sync':
      if (Array.isArray(m.msgs) && p.clientId) {
        const ok = m.msgs.slice(0, CHAT_SYNC).filter((x) => x && groupHas(x, st.clientId) && groupHas(x, p.clientId));
        const added = mergeMessages(ok).filter(visible);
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

// The recent messages of every conversation that includes this person.
function sharedWith(cid) {
  return st.chat.filter((x) => groupHas(x, cid)).slice(-CHAT_SYNC);
}

function sendHave(p) {
  const recent = sharedWith(p.clientId);
  p.dc.send(JSON.stringify({
    type: 'chat-have',
    ids: recent.map((m) => `${m.id}:${msgVersion(m)}`),
    since: recent.length === CHAT_SYNC ? recent[0].t : 0,
  }));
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

function sendTo(peers, obj) {
  const s = JSON.stringify(obj);
  for (const p of peers) p.dc.send(s);
}

// ---------------------------------------------------------------- profiles / avatars
function sendProfile(p) {
  p.dc.send(JSON.stringify({ type: 'profile', a: st.clientId, n: st.settings?.username || '', av: st.avatar || null, ver: st.appVersion,
    host: !!st.hosting }));
}

function onProfile(p, m) {
  if (typeof m.a !== 'string' || !m.a || m.a.length > 64 || m.a.includes(',') || m.a === st.clientId) return;
  if (p.clientId && p.clientId !== m.a) return; // identity can't change mid-call
  const av = typeof m.av === 'string' && m.av.startsWith('data:image/') && m.av.length < 120000 ? m.av : null;
  p.avatar = av;
  p.isHost = !!m.host; // the room server runs in their app (tells a host crash from our own network)
  const old = st.profiles[m.a];
  st.profiles[m.a] = { n: String(m.n || '').slice(0, 32), av, t: Date.now() };
  // keep the 30 most recent
  const entries = Object.entries(st.profiles).sort((x, y) => y[1].t - x[1].t).slice(0, 30);
  st.profiles = Object.fromEntries(entries);
  saveJSON(PROFILES_KEY, st.profiles);
  const first = !p.clientId;
  p.clientId = m.a;
  // they came back into the room while we still kept their previous direct connection
  for (const o of [...st.peers.values()]) if (o !== p && o.direct && o.clientId === m.a) { o.wasConnected = false; removePeer(o.id); }
  if (first) {
    sendHave(p);
    checkVersion(p, m.ver);
    if (!st.quietIds?.delete(m.a)) playSound('join');
  }
  applyVoiceVolume(p);
  refreshEchoRefs();
  if (!$('soundMenu').classList.contains('hidden')) renderFriendVols();
  refreshChatGroup();
  if (!old || old.av !== av || old.n !== st.profiles[m.a].n) renderChat(true);
  updateLayout();
}

// Everyone should run the same version (chat features need both sides to understand them).
function checkVersion(p, ver) {
  ver = typeof ver === 'string' ? ver.slice(0, 20) : null;
  const mine = st.appVersion;
  if (!mine || mine === 'web' || ver === 'web' || ver === mine) { p.verWarn = null; return; }
  const name = st.profiles[p.clientId]?.n || 'Your friend';
  p.verWarn = ver ? `${name} has DuoCall ${ver}, you have ${mine}` : `${name} has an older DuoCall (before 1.1)`;
  const key = `${p.clientId}|${ver}`;
  if (!(st.verWarned ||= new Set()).has(key)) { // once per friend, not on every reconnect
    st.verWarned.add(key);
    toast(`${p.verWarn}. Update to the same version so everything works.`);
  }
  updatePeerCard(p);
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
  const m = st.byId.get(msgId);
  if (!m || m.d || !REACTIONS.includes(emoji)) return;
  const cur = m.r?.[emoji]?.[st.clientId];
  const on = cur && cur[0] ? 0 : 1;
  const v = [on, Math.max(Date.now(), (cur?.[1] || 0) + 1), st.settings?.username || ''];
  ((m.r ||= {})[emoji] ||= {})[st.clientId] = v;
  markDirty(m);
  rerenderMessage(m);
  sendTo(peersOf(m), { type: 'react', id: msgId, e: emoji, a: st.clientId, v });
}

function applyReaction(p, r) {
  if (!REACTIONS.includes(r.e) || r.a !== p.clientId || !Array.isArray(r.v)) return;
  const m = st.byId.get(r.id);
  if (!m || m.d || !groupHas(m, p.clientId)) return;
  const v = [r.v[0] ? 1 : 0, Number(r.v[1]) || 0, String(r.v[2] || '').slice(0, 32)];
  if (mergeReactions(m, { [r.e]: { [r.a]: v } })) {
    markDirty(m);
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
  if (!chatPeers().length) { toast('You can send files once a friend is in the call'); return; }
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
    const g = currentGroup();
    if (!g) break;
    const msg = {
      id, g, a: st.clientId, n: st.settings.username, t: Date.now(), x: '',
      f: { name, size: file.size, mime: file.type || '' },
    };
    const thumb = await makeThumb(file);
    if (thumb) msg.f.thumb = thumb;
    const to = peersOf(msg);
    sendTo(to, { type: 'chat', msg });
    mergeMessages([msg]);
    for (const p of to) queueSend(p, id);
  }
  playSound('send');
  $('chatList').scrollTop = $('chatList').scrollHeight;
}

// Received files folder limit (setting "Received files: keep up to …"): oldest go first; their
// messages stay and show "Download" while a friend still has the file.
function filesLimitBytes() {
  const mb = Number($('filesLimit').value) || 0;
  return mb * 1024 * 1024;
}
async function enforceFilesLimit(keepId) {
  if (!window.duocall?.attEnforce) return;
  const removed = await window.duocall.attEnforce(filesLimitBytes(), keepId || null).catch(() => []);
  if (!removed.length) return;
  for (const id of removed) {
    st.files.delete(id);
    delete st.fileIndex[id];
    throttleCard(id, true);
  }
  saveJSON(FILES_KEY, st.fileIndex);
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
      const msg = st.byId.get(id);
      if (!msg?.f || msg.d || !groupHas(msg, p.clientId)) continue; // only files from chats they're in
      const src = await localFile(id);
      if (!src) continue;
      const meta = msg.f;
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
      const name = st.byId.get(id)?.f?.name || String(m.name || 'file');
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
          enforceFilesLimit(id);
        } else {
          const mime = st.byId.get(id)?.f?.mime || '';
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
      if (!groupHas(st.byId.get(id) || {}, p.clientId)) return;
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
  const msg = st.byId.get(id);
  const peers = msg ? peersOf(msg).filter((p) => p.fdc?.readyState === 'open') : [];
  if (!peers.length) { toast('Nobody from this chat is in the call to get it from'); return; }
  const size = msg.f?.size || 0;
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
  a.download = st.byId.get(id)?.f?.name || 'file';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

// ---------------------------------------------------------------- picture viewer
// Click a picture → it opens big inside DuoCall. ← / → go through the pictures of this chat.
const VIEW_MAX = 80 * 1024 * 1024; // bigger pictures: "Open in app"
let viewing = null;                // { id, url }
const viewable = (m) => !m.d && !!m.f?.thumb; // previews are only made for pictures
const viewList = () => st.chat.filter((m) => visible(m) && viewable(m));

async function openViewer(id) {
  const m = st.byId.get(id);
  if (!m || !viewable(m)) return openFile(id);
  dropViewerUrl();
  const v = { id };
  viewing = v;
  const img = $('viewerImg');
  const note = (text) => { $('viewerNote').textContent = text; $('viewerNote').classList.remove('hidden'); img.classList.remove('loading'); };
  $('viewer').classList.remove('hidden');
  $('viewerName').textContent = m.f.name;
  $('viewerNote').classList.add('hidden');
  const list = viewList();
  const i = list.findIndex((x) => x.id === id);
  $('viewerCount').textContent = list.length > 1 ? `${i + 1} of ${list.length}` : '';
  $('viewerPrev').classList.toggle('hidden', i <= 0);
  $('viewerNext').classList.toggle('hidden', i < 0 || i >= list.length - 1);
  img.onerror = () => { if (viewing === v && img.src !== m.f.thumb) { img.src = m.f.thumb; note("This picture can't be shown here — use “Open in app”."); } };
  img.src = m.f.thumb; // the preview right away, the full picture as soon as it's read
  img.classList.add('loading');
  const src = await localFile(id);
  if (viewing !== v) return;
  $('viewerOpen').classList.toggle('hidden', !src);
  $('viewerShow').classList.toggle('hidden', !src?.path);
  if (!src) return note("The full picture isn't on this computer — this is the preview. Close and press “Download” to get it.");
  if (src.size > VIEW_MAX) return note('This picture is too big to show here — use “Open in app”.');
  try {
    let blob = src.blob;
    if (!blob) {
      const parts = [];
      for (let off = 0; off < src.size;) {
        const b = await readBlock(src, off, 4 * 1024 * 1024);
        if (!b.byteLength) break;
        parts.push(b);
        off += b.byteLength;
      }
      blob = new Blob(parts, { type: m.f.mime || 'image/jpeg' });
    }
    if (viewing !== v) return;
    v.url = URL.createObjectURL(blob);
    img.src = v.url;
    img.classList.remove('loading');
  } catch {
    note("Couldn't read the picture — use “Open in app”.");
  }
}

function dropViewerUrl() {
  if (viewing?.url) URL.revokeObjectURL(viewing.url);
}
function closeViewer() {
  dropViewerUrl();
  viewing = null;
  $('viewer').classList.add('hidden');
  $('viewerImg').removeAttribute('src');
}
function stepViewer(d) {
  if (!viewing) return;
  const list = viewList();
  const next = list[list.findIndex((x) => x.id === viewing.id) + d];
  if (next) openViewer(next.id);
}

$('viewerClose').onclick = closeViewer;
$('viewerPrev').onclick = () => stepViewer(-1);
$('viewerNext').onclick = () => stepViewer(1);
$('viewerOpen').onclick = () => viewing && openFile(viewing.id);
$('viewerShow').onclick = () => viewing && openFile(viewing.id, true);
$('viewer').addEventListener('click', (e) => { if (e.target.classList.contains('viewer-stage')) closeViewer(); });
document.addEventListener('keydown', (e) => {
  if (!viewing) return;
  const act = { Escape: closeViewer, ArrowLeft: () => stepViewer(-1), ArrowRight: () => stepViewer(1) }[e.key];
  e.stopImmediatePropagation(); // no call shortcuts while looking at a picture
  if (act) { e.preventDefault(); act(); }
}, true);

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
    img.onclick = () => openViewer(m.id);
    img.title = 'Click to view';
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
    const m = st.byId.get(id);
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
  const box = el('div', 'msg ' + (mine ? 'me' : 'remote') + (m.d ? ' deleted' : ''));
  box.dataset.id = m.id;
  if (!mine) box.append(avatarEl(m.a, m.n, 'msg-av'));
  const col = el('div', 'msg-col');
  const d = new Date(m.t);
  const head = el('div', 'msg-head', (mine ? 'You' : (m.n || 'No name')) + ' · ' +
    d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }));
  head.title = d.toLocaleString();
  col.append(head);
  if (m.d) {
    col.append(el('div', 'msg-body gone', 'Message deleted'));
    box.append(col);
    return box;
  }
  if (m.q) col.append(buildQuote(m.q));
  if (m.x) {
    const body = el('div', 'msg-body');
    renderText(body, m.x);
    col.append(body);
  }
  if (m.f) col.append(buildFileCard(m));
  if (m.e) {
    const open = st.showOrig.has(m.id);
    const tog = el('button', 'msg-edited', open ? 'edited · hide original' : 'edited · see original');
    tog.title = 'Edited ' + new Date(m.e).toLocaleString();
    tog.onclick = () => { open ? st.showOrig.delete(m.id) : st.showOrig.add(m.id); rerenderMessage(m); };
    col.append(tog);
    if (open) {
      const orig = el('div', 'msg-original');
      orig.append(el('span', 'msg-original-label', 'Original'));
      renderText(orig, m.o ?? '');
      col.append(orig);
    }
  }
  col.append(buildReactions(m));
  box.append(col);
  const tools = el('div', 'msg-tools');
  const tool = (label, title, fn) => {
    const b = el('button', 'msg-tool', label);
    b.title = title;
    b.onclick = (e) => { e.stopPropagation(); fn(b); };
    tools.append(b);
  };
  tool('☺', 'React', (b) => openReactionPicker(m.id, b));
  tool('↩', 'Reply', () => startReply(m));
  if (mine && !m.f) tool('✎', 'Edit', () => startEdit(m));
  if (mine) tool('🗑', 'Delete for everyone', () => deleteMessage(m));
  box.append(tools);
  return box;
}

// ---------------------------------------------------------------- replies
const snippet = (m) => (m.f ? `📎 ${m.f.name}` : m.x).replace(/\s+/g, ' ').slice(0, 160);

// The quoted message above a reply: shows the original as it is now (edited / deleted),
// falling back to the copy stored with the reply. Click jumps to it.
function buildQuote(q) {
  const orig = st.byId.get(q.id);
  const box = el('button', 'msg-quote');
  const who = orig ? (orig.a === st.clientId ? 'You' : orig.n || 'Friend') : (q.a === st.clientId ? 'You' : q.n || 'Friend');
  box.append(el('span', 'quote-name', who));
  box.append(el('span', 'quote-text' + (orig?.d ? ' gone' : ''), orig?.d ? 'Message deleted' : orig ? snippet(orig) : q.x));
  box.title = 'Show the message';
  box.onclick = () => jumpTo(q.id);
  return box;
}

function jumpTo(id) {
  const target = st.msgEls.get(id);
  if (!target) {
    const view = st.chat.filter(visible);
    const idx = view.findIndex((m) => m.id === id);
    if (idx < 0) { toast("That message isn't in this chat anymore"); return; }
    st.renderCount = Math.max(st.renderCount, view.length - idx + 5);
    renderChat(true);
    return jumpTo(id);
  }
  target.scrollIntoView({ block: 'center', behavior: 'smooth' });
  target.classList.remove('flash');
  void target.offsetWidth;
  target.classList.add('flash');
}

function startReply(m) {
  if (m.d) return;
  st.replyTo = m.id;
  $('replyName').textContent = m.a === st.clientId ? 'yourself' : m.n || 'Friend';
  $('replyText').textContent = snippet(m);
  $('replyBar').classList.remove('hidden');
  toggleChat(true);
  $('chatInput').focus();
}

function cancelReply() {
  st.replyTo = null;
  $('replyBar').classList.add('hidden');
}

// Someone edited or deleted a message: refresh the replies that quote it.
function rerenderQuotes(id) {
  for (const [mid, box] of st.msgEls) {
    const m = st.byId.get(mid);
    if (m?.q?.id === id && box.isConnected) rerenderMessage(m, true);
  }
}

// Inline editing of your own message: Enter saves, Esc cancels.
function startEdit(m) {
  const box = st.msgEls.get(m.id);
  const body = box?.querySelector('.msg-body');
  if (!body) return;
  const ta = el('textarea', 'msg-edit');
  ta.value = m.x;
  ta.maxLength = 4000;
  const hint = el('div', 'msg-edit-hint', 'Enter to save · Esc to cancel');
  body.replaceWith(ta);
  ta.after(hint);
  box.classList.add('editing');
  const size = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight + 2, 200) + 'px'; };
  size();
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    if (save) editMessage(m, ta.value);
    rerenderMessage(m);
  };
  ta.addEventListener('input', size);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
  });
  ta.addEventListener('blur', () => finish(false));
}

function editMessage(m, text) {
  text = text.trim();
  if (!text || text === m.x || m.d || m.a !== st.clientId) return;
  if (m.o == null) m.o = m.x;
  m.x = text;
  m.e = Math.max(Date.now(), (m.e || 0) + 1);
  markDirty(m);
  sendTo(peersOf(m), { type: 'edit', id: m.id, x: m.x, e: m.e, o: m.o });
}

function deleteMessage(m) {
  if (m.d || m.a !== st.clientId) return;
  if (!confirm('Delete this message for everyone?\n\nFriends who are offline lose it the next time you talk.')) return;
  tombstone(m, Math.max(Date.now(), msgVersion(m) + 1));
  markDirty(m);
  rerenderMessage(m);
  sendTo(peersOf(m), { type: 'del', id: m.id, d: m.d });
}

let lastRenderedDay = null;
let lastShownT = 0;
let lastShown = null; // previous message in the list: follow-ups from the same person are grouped
const GROUP_GAP = 5 * 60 * 1000;
function appendMessage(m, live) {
  const list = $('chatList');
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  const day = new Date(m.t).toDateString();
  let newDay = false;
  if (day !== lastRenderedDay) {
    list.append(el('div', 'day-sep', dayLabel(m.t)));
    lastRenderedDay = day;
    newDay = true;
  }
  const box = buildMessage(m);
  // same person, a few minutes apart: no repeated name / avatar
  if (!newDay && lastShown && lastShown.a === m.a && m.t - lastShown.t < GROUP_GAP && list.lastElementChild?.classList.contains('msg')) {
    box.classList.add('cont');
  }
  lastShown = m;
  st.msgEls.set(m.id, box);
  list.append(box);
  lastShownT = Math.max(lastShownT, m.t);
  $('chatEmpty').classList.add('hidden');
  if (!live || atBottom || m.a === st.clientId) list.scrollTop = list.scrollHeight;
}

function rerenderMessage(m, quotesOnly) {
  const old = st.msgEls.get(m.id);
  if (old) {
    const box = buildMessage(m);
    if (old.classList.contains('cont')) box.classList.add('cont');
    st.msgEls.set(m.id, box);
    old.replaceWith(box);
  }
  if (!quotesOnly) rerenderQuotes(m.id);
}

// Only the newest RENDER_PAGE messages are in the DOM; "Show earlier" adds more.
function renderChat(keepScroll) {
  const list = $('chatList');
  const fromBottom = list.scrollHeight - list.scrollTop;
  list.querySelectorAll('.msg, .day-sep, .show-earlier, .chat-note').forEach((x) => x.remove());
  st.msgEls.clear();
  lastRenderedDay = null;
  lastShownT = 0;
  lastShown = null;
  const view = st.chat.filter(visible);
  const start = Math.max(0, view.length - st.renderCount);
  if (start > 0) {
    const more = el('button', 'show-earlier', `Show earlier messages (${start})`);
    more.onclick = () => { st.renderCount += RENDER_PAGE; renderChat(true); };
    list.append(more);
  }
  for (let i = start; i < view.length; i++) appendMessage(view[i], false);
  if (st.chatNote && st.chatNote.g === st.chatGroup) list.append(el('div', 'chat-note', st.chatNote.text));
  $('chatEmpty').classList.toggle('hidden', view.length > 0);
  $('chatEmpty').textContent = '';
  if (st.chatNote && st.chatNote.g === st.chatGroup && !view.length) $('chatEmpty').classList.add('hidden');
  if (st.chatGroup) $('chatEmpty').append(`New chat with ${groupNames(st.chatGroup)}.`, el('br'), `Only ${st.chatGroup.split(',').length > 2 ? 'you all' : 'you two'} see it. Say hi 👋`);
  else $('chatEmpty').append('Your chat with friends', el('br'), 'appears when they join.');
  list.scrollTop = keepScroll ? list.scrollHeight - fromBottom : list.scrollHeight;
}

function notifyMessage(m) {
  if (m.a === st.clientId) return;
  const chatVisible = !$('chat').classList.contains('hidden') && !document.fullscreenElement;
  if (!chatVisible) st.unread++;
  playSound('message');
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
  const gone = st.chat.filter(visible);
  if (!gone.length) return;
  const who = $('chatWith').textContent;
  if (!confirm(`Delete this chat${who ? ` (${who})` : ''} on this computer?\n\nYour other chats stay. Received files stay on disk. Others keep their history, and it may sync back on your next call.`)) return;
  const ids = new Set(gone.map((m) => m.id));
  st.chat = st.chat.filter((m) => !ids.has(m.id));
  reindex();
  fullSave = true;
  writeChat();
  renderChat();
}

function sendChat() {
  const input = $('chatInput');
  const text = input.value.trim();
  const g = currentGroup();
  if (!text || !g) return;
  const msg = { id: uuid(), g, a: st.clientId, n: st.settings.username, t: Date.now(), x: text };
  const q = st.replyTo && st.byId.get(st.replyTo);
  if (q && !q.d && q.g === g) msg.q = { id: q.id, a: q.a, n: q.n, x: snippet(q) };
  cancelReply();
  sendTo(peersOf(msg), { type: 'chat', msg });
  mergeMessages([msg]);
  playSound('send');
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
  const h = t.scrollHeight + (t.offsetHeight - t.clientHeight); // + borders (border-box)
  t.style.height = Math.min(h, 140) + 'px';
  t.style.overflowY = h > 140 ? 'auto' : 'hidden';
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
$('replyCancel').onclick = () => { cancelReply(); $('chatInput').focus(); };
$('chatInput').addEventListener('keydown', (e) => { if (e.key === 'Escape' && st.replyTo) { e.stopPropagation(); cancelReply(); } });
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
$('filesLimit').addEventListener('change', () => { saveSettings(); enforceFilesLimit(); });
loadChat().then(() => { resetChatSession(); enforceFilesLimit(); });
