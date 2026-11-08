'use strict';
// DuoCall renderer: calls for up to 3 people (WebRTC mesh — every pair connects directly) with
// mic, camera, screen/window sharing with system audio, and a persistent chat.
//
// Per pair of participants, the one who was in the room first ("offerer") creates four
// transceivers in a fixed order; the other side reuses them from the offer. Tracks are switched
// with replaceTrack(), so turning camera / screen on and off never needs renegotiation.
// Chat runs over a pre-negotiated DataChannel on each connection.
const SLOT = { AUDIO: 0, CAM: 1, SCREEN: 2, SCREEN_AUDIO: 3 };
const PROTOCOL = 2;

const PRESETS = {
  '720p30':  { w: 1280, h: 720,  fps: 30, kbps: 4000 },
  '720p60':  { w: 1280, h: 720,  fps: 60, kbps: 6000 },
  '1080p30': { w: 1920, h: 1080, fps: 30, kbps: 8000 },
  '1080p60': { w: 1920, h: 1080, fps: 60, kbps: 12000 },
};

const CHAT_KEY = 'duocall-chat';
const CHAT_MAX = 5000;      // messages kept on disk
const CHAT_SYNC = 500;      // messages offered to someone who joins

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const isElectron = !!window.duocall;

const st = {
  ws: null,
  myId: null,
  maxPeers: 3,
  peers: new Map(),      // id -> Peer
  focus: null,           // id of the peer whose screen is on the stage
  settings: null,
  clientId: null,        // stable per installation, marks "my" chat messages
  local: { mic: null, cam: null, screen: null },
  micOn: true,
  chat: [],              // persistent log, sorted by time
  chatIds: new Set(),
  unread: 0,
  statsTimer: null,
  levelTimer: null,
  leaving: false,
  hosting: null,         // room info when this app runs the server
  invite: null,
};

function emptyRemote() {
  return { name: '', mic: false, cam: false, screen: false, screenAudio: false };
}

// ---------------------------------------------------------------- settings
const FIELDS = ['username', 'serverUrl', 'room', 'password', 'turnUrl', 'turnUser', 'turnPass', 'codec'];
function loadSettings() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('duocall') || '{}'); } catch {}
  for (const f of FIELDS) if (saved[f] != null) $(f).value = saved[f];
  if (saved.quality) $('quality').value = saved.quality;
  if (saved.shareAudio != null) $('shareAudio').checked = saved.shareAudio;
  if (saved.screenAec != null) $('screenAec').checked = saved.screenAec;
  st.clientId = saved.clientId || (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2));
  const q = new URLSearchParams(location.search); // handy for testing: ?server=...&room=...
  if (q.get('server')) $('serverUrl').value = q.get('server');
  if (q.get('room')) $('room').value = q.get('room');
  if (q.get('code')) $('inviteCode').value = q.get('code');
  saveSettings();
}
function saveSettings() {
  const s = {};
  for (const f of FIELDS) s[f] = $(f).value.trim();
  s.quality = $('quality').value;
  s.shareAudio = $('shareAudio').checked;
  s.screenAec = $('screenAec').checked;
  s.clientId = st.clientId;
  try { localStorage.setItem('duocall', JSON.stringify(s)); } catch {}
  return s;
}

function normalizeWsUrl(u) {
  u = u.trim();
  if (/^https?:\/\//i.test(u)) return u.replace(/^http/i, 'ws');
  if (!/^wss?:\/\//i.test(u)) return 'ws://' + u;
  return u;
}

function iceServers() {
  const s = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  if (st.settings.turnUrl) {
    s.push({ urls: st.settings.turnUrl, username: st.settings.turnUser, credential: st.settings.turnPass });
  }
  return s;
}

// ---------------------------------------------------------------- peers
class Peer {
  constructor(id, offerer) {
    this.id = id;
    this.offerer = offerer;   // true: we were in the room first and send the offer
    this.pc = null;
    this.dc = null;
    this.pendingIce = [];
    this.remote = emptyRemote();
    this.prevStats = new Map();
    this.level = 0;
    this.buildDom();
  }

  get connected() { return this.pc?.connectionState === 'connected'; }
  get name() { return this.remote.name || 'Собеседник'; }

  buildDom() {
    // Participant card: camera or avatar + name. Lives in the stage grid or in the side tiles.
    const card = el('div', 'participant');
    const cam = el('video');
    cam.autoplay = true; cam.playsInline = true; cam.muted = true;
    const avatar = el('div', 'avatar', '?');
    const label = el('div', 'plabel');
    const nameEl = el('span', 'pname', 'Подключается…');
    const flags = el('span', 'pflags');
    label.append(nameEl, flags);
    card.append(cam, avatar, label);

    // Remote screen: on the stage when focused, otherwise in a small clickable tile.
    const screen = el('video', 'screen');
    screen.autoplay = true; screen.playsInline = true; screen.muted = true;
    const screenTile = el('div', 'tile screen-tile');
    const screenLabel = el('span', null, 'Экран');
    screenTile.append(screenLabel);
    screenTile.title = 'Показать крупно';
    screenTile.onclick = () => { st.focus = this.id; updateLayout(); };

    const voice = el('audio'); voice.autoplay = true;
    const screenAudio = el('audio'); screenAudio.autoplay = true;
    voice.volume = Number($('volume').value);
    screenAudio.volume = Number($('screenVolume').value);
    $('audioSinks').append(voice, screenAudio);

    this.dom = { card, cam, avatar, nameEl, flags, screen, screenTile, screenLabel, voice, screenAudio };
  }

  destroy() {
    if (this.dc) { this.dc.onclose = null; this.dc.close(); }
    if (this.pc) { this.pc.onconnectionstatechange = null; this.pc.close(); }
    for (const k of ['card', 'screen', 'screenTile', 'voice', 'screenAudio']) this.dom[k].remove();
    for (const k of ['cam', 'screen', 'voice', 'screenAudio']) this.dom[k].srcObject = null;
  }

  transceiver(slot) { return this.pc ? this.pc.getTransceivers()[slot] : null; }
}

function createPeer(id, offerer) {
  st.peers.get(id)?.destroy();
  const p = new Peer(id, offerer);
  st.peers.set(id, p);
  const pc = new RTCPeerConnection({ iceServers: iceServers(), bundlePolicy: 'max-bundle' });
  p.pc = pc;

  pc.onicecandidate = (e) => { if (e.candidate) send({ type: 'ice', to: id, candidate: e.candidate }); };
  pc.ontrack = (e) => {
    const slot = pc.getTransceivers().indexOf(e.transceiver);
    const stream = new MediaStream([e.track]);
    if (slot === SLOT.AUDIO) p.dom.voice.srcObject = stream;
    else if (slot === SLOT.CAM) p.dom.cam.srcObject = stream;
    else if (slot === SLOT.SCREEN) p.dom.screen.srcObject = stream;
    else if (slot === SLOT.SCREEN_AUDIO) p.dom.screenAudio.srcObject = stream;
  };
  pc.onconnectionstatechange = () => {
    if (st.peers.get(id) !== p) return;
    if (pc.connectionState === 'connected') { sendState(id); applySenderParams(); }
    updateLayout();
  };

  setupChatChannel(p);

  if (offerer) {
    pc.addTransceiver('audio', { direction: 'sendrecv' });
    pc.addTransceiver('video', { direction: 'sendrecv' });
    pc.addTransceiver('video', { direction: 'sendrecv' });
    pc.addTransceiver('audio', { direction: 'sendrecv' }); // screen / system audio
    attachLocalTracks(p);
    applyCodecPreference(p);
  }
  updateLayout();
  return p;
}

function removePeer(id) {
  const p = st.peers.get(id);
  if (!p) return;
  p.destroy();
  st.peers.delete(id);
  if (st.focus === id) st.focus = null;
  updateLayout();
}

function closeAllPeers() {
  for (const p of st.peers.values()) p.destroy();
  st.peers.clear();
  st.focus = null;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}

function attachLocalTracks(p) {
  const t = p.pc.getTransceivers();
  const mic = st.local.mic?.getAudioTracks()[0];
  const cam = st.local.cam?.getVideoTracks()[0];
  const scr = st.local.screen?.getVideoTracks()[0];
  const scrAudio = st.local.screen?.getAudioTracks()[0];
  t[SLOT.AUDIO]?.sender.replaceTrack(mic || null);
  t[SLOT.CAM]?.sender.replaceTrack(cam || null);
  t[SLOT.SCREEN]?.sender.replaceTrack(scr || null);
  t[SLOT.SCREEN_AUDIO]?.sender.replaceTrack(scrAudio || null);
}

function replaceOnAll(slot, track) {
  return Promise.all([...st.peers.values()].map((p) => p.transceiver(slot)?.sender.replaceTrack(track)));
}

function applyCodecPreference(p) {
  const pref = st.settings.codec;
  if (!pref || pref === 'auto' || !RTCRtpReceiver.getCapabilities) return;
  const caps = RTCRtpReceiver.getCapabilities('video');
  if (!caps) return;
  const first = caps.codecs.filter((c) => c.mimeType.toLowerCase() === pref.toLowerCase());
  if (!first.length) { console.warn('codec not supported', pref); return; }
  const rest = caps.codecs.filter((c) => c.mimeType.toLowerCase() !== pref.toLowerCase());
  for (const slot of [SLOT.CAM, SLOT.SCREEN]) {
    try { p.transceiver(slot).setCodecPreferences([...first, ...rest]); } catch (e) { console.warn(e); }
  }
}

// Screen audio is music/games, not voice: stereo Opus with a high bitrate on the second audio
// m-section. Applied to both descriptions — the remote one makes our encoder send stereo,
// our local one makes our decoder keep stereo instead of downmixing.
function tuneScreenAudioSdp(desc) {
  let audioIdx = 0;
  const sdp = desc.sdp.split(/(?=^m=)/m).map((sec) => {
    if (!sec.startsWith('m=audio') || audioIdx++ !== 1) return sec;
    const pt = /a=rtpmap:(\d+) opus\/48000/i.exec(sec)?.[1];
    if (!pt) return sec;
    return sec.replace(new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`), (_m, params) => {
      const kept = params.split(';').filter((x) => x && !/^(stereo|sprop-stereo|maxaveragebitrate|usedtx)=/.test(x));
      return `a=fmtp:${pt} ` + [...kept, 'stereo=1', 'sprop-stereo=1', 'maxaveragebitrate=160000', 'usedtx=0'].join(';');
    });
  }).join('');
  return { type: desc.type, sdp };
}

async function setLocal(p, desc) {
  try {
    await p.pc.setLocalDescription(tuneScreenAudioSdp(desc));
  } catch (e) {
    console.warn('stereo SDP rejected, using default', e);
    await p.pc.setLocalDescription(desc);
  }
}

async function makeOffer(p) {
  const offer = await p.pc.createOffer();
  await setLocal(p, offer);
  send({ type: 'offer', to: p.id, sdp: p.pc.localDescription });
}

async function handleOffer(p, sdp) {
  const pc = p.pc;
  await pc.setRemoteDescription(tuneScreenAudioSdp(sdp));
  for (const t of pc.getTransceivers()) t.direction = 'sendrecv';
  attachLocalTracks(p);
  applyCodecPreference(p);
  const answer = await pc.createAnswer();
  await setLocal(p, answer);
  send({ type: 'answer', to: p.id, sdp: pc.localDescription });
  await flushIce(p);
}

async function flushIce(p) {
  const list = p.pendingIce;
  p.pendingIce = [];
  for (const c of list) await p.pc.addIceCandidate(c).catch(() => {});
}

// Bitrate / framerate caps — without these WebRTC keeps 1080p60 blurry.
let paramsChain = Promise.resolve();
function applySenderParams() {
  // Serialize: overlapping get/setParameters calls invalidate each other's transaction.
  paramsChain = paramsChain.then(doApplySenderParams, doApplySenderParams);
  return paramsChain;
}

async function setEncoding(sender, patch, extra) {
  try {
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) return;
    Object.assign(params.encodings[0], patch);
    if (extra) Object.assign(params, extra);
    await sender.setParameters(params);
  } catch (e) {
    console.warn('setParameters failed', e);
  }
}

async function doApplySenderParams() {
  const q = PRESETS[$('quality').value];
  for (const p of st.peers.values()) {
    if (!p.pc?.remoteDescription) continue;
    const scr = p.transceiver(SLOT.SCREEN);
    if (scr) {
      await setEncoding(scr.sender,
        { maxBitrate: q.kbps * 1000, maxFramerate: q.fps, scaleResolutionDownBy: 1, priority: 'high', networkPriority: 'high' },
        { degradationPreference: q.fps >= 60 ? 'maintain-framerate' : 'maintain-resolution' });
    }
    const cam = p.transceiver(SLOT.CAM);
    if (cam) await setEncoding(cam.sender, { maxBitrate: 1500 * 1000 });
    const sa = p.transceiver(SLOT.SCREEN_AUDIO);
    if (sa) await setEncoding(sa.sender, { maxBitrate: 160 * 1000 });
  }
}

// ---------------------------------------------------------------- UI
function setStatus(text, level = '') {
  const e = $('status');
  e.textContent = text;
  e.className = 'status ' + level;
}

function showScreen(name) {
  $('join').classList.toggle('hidden', name !== 'join');
  $('call').classList.toggle('hidden', name !== 'call');
}

// Move a node into `parent` (before `before`) and resume playback of any video inside —
// browsers pause media elements when they are moved.
function place(node, parent, before = null) {
  if (node.parentElement === parent && (!before || node.nextSibling === before)) return;
  parent.insertBefore(node, before);
  const videos = node.tagName === 'VIDEO' ? [node] : [...node.querySelectorAll('video')];
  videos.forEach((v) => v.play().catch(() => {}));
}

function joinNames(names) {
  if (names.length <= 1) return names.join('');
  return names.slice(0, -1).join(', ') + ' и ' + names[names.length - 1];
}

function updatePeerCard(p) {
  const d = p.dom;
  const r = p.remote;
  d.nameEl.textContent = p.connected ? p.name : (r.name ? r.name + ' · соединяемся…' : 'Подключается…');
  d.flags.textContent = (p.connected && !r.mic ? ' 🔇' : '') + (r.screen ? ' 🖥' : '');
  d.avatar.textContent = r.name ? r.name.trim()[0].toUpperCase() : '?';
  const showCam = p.connected && r.cam;
  d.cam.classList.toggle('hidden', !showCam);
  d.avatar.classList.toggle('hidden', showCam);
  d.card.classList.toggle('speaking', p.connected && r.mic && p.level > 0.02);
  d.screenLabel.textContent = `Экран: ${p.name}`;
}

function updateLayout() {
  const peers = [...st.peers.values()];
  const connected = peers.filter((p) => p.connected);
  const sharers = connected.filter((p) => p.remote.screen);
  if (!sharers.some((p) => p.id === st.focus)) st.focus = sharers[0]?.id ?? null;
  const focus = st.focus ? st.peers.get(st.focus) : null;

  const grid = $('stageGrid');
  const stageScreen = $('stageScreen');
  const tiles = $('tiles');
  const anchor = $('tileLocalCam'); // remote tiles go before the local ones

  peers.forEach(updatePeerCard);

  for (const p of peers) {
    const sharing = p.connected && p.remote.screen;
    if (focus) {
      // Screen-share mode: the focused screen fills the stage, everyone else goes to the side.
      place(p.dom.card, tiles, anchor);
      if (p === focus) {
        place(p.dom.screen, stageScreen);
        p.dom.screenTile.remove();
      } else if (sharing) {
        place(p.dom.screen, p.dom.screenTile, p.dom.screenTile.firstChild);
        place(p.dom.screenTile, tiles, anchor);
      } else {
        p.dom.screenTile.remove();
      }
    } else {
      // Gallery mode: participants share the stage.
      place(p.dom.card, grid);
      p.dom.screenTile.remove();
      p.dom.screen.remove();
    }
  }
  stageScreen.classList.toggle('hidden', !focus);
  grid.classList.toggle('hidden', !!focus || !peers.length);
  grid.dataset.count = String(peers.length);
  $('placeholder').classList.toggle('hidden', peers.length > 0);
  $('placeholderText').textContent = st.ws ? 'Ждём собеседников…' : 'Подключение…';

  $('tileLocalCam').classList.toggle('active', !!st.local.cam);
  $('tileLocalScreen').classList.toggle('active', !!st.local.screen);
  tiles.classList.toggle('empty', !tiles.querySelector('.participant, .screen-tile, .tile.active'));

  // status line
  if (st.ws) {
    const count = `(${1 + peers.length}/${st.maxPeers})`;
    if (connected.length) setStatus(`В звонке с ${joinNames(connected.map((p) => p.name))} ${count}`, 'ok');
    else if (peers.length) setStatus(`Соединяемся… ${count}`, 'warn');
    else setStatus(`В комнате. Ждём собеседников… ${count}`, 'warn');
  }
  const flags = sharers.map((p) => `🖥 ${p.name} показывает экран${p.remote.screenAudio ? ' со звуком' : ''}`);
  if (sharers.length > 1) flags.push('нажмите на экран сбоку, чтобы переключиться');
  $('remoteFlags').textContent = flags.join(' · ');

  $('btnMic').classList.toggle('on', st.micOn && !!st.local.mic);
  $('btnMic').textContent = !st.local.mic ? 'Нет микрофона' : st.micOn ? 'Микрофон' : 'Микрофон выкл';
  $('btnCam').classList.toggle('on', !!st.local.cam);
  $('btnShare').classList.toggle('live', !!st.local.screen);
  $('btnShare').textContent = st.local.screen ? 'Остановить показ' : 'Показать экран';
  $('btnFull').classList.toggle('hidden', !(focus || connected.some((p) => p.remote.cam)));
  $('screenVolumeWrap').classList.toggle('hidden', !sharers.some((p) => p.remote.screenAudio));

  const canChat = peers.some((p) => p.dc?.readyState === 'open');
  $('chatInput').disabled = !canChat;
  $('chatInput').placeholder = canChat ? 'Сообщение… (Enter — отправить)' : 'Писать можно, когда в комнате есть кто-то ещё';
  $('chatBadge').textContent = st.unread > 99 ? '99+' : String(st.unread);
  $('chatBadge').classList.toggle('hidden', !st.unread);
}

// Highlight whoever is speaking.
function pollLevels() {
  for (const p of st.peers.values()) {
    const src = p.transceiver(SLOT.AUDIO)?.receiver.getSynchronizationSources?.()[0];
    const level = src && performance.now() - src.timestamp < 500 ? src.audioLevel || 0 : 0;
    const changed = (level > 0.02) !== (p.level > 0.02);
    p.level = level;
    if (changed) updatePeerCard(p);
  }
}

// ---------------------------------------------------------------- signaling
function send(msg) {
  if (st.ws && st.ws.readyState === WebSocket.OPEN) st.ws.send(JSON.stringify(msg));
}

// Try every address in parallel (LAN / Tailscale / internet) — first one that opens wins.
function connectSignaling(urls, room, password) {
  return new Promise((resolve, reject) => {
    let winner = null;
    let failed = 0;
    const sockets = [];
    const fail = () => {
      if (++failed >= urls.length && !winner) {
        clearTimeout(timer);
        reject(new Error('Не удалось достучаться до комнаты. Создатель комнаты ещё в ней?'));
      }
    };
    const timer = setTimeout(() => {
      if (winner) return;
      sockets.forEach((w) => w.close());
      reject(new Error('Не удалось достучаться до комнаты (таймаут). Если вы в разных сетях — см. подсказку у создателя комнаты.'));
    }, 9000);

    for (const url of urls) {
      let ws;
      try { ws = new WebSocket(url); } catch { fail(); continue; }
      sockets.push(ws);
      let opened = false;
      let counted = false;
      const onFail = () => { if (!opened && !counted) { counted = true; fail(); } };
      ws.onerror = onFail;
      ws.onclose = onFail;
      ws.onopen = () => {
        opened = true;
        if (winner) return ws.close();
        winner = ws;
        clearTimeout(timer);
        for (const other of sockets) if (other !== ws) other.close();
        useSocket(ws);
        send({ type: 'join', v: PROTOCOL, room, password });
        resolve();
      };
    }
    if (!urls.length) reject(new Error('Нет адресов для подключения'));
  });
}

function useSocket(ws) {
  st.ws = ws;
  ws.onerror = null;
  ws.onclose = () => {
    if (st.ws !== ws || st.leaving) return;
    st.ws = null;
    closeAllPeers();
    updateLayout();
    setStatus(st.hosting ? 'Сервер комнаты остановлен'
      : 'Комната закрыта — создатель вышел или пропала связь', 'bad');
  };
  ws.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    onSignal(msg).catch((err) => console.error('signal error', msg.type, err));
  };
}

async function onSignal(msg) {
  const from = msg.from;
  const p = from ? st.peers.get(from) : null;
  switch (msg.type) {
    case 'joined':
      if (!Array.isArray(msg.peers)) {
        await leave();
        return joinError('У создателя комнаты старая версия DuoCall — обновитесь оба до одной версии');
      }
      st.myId = msg.id;
      st.maxPeers = msg.max || 3;
      // We are the newcomer: everyone already inside will send us an offer.
      for (const id of msg.peers) createPeer(id, false);
      updateLayout();
      break;

    case 'peer-joined':
      await makeOffer(createPeer(msg.id, true));
      break;

    case 'peer-left':
      removePeer(msg.id);
      break;

    case 'offer': {
      const peer = p && !p.offerer ? p : createPeer(from, false);
      await handleOffer(peer, msg.sdp);
      break;
    }

    case 'answer':
      if (!p) return;
      await p.pc.setRemoteDescription(tuneScreenAudioSdp(msg.sdp));
      await flushIce(p);
      await applySenderParams();
      break;

    case 'ice':
      if (!p) return;
      if (p.pc.remoteDescription) await p.pc.addIceCandidate(msg.candidate).catch(() => {});
      else p.pendingIce.push(msg.candidate);
      break;

    case 'state':
      if (!p) return;
      p.remote = {
        name: String(msg.name || '').slice(0, 32),
        mic: !!msg.mic, cam: !!msg.cam, screen: !!msg.screen, screenAudio: !!msg.screenAudio,
      };
      updateLayout();
      break;

    case 'error': {
      const text = {
        'room-full': `В комнате уже ${msg.max === 2 ? 'двое' : 'трое'} — больше не поместится`,
        'bad-password': 'Неверный пароль сервера',
        'no-room': 'Не указана комната',
        'old-version': 'У создателя комнаты новая версия DuoCall — обновитесь',
      }[msg.error] || msg.error;
      await leave();
      joinError(text);
      break;
    }
  }
}

// Without `to` the server relays to everyone in the room.
function sendState(to) {
  send({
    type: 'state',
    to,
    name: st.settings?.username || '',
    mic: !!st.local.mic && st.micOn,
    cam: !!st.local.cam,
    screen: !!st.local.screen,
    screenAudio: !!st.local.screen?.getAudioTracks().length,
  });
}

// ---------------------------------------------------------------- invite codes
function encodeInvite(info) {
  const json = JSON.stringify({ v: 1, a: info.addrs.map((x) => x.host), p: info.port, r: info.room, k: info.password });
  return 'duo:' + btoa(json).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeInvite(code) {
  const m = /duo:([A-Za-z0-9_-]+)/.exec(code || '');
  if (!m) throw new Error('Это не похоже на код приглашения (он начинается с duo:)');
  let b64 = m[1].replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  let data;
  try { data = JSON.parse(atob(b64)); } catch { throw new Error('Код повреждён — скопируйте его целиком'); }
  if (!Array.isArray(data.a) || !data.p || !data.r) throw new Error('Код повреждён — скопируйте его целиком');
  return { urls: data.a.map((h) => `ws://${h}:${data.p}`), room: data.r, password: data.k || '' };
}

// Public IP as seen by a STUN server — included in the invite in case the port is forwarded manually.
function stunPublicIp(timeoutMs = 2500) {
  return new Promise((resolve) => {
    const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    const done = (ip) => { clearTimeout(t); pc.close(); resolve(ip); };
    const t = setTimeout(() => done(null), timeoutMs);
    pc.onicecandidate = (e) => {
      const c = e.candidate;
      if (c && c.type === 'srflx' && c.address && c.address.includes('.')) done(c.address);
    };
    pc.createDataChannel('x');
    pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(() => done(null));
  });
}

function describeHosting(info) {
  const kinds = new Set(info.addrs.map((a) => a.kind));
  if (info.upnp.ok) return '✓ Порт открыт на роутере — код работает через интернет.';
  if (kinds.has('internet')) return 'Код работает через интернет (у вас белый IP).';
  const parts = ['Код точно сработает в одной Wi-Fi сети'];
  if (kinds.has('tailscale')) parts[0] += ' и через Tailscale';
  return parts[0] + `. Через интернет — только если у всех Tailscale (роутер не открыл порт: ${info.upnp.reason}).`;
}

// ---------------------------------------------------------------- local media
async function startMic() {
  try {
    st.local.mic = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
  } catch (e) {
    console.warn('no microphone', e);
    st.local.mic = null;
  }
}

function toggleMic() {
  if (!st.local.mic) return;
  st.micOn = !st.micOn;
  for (const t of st.local.mic.getAudioTracks()) t.enabled = st.micOn;
  sendState();
  updateLayout();
}

async function toggleCam() {
  if (st.local.cam) {
    st.local.cam.getTracks().forEach((t) => t.stop());
    st.local.cam = null;
    $('localCam').srcObject = null;
    await replaceOnAll(SLOT.CAM, null);
  } else {
    try {
      st.local.cam = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
        audio: false,
      });
    } catch (e) {
      alert('Камера недоступна: ' + e.message);
      return;
    }
    $('localCam').srcObject = st.local.cam;
    await replaceOnAll(SLOT.CAM, st.local.cam.getVideoTracks()[0]);
  }
  sendState();
  updateLayout();
}

function screenConstraints() {
  const p = PRESETS[$('quality').value];
  return {
    width: { max: p.w },
    height: { max: p.h },
    frameRate: { ideal: p.fps, max: p.fps },
  };
}

function tuneScreenTrack(track) {
  const p = PRESETS[$('quality').value];
  // 'motion' tells the encoder to keep fps (games/video), 'detail' keeps text crisp.
  track.contentHint = p.fps >= 60 ? 'motion' : 'detail';
  return track.applyConstraints(screenConstraints()).catch((e) => console.warn('applyConstraints', e));
}

// System audio for the shared screen. System loopback also contains what this app plays —
// the other people's voices — so they would hear themselves. restrictOwnAudio is meant to fix
// that but isn't supported on Linux; echo cancellation removes it (measured ~55 dB) and keeps
// music in stereo, at the cost of slight ducking while someone talks.
const SCREEN_AUDIO_CONSTRAINTS = {
  echoCancellation: true,
  noiseSuppression: false,
  autoGainControl: false,
  channelCount: 2,
  sampleRate: 48000,
  restrictOwnAudio: true,
  suppressLocalAudioPlayback: false,
};

async function captureScreen(sourceId, withAudio) {
  SCREEN_AUDIO_CONSTRAINTS.echoCancellation = $('screenAec').checked;
  if (isElectron) await window.duocall.selectSource(sourceId, withAudio);
  return navigator.mediaDevices.getDisplayMedia({
    video: screenConstraints(),
    audio: withAudio ? SCREEN_AUDIO_CONSTRAINTS : false,
    systemAudio: withAudio ? 'include' : 'exclude',
  });
}

async function startShare() {
  let id = null;
  if (isElectron) {
    id = await pickSource();
    if (!id) return;
  }
  const wantAudio = $('shareAudio').checked;
  let stream;
  try {
    stream = await captureScreen(id, wantAudio);
  } catch (e) {
    if (e.name === 'NotAllowedError' && !wantAudio) return; // user cancelled the picker
    if (wantAudio) {
      console.warn('capture with audio failed, retrying without', e);
      try {
        stream = await captureScreen(id, false);
        toast('Звук экрана недоступен на этой системе — показываю без звука');
      } catch (e2) { e = e2; }
    }
    if (!stream) {
      if (e.name !== 'NotAllowedError' && e.name !== 'AbortError') alert('Не удалось захватить экран: ' + e.message);
      return;
    }
  }
  if (wantAudio && stream.getAudioTracks().length === 0) toast('Система не отдала звук экрана — показываю без звука');
  const track = stream.getVideoTracks()[0];
  await tuneScreenTrack(track);
  track.addEventListener('ended', () => stopShare());
  st.local.screen = stream;
  $('localScreen').srcObject = stream;
  await replaceOnAll(SLOT.SCREEN, track);
  await replaceOnAll(SLOT.SCREEN_AUDIO, stream.getAudioTracks()[0] || null);
  await applySenderParams();
  sendState();
  updateLayout();
  warnUpload();
}

// With two viewers the screen is encoded and uploaded twice.
function warnUpload() {
  const q = PRESETS[$('quality').value];
  const viewers = [...st.peers.values()].filter((p) => p.connected).length;
  if (st.local.screen && viewers > 1 && q.kbps >= 8000) {
    toast(`Экран смотрят ${viewers} человека — нужна отдача ~${Math.round(q.kbps * viewers / 1000) + 2} Мбит/с. ` +
      'Если у зрителей тормозит, выберите 1080p · 30 или 720p.');
  }
}

async function stopShare() {
  if (!st.local.screen) return;
  st.local.screen.getTracks().forEach((t) => t.stop());
  st.local.screen = null;
  $('localScreen').srcObject = null;
  await replaceOnAll(SLOT.SCREEN, null);
  await replaceOnAll(SLOT.SCREEN_AUDIO, null);
  sendState();
  updateLayout();
}

async function onQualityChange() {
  saveSettings();
  if (st.local.screen) await tuneScreenTrack(st.local.screen.getVideoTracks()[0]);
  await applySenderParams();
}

// ---------------------------------------------------------------- source picker (Electron)
function pickSource() {
  return new Promise(async (resolve) => {
    let sources;
    try {
      sources = await window.duocall.getSources();
    } catch (e) {
      alert('Не удалось получить список экранов: ' + e.message +
        (window.duocall.platform === 'darwin' ? '\n\nРазрешите запись экрана: Системные настройки → Конфиденциальность → Запись экрана.' : ''));
      return resolve(null);
    }
    if (!sources.length) {
      alert('Система не дала ни одного экрана для показа.' +
        (window.duocall.platform === 'darwin' ? '\n\nРазрешите запись экрана: Системные настройки → Конфиденциальность → Запись экрана, затем перезапустите DuoCall.' : ''));
      return resolve(null);
    }
    // Wayland portal already let the user choose — there is exactly one source.
    if (sources.length === 1) return resolve(sources[0].id);

    const modal = $('picker');
    const grid = $('pickerGrid');
    let kind = 'screen';
    const done = (id) => {
      modal.classList.add('hidden');
      document.removeEventListener('keydown', onKey);
      resolve(id);
    };
    const onKey = (e) => { if (e.key === 'Escape') done(null); };
    const render = () => {
      grid.innerHTML = '';
      for (const tab of modal.querySelectorAll('.tab')) tab.classList.toggle('active', tab.dataset.kind === kind);
      for (const s of sources.filter((x) => x.kind === kind)) {
        const b = el('button', 'source');
        const img = el(s.thumbnail ? 'img' : 'div');
        if (s.thumbnail) img.src = s.thumbnail; else img.className = 'noimg';
        b.append(img, el('span', null, s.name));
        b.onclick = () => done(s.id);
        grid.append(b);
      }
    };
    for (const tab of modal.querySelectorAll('.tab')) tab.onclick = () => { kind = tab.dataset.kind; render(); };
    $('pickerClose').onclick = () => done(null);
    document.addEventListener('keydown', onKey);
    render();
    modal.classList.remove('hidden');
  });
}

// ---------------------------------------------------------------- chat (persistent + synced)
// A message: { id, a: author clientId, n: author name, t: timestamp ms, x: text }
// In the app the history is a file (see main.js); in a plain browser — localStorage.
async function loadChat() {
  let list = null;
  if (window.duocall?.chatLoad) list = await window.duocall.chatLoad().catch(() => null);
  if (!Array.isArray(list)) {
    try { list = JSON.parse(localStorage.getItem(CHAT_KEY) || '[]'); } catch { list = []; }
  }
  st.chat = Array.isArray(list) ? list.filter(validMsg).map(cleanMsg).sort((x, y) => x.t - y.t) : [];
  st.chatIds = new Set(st.chat.map((m) => m.id));
}

function writeChat() {
  if (st.chat.length > CHAT_MAX) {
    st.chat = st.chat.slice(-CHAT_MAX);
    st.chatIds = new Set(st.chat.map((m) => m.id));
  }
  if (window.duocall?.chatSave) {
    window.duocall.chatSave(st.chat).catch((e) => console.warn('chat save failed', e));
  } else {
    try { localStorage.setItem(CHAT_KEY, JSON.stringify(st.chat)); } catch (e) { console.warn('chat save failed', e); }
  }
}

let saveTimer = null;
function saveChat() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(writeChat, 150); // coalesce a burst (e.g. history sync) into one write
}

function validMsg(m) {
  return m && typeof m.id === 'string' && m.id.length <= 64 && typeof m.x === 'string' &&
    typeof m.t === 'number' && isFinite(m.t) && typeof m.a === 'string';
}

function cleanMsg(m) {
  return { id: m.id.slice(0, 64), a: m.a.slice(0, 64), n: String(m.n || '').slice(0, 32), t: m.t, x: m.x.slice(0, 4000) };
}

// Insert messages we don't have yet; returns the ones that were new.
function mergeMessages(list) {
  const added = [];
  for (const raw of list) {
    if (!validMsg(raw) || st.chatIds.has(raw.id)) continue;
    const m = cleanMsg(raw);
    st.chatIds.add(m.id);
    added.push(m);
  }
  if (!added.length) return added;
  added.sort((x, y) => x.t - y.t);
  const appendOnly = !st.chat.length || added[0].t >= st.chat[st.chat.length - 1].t;
  st.chat.push(...added);
  if (!appendOnly) st.chat.sort((x, y) => x.t - y.t);
  saveChat();
  if (appendOnly) added.forEach((m) => renderMessage(m, true));
  else renderChat();
  return added;
}

function setupChatChannel(p) {
  // negotiated + fixed id: both sides create it themselves, no extra signaling needed.
  const dc = p.pc.createDataChannel('chat', { negotiated: true, id: 0, ordered: true });
  p.dc = dc;
  dc.onopen = () => {
    // Tell the other side which recent messages we have, so it can send what we missed.
    const recent = st.chat.slice(-CHAT_SYNC);
    dc.send(JSON.stringify({ type: 'chat-have', ids: recent.map((m) => m.id), since: recent.length === CHAT_SYNC ? recent[0].t : 0 }));
    updateLayout();
  };
  dc.onclose = () => updateLayout();
  dc.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === 'chat' && m.msg) {
      const added = mergeMessages([m.msg]);
      if (added.length) notifyMessage(added[0]);
    } else if (m.type === 'chat-have' && Array.isArray(m.ids)) {
      const theirs = new Set(m.ids);
      const since = Number(m.since) || 0;
      const missing = st.chat.slice(-CHAT_SYNC).filter((x) => x.t >= since && !theirs.has(x.id));
      if (missing.length) dc.send(JSON.stringify({ type: 'chat-sync', msgs: missing }));
    } else if (m.type === 'chat-sync' && Array.isArray(m.msgs)) {
      const added = mergeMessages(m.msgs.slice(0, CHAT_SYNC));
      if (added.length) toast(`Чат: подтянуто ${added.length} ${plural(added.length, 'сообщение', 'сообщения', 'сообщений')}, которых у вас не было`);
    }
  };
}

function plural(n, one, few, many) {
  const n10 = n % 10, n100 = n % 100;
  if (n10 === 1 && n100 !== 11) return one;
  if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return few;
  return many;
}

function sendChat() {
  const input = $('chatInput');
  const text = input.value.trim();
  const open = [...st.peers.values()].filter((p) => p.dc?.readyState === 'open');
  if (!text || !open.length) return;
  const msg = {
    id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`,
    a: st.clientId, n: st.settings.username, t: Date.now(), x: text,
  };
  for (const p of open) p.dc.send(JSON.stringify({ type: 'chat', msg }));
  mergeMessages([msg]);
  input.value = '';
  autosizeChatInput();
  $('chatList').scrollTop = $('chatList').scrollHeight;
}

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
  if (diff === 0) return 'Сегодня';
  if (diff === 1) return 'Вчера';
  return day.toLocaleDateString('ru-RU', {
    day: 'numeric', month: 'long', year: day.getFullYear() === today.getFullYear() ? undefined : 'numeric',
  });
}

let lastRenderedDay = null;
function renderMessage(m, live) {
  const list = $('chatList');
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  const d = new Date(m.t);
  if (d.toDateString() !== lastRenderedDay) {
    list.append(el('div', 'day-sep', dayLabel(m.t)));
    lastRenderedDay = d.toDateString();
  }
  const mine = m.a === st.clientId;
  const box = el('div', 'msg ' + (mine ? 'me' : 'remote'));
  const time = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  box.append(el('div', 'msg-head', (mine ? 'Вы' : (m.n || 'Без имени')) + ' · ' + time));
  const body = el('div', 'msg-body');
  renderText(body, m.x);
  box.append(body);
  list.append(box);
  $('chatEmpty').classList.add('hidden');
  if (!live || atBottom || mine) list.scrollTop = list.scrollHeight;
}

function renderChat() {
  const list = $('chatList');
  list.querySelectorAll('.msg, .day-sep').forEach((x) => x.remove());
  lastRenderedDay = null;
  for (const m of st.chat) renderMessage(m, false);
  $('chatEmpty').classList.toggle('hidden', st.chat.length > 0);
  list.scrollTop = list.scrollHeight;
}

function notifyMessage(m) {
  if (m.a === st.clientId) return;
  const chatVisible = !$('chat').classList.contains('hidden') && !document.fullscreenElement;
  if (!chatVisible) st.unread++;
  if (!chatVisible || !document.hasFocus()) beep();
  const who = m.n || 'Собеседник';
  if (document.fullscreenElement) toast(`${who}: ${m.x}`);
  if (!document.hasFocus() && 'Notification' in window) {
    try { new Notification(who, { body: m.x.slice(0, 200), silent: true }); } catch {}
  }
  updateLayout();
}

function clearChat() {
  if (!st.chat.length) return;
  if (!confirm('Удалить историю чата на этом компьютере?\n\nУ остальных участников она останется и при следующем звонке может подтянуться обратно.')) return;
  st.chat = [];
  st.chatIds.clear();
  try { localStorage.removeItem(CHAT_KEY); } catch {}
  writeChat();
  renderChat();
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

let audioCtx = null;
function beep() {
  try {
    audioCtx = audioCtx || new AudioContext();
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.frequency.value = 880;
    g.gain.setValueAtTime(0.0001, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.15, audioCtx.currentTime + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.25);
    o.connect(g).connect(audioCtx.destination);
    o.start();
    o.stop(audioCtx.currentTime + 0.3);
  } catch {}
}

// ---------------------------------------------------------------- toast & fullscreen
function toast(text) {
  const t = el('div', 'toast', text.length > 200 ? text.slice(0, 200) + '…' : text);
  $('toasts').append(t);
  setTimeout(() => t.classList.add('out'), 5500);
  setTimeout(() => t.remove(), 6000);
}

function toggleFullscreen() {
  if (document.fullscreenElement) return document.exitFullscreen().catch(() => {});
  if ($('btnFull').classList.contains('hidden')) return; // nothing to watch yet
  $('stage').requestFullscreen().catch(() => {});
}

let idleTimer = null;
function stageActivity() {
  const stage = $('stage');
  stage.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => stage.classList.add('idle'), 2500);
}

// ---------------------------------------------------------------- stats overlay
function fmtRtp(r, prev, codecs, label) {
  if (!r) return `${label}: —`;
  const dt = prev ? (r.timestamp - prev.timestamp) / 1000 : 0;
  const bytes = r.bytesReceived ?? r.bytesSent ?? 0;
  const prevBytes = prev ? (prev.bytesReceived ?? prev.bytesSent ?? 0) : 0;
  if (r.kind === 'audio') return `${label}: ${dt > 0 ? Math.round((bytes - prevBytes) * 8 / dt / 1000) : '…'} кбит/с`;
  const mbps = dt > 0 ? ((bytes - prevBytes) * 8 / dt / 1e6).toFixed(1) : '…';
  const res = r.frameWidth ? `${r.frameWidth}×${r.frameHeight}` : '—';
  const fps = r.framesPerSecond != null ? Math.round(r.framesPerSecond) : '—';
  const codec = codecs.get(r.codecId)?.replace('video/', '') || '';
  let s = `${label}: ${res} @ ${fps} fps · ${mbps} Мбит/с ${codec}`;
  if (r.qualityLimitationReason && r.qualityLimitationReason !== 'none') s += ` · ограничение: ${r.qualityLimitationReason}`;
  if (r.encoderImplementation) s += ` · ${r.encoderImplementation}`;
  if (r.decoderImplementation) s += ` · ${r.decoderImplementation}`;
  return s;
}

async function peerStats(p) {
  const lines = [];
  const all = await p.pc.getStats();
  const codecs = new Map();
  let pair = null;
  all.forEach((r) => {
    if (r.type === 'codec') codecs.set(r.id, r.mimeType);
    if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r;
  });
  const pick = async (getter, type, key) => {
    let found = null;
    (await getter.getStats()).forEach((r) => { if (r.type === type) found = r; });
    const prev = p.prevStats.get(key);
    if (found) p.prevStats.set(key, found);
    return [found, prev];
  };
  const scr = p.transceiver(SLOT.SCREEN);
  const cam = p.transceiver(SLOT.CAM);
  const sa = p.transceiver(SLOT.SCREEN_AUDIO);
  if (p.remote.screen) lines.push(fmtRtp(...(await pick(scr.receiver, 'inbound-rtp', 'in-scr')), codecs, '  экран ←'));
  if (p.remote.screenAudio) lines.push(fmtRtp(...(await pick(sa.receiver, 'inbound-rtp', 'in-sa')), codecs, '  звук экрана ←'));
  if (p.remote.cam) lines.push(fmtRtp(...(await pick(cam.receiver, 'inbound-rtp', 'in-cam')), codecs, '  камера ←'));
  if (st.local.screen) lines.push(fmtRtp(...(await pick(scr.sender, 'outbound-rtp', 'out-scr')), codecs, '  ваш экран →'));
  let head = p.name;
  if (pair) {
    const local = all.get(pair.localCandidateId);
    const remote = all.get(pair.remoteCandidateId);
    const relay = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
    const rtt = pair.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) + ' мс' : '—';
    const bwe = pair.availableOutgoingBitrate ? (pair.availableOutgoingBitrate / 1e6).toFixed(1) + ' Мбит/с' : '—';
    head += ` — пинг ${rtt} · ${relay ? 'через TURN' : 'напрямую'} · отдача до ${bwe}`;
  }
  return [head, ...lines];
}

async function updateStats() {
  const box = $('stats');
  if (box.classList.contains('hidden')) return;
  const lines = [];
  for (const p of st.peers.values()) {
    if (p.pc && p.connected) lines.push(...(await peerStats(p)));
  }
  box.textContent = lines.join('\n') || 'Пока никого нет';
}

// ---------------------------------------------------------------- join / leave
function joinError(text) {
  $('joinError').textContent = text;
}

function requireName() {
  const name = $('username').value.trim();
  if (!name) {
    joinError('Введите своё имя');
    $('username').focus();
    return false;
  }
  return true;
}

async function enterCall({ urls, room, password }) {
  joinError('');
  st.settings = saveSettings();
  st.leaving = false;
  st.micOn = true;
  showScreen('call');
  $('invite').classList.toggle('hidden', !st.hosting);
  setStatus('Подключение…', 'warn');
  renderChat();
  await startMic();
  updateLayout();
  try {
    await connectSignaling(urls, room, password);
  } catch (err) {
    await leave();
    joinError(err.message);
    return;
  }
  updateLayout();
  st.statsTimer = setInterval(updateStats, 1000);
  st.levelTimer = setInterval(pollLevels, 250);
}

async function hostRoom() {
  if (!requireName()) return;
  const btn = $('btnHost');
  btn.disabled = true;
  btn.textContent = 'Запускаем комнату…';
  joinError('');
  try {
    const [info, publicIp] = await Promise.all([window.duocall.hostStart(), stunPublicIp()]);
    if (publicIp && !info.addrs.some((a) => a.host === publicIp)) info.addrs.push({ kind: 'internet?', host: publicIp });
    st.hosting = info;
    st.invite = encodeInvite(info);
    $('inviteInfo').textContent = describeHosting(info);
    await copyInvite();
    await enterCall({ urls: [`ws://127.0.0.1:${info.port}`], room: info.room, password: info.password });
  } catch (e) {
    st.hosting = null;
    joinError('Не удалось создать комнату: ' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Создать комнату';
  }
}

async function copyInvite() {
  if (!st.invite) return;
  if (window.duocall) await window.duocall.copy(st.invite);
  else await navigator.clipboard.writeText(st.invite).catch(() => {});
  const b = $('btnCopyInvite');
  b.textContent = 'Код скопирован ✓';
  clearTimeout(copyInvite.t);
  copyInvite.t = setTimeout(() => (b.textContent = 'Скопировать код'), 2500);
}

function joinByCode() {
  if (!requireName()) return;
  let target;
  try { target = decodeInvite($('inviteCode').value.trim()); } catch (e) { return joinError(e.message); }
  st.hosting = null;
  enterCall(target);
}

function joinByServer() {
  if (!requireName()) return;
  const url = $('serverUrl').value.trim();
  const room = $('room').value.trim();
  if (!url || !room) return joinError('Укажите адрес сервера и комнату');
  st.hosting = null;
  enterCall({ urls: [normalizeWsUrl(url)], room, password: $('password').value });
}

async function leave() {
  st.leaving = true;
  send({ type: 'leave' });
  if (st.ws) { st.ws.onclose = null; st.ws.close(); }
  st.ws = null;
  closeAllPeers();
  for (const k of ['mic', 'cam', 'screen']) {
    st.local[k]?.getTracks().forEach((t) => t.stop());
    st.local[k] = null;
  }
  $('localCam').srcObject = null;
  $('localScreen').srcObject = null;
  clearInterval(st.statsTimer);
  clearInterval(st.levelTimer);
  if (st.hosting && window.duocall) await window.duocall.hostStop().catch(() => {});
  st.hosting = null;
  st.invite = null;
  st.unread = 0;
  showScreen('join');
}

// ---------------------------------------------------------------- wiring
$('btnHost').onclick = hostRoom;
$('btnJoinCode').onclick = joinByCode;
$('inviteCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinByCode(); });
$('btnJoinServer').onclick = joinByServer;
$('btnCopyInvite').onclick = copyInvite;
if (!isElectron) { $('btnHost').classList.add('hidden'); $('hostHint').classList.add('hidden'); }
$('btnMic').onclick = toggleMic;
$('btnCam').onclick = toggleCam;
$('btnShare').onclick = () => (st.local.screen ? stopShare() : startShare());
$('quality').onchange = onQualityChange;
$('btnLeave').onclick = leave;
$('btnStats').onclick = () => { $('stats').classList.toggle('hidden'); updateStats(); };
$('volume').oninput = (e) => { for (const p of st.peers.values()) p.dom.voice.volume = Number(e.target.value); };
$('screenVolume').oninput = (e) => { for (const p of st.peers.values()) p.dom.screenAudio.volume = Number(e.target.value); };
$('shareAudio').onchange = saveSettings;
$('screenAec').onchange = saveSettings;
$('btnChat').onclick = () => toggleChat();
$('btnChatClose').onclick = () => toggleChat(false);
$('btnChatClear').onclick = clearChat;
$('btnChatSend').onclick = sendChat;
$('chatInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendChat(); }
});
$('chatInput').addEventListener('input', autosizeChatInput);
$('btnFull').onclick = toggleFullscreen;
$('stage').addEventListener('dblclick', (e) => { if (e.target.tagName === 'VIDEO') toggleFullscreen(); });
$('stage').addEventListener('mousemove', stageActivity);
document.addEventListener('fullscreenchange', () => {
  const fs = !!document.fullscreenElement;
  $('btnFull').textContent = fs ? 'Свернуть (Esc)' : 'На весь экран';
  if (fs) stageActivity(); else $('stage').classList.remove('idle');
  if (!fs && !$('chat').classList.contains('hidden')) st.unread = 0; // messages were shown as toasts
  updateLayout();
});
document.addEventListener('keydown', (e) => {
  if ($('call').classList.contains('hidden') || e.target.matches('input, select, textarea')) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === 'm' || k === 'ь') toggleMic();
  else if (k === 'v' || k === 'м') toggleCam();
  else if (k === 's' || k === 'ы') $('btnShare').click();
  else if (k === 'i' || k === 'ш') $('btnStats').click();
  else if (k === 'f' || k === 'а') toggleFullscreen();
  else if (k === 'c' || k === 'с') { e.preventDefault(); toggleChat(); }
});
if (window.duocall?.version) window.duocall.version().then((v) => ($('version').textContent = 'версия ' + v));

loadSettings();
loadChat().then(renderChat);
window.addEventListener('beforeunload', () => { if (saveTimer) { clearTimeout(saveTimer); writeChat(); } });
window.__duocall = st; // for debugging from devtools
