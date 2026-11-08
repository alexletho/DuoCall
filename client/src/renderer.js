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

// Line icons (24×24, stroke = currentColor).
const ICON_PATHS = {
  mic: '<rect x="9" y="2.5" width="6" height="12" rx="3"/><path d="M19 10.5v.5a7 7 0 0 1-14 0v-.5"/><path d="M12 18v3.5"/>',
  micOff: '<path d="M15 9.3V5.5a3 3 0 0 0-5.7-1.3"/><path d="M9 9v2a3 3 0 0 0 5.1 2.1"/><path d="M17.7 15.4A7 7 0 0 1 5 11v-.5"/><path d="M19 10.5v.5c0 .5 0 1-.1 1.5"/><path d="M12 18v3.5"/><path d="M3 3l18 18"/>',
  cam: '<rect x="2.5" y="6" width="13.5" height="12" rx="3"/><path d="M16 10.5l5.5-3v9l-5.5-3"/>',
  camOff: '<path d="M10.5 6H13a3 3 0 0 1 3 3v2.5l5.5-4v9L16 13"/><path d="M16 16.2V15a3 3 0 0 1-3 3H5.5a3 3 0 0 1-3-3V9a3 3 0 0 1 2.2-2.9"/><path d="M3 3l18 18"/>',
  screen: '<rect x="2.5" y="3.5" width="19" height="13" rx="2.5"/><path d="M8.5 20.5h7M12 16.5v4"/><path d="M12 13V7.5M9.3 10.2L12 7.5l2.7 2.7"/>',
  chevronUp: '<path d="M6 15l6-6 6 6"/>',
  volume: '<path d="M11 5L6.5 9H3.5v6h3L11 19z"/><path d="M15.5 8.8a4.5 4.5 0 0 1 0 6.4M18.4 6a8.5 8.5 0 0 1 0 12"/>',
  chat: '<path d="M20.5 11.5a8 8 0 0 1-11.7 7.1L4 19.8l1.2-4.4a8 8 0 1 1 15.3-3.9z"/>',
  stats: '<path d="M3 12h3.5l2.8-7 4.4 14 2.8-7H21"/>',
  leave: '<path d="M3.2 14.6c4.9-4.6 12.7-4.6 17.6 0l-1.9 2.6c-.3.4-.9.5-1.3.2l-2.2-1.5a1 1 0 0 1-.4-.9l.2-2.1a12.6 12.6 0 0 0-6.4 0l.2 2.1a1 1 0 0 1-.4.9l-2.2 1.5c-.4.3-1 .2-1.3-.2z"/>',
  expand: '<path d="M14.5 3.5h6v6M9.5 20.5h-6v-6M20.5 3.5l-7 7M3.5 20.5l7-7"/>',
  shrink: '<path d="M20.5 9.5h-6v-6M3.5 14.5h6v6M14.5 9.5l6.5-6.5M9.5 14.5L3 21"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2.5"/><path d="M5.5 15H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v.5"/>',
  send: '<path d="M21 3L10.5 13.5"/><path d="M21 3l-6.5 18-4-7.5L3 9.5z"/>',
  close: '<path d="M18 6L6 18M6 6l12 12"/>',
  trash: '<path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13"/>',
};
function iconSvg(name) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICON_PATHS[name] || ''}</svg>`;
}
function setIcon(target, name) {
  const holder = target.classList.contains('ico') ? target : target.querySelector('.ico');
  if (holder && holder.dataset.icon !== name) {
    holder.dataset.icon = name;
    holder.innerHTML = iconSvg(name);
  }
}
document.querySelectorAll('.ico[data-icon]').forEach((e) => { e.innerHTML = iconSvg(e.dataset.icon); });

const st = {
  ws: null,
  myId: null,
  maxPeers: 3,
  peers: new Map(),      // id -> Peer
  focus: null,           // id of the peer whose screen is on the stage
  settings: null,
  clientId: null,        // stable per installation, marks "my" chat messages
  local: { mic: null, cam: null, screen: null, screenAudio: null },
  micSend: null,         // the mic track we actually send (after noise suppression)
  noise: null,           // active noise-suppression pipeline
  echo: null,            // EchoRemoverGraph while sharing with sound
  echoStat: null,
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
  st.noiseMode = NOISE_MODES[saved.noise] ? saved.noise : 'ai';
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
  s.noise = st.noiseMode;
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
  get name() { return this.remote.name || 'Friend'; }

  buildDom() {
    // Participant card: camera or avatar + name. Lives in the stage grid or in the side tiles.
    const card = el('div', 'participant');
    const cam = el('video');
    cam.autoplay = true; cam.playsInline = true; cam.muted = true;
    const avatar = el('div', 'avatar', '?');
    const label = el('div', 'plabel');
    const nameEl = el('span', 'pname', 'Connecting…');
    const flags = el('span', 'pflags');
    label.append(nameEl, flags);
    card.append(cam, avatar, label);

    // Remote screen: on the stage when focused, otherwise in a small clickable tile.
    const screen = el('video', 'screen');
    screen.autoplay = true; screen.playsInline = true; screen.muted = true;
    const screenTile = el('div', 'tile screen-tile');
    const screenLabel = el('span', 'chip', 'Screen');
    screenTile.append(screenLabel);
    screenTile.title = 'Show this screen large';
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
    refreshEchoRefs();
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
  refreshEchoRefs();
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
  const mic = st.micSend;
  const cam = st.local.cam?.getVideoTracks()[0];
  const scr = st.local.screen?.getVideoTracks()[0];
  const scrAudio = st.local.screenAudio;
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
    // Audio is tiny but must never starve: voice and screen sound get the highest priority,
    // the screen video a medium one, the camera the lowest.
    const mic = p.transceiver(SLOT.AUDIO);
    if (mic) await setEncoding(mic.sender, { priority: 'high', networkPriority: 'high' });
    const sa = p.transceiver(SLOT.SCREEN_AUDIO);
    if (sa) await setEncoding(sa.sender, { maxBitrate: 160 * 1000, priority: 'high', networkPriority: 'high' });
    const scr = p.transceiver(SLOT.SCREEN);
    if (scr) {
      await setEncoding(scr.sender,
        { maxBitrate: q.kbps * 1000, maxFramerate: q.fps, scaleResolutionDownBy: 1, priority: 'medium', networkPriority: 'medium' },
        { degradationPreference: q.fps >= 60 ? 'maintain-framerate' : 'maintain-resolution' });
    }
    const cam = p.transceiver(SLOT.CAM);
    if (cam) await setEncoding(cam.sender, { maxBitrate: 1500 * 1000, priority: 'low', networkPriority: 'low' });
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
  return names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
}

function updatePeerCard(p) {
  const d = p.dom;
  const r = p.remote;
  d.nameEl.textContent = p.connected ? p.name : (r.name ? r.name + ' · connecting…' : 'Connecting…');
  d.flags.textContent = (p.connected && !r.mic ? ' 🔇' : '') + (r.screen ? ' 🖥' : '');
  d.avatar.textContent = r.name ? r.name.trim()[0].toUpperCase() : '?';
  const showCam = p.connected && r.cam;
  d.cam.classList.toggle('hidden', !showCam);
  d.avatar.classList.toggle('hidden', showCam);
  d.card.classList.toggle('speaking', p.connected && r.mic && p.level > 0.02);
  d.screenLabel.textContent = `${p.name}'s screen`;
}

function updateLayout() {
  refreshEchoRefs();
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
  $('placeholderText').textContent = st.ws ? 'Waiting for friends…' : 'Connecting…';

  $('tileLocalCam').classList.toggle('active', !!st.local.cam);
  $('tileLocalScreen').classList.toggle('active', !!st.local.screen);
  tiles.classList.toggle('empty', !tiles.querySelector('.participant, .screen-tile, .tile.active'));

  // status line
  if (st.ws) {
    const count = `${1 + peers.length}/${st.maxPeers}`;
    if (connected.length) setStatus(`With ${joinNames(connected.map((p) => p.name))} · ${count}`, 'ok');
    else if (peers.length) setStatus(`Connecting… · ${count}`, 'warn');
    else setStatus(`Waiting for friends · ${count}`, 'warn');
  }
  const flags = sharers.map((p) => `${p.name} is sharing${p.remote.screenAudio ? ' with sound' : ''}`);
  if (sharers.length > 1) flags.push('click a screen on the side to switch');
  $('remoteFlags').textContent = flags.join(' · ');

  const mic = $('btnMic');
  mic.disabled = !st.local.mic;
  mic.classList.toggle('off', !!st.local.mic && !st.micOn);
  setIcon(mic, st.local.mic && st.micOn ? 'mic' : 'micOff');
  mic.title = !st.local.mic ? 'No microphone found' : st.micOn ? 'Mute (M)' : 'Unmute (M)';
  const cam = $('btnCam');
  cam.classList.toggle('on', !!st.local.cam);
  setIcon(cam, st.local.cam ? 'cam' : 'camOff');
  cam.title = st.local.cam ? 'Turn camera off (V)' : 'Turn camera on (V)';
  $('btnShare').classList.toggle('live', !!st.local.screen);
  $('shareLabel').textContent = st.local.screen ? 'Stop' : 'Share';
  $('btnShare').title = st.local.screen ? 'Stop sharing (S)' : 'Share your screen (S)';
  $('btnFull').classList.toggle('hidden', !(focus || connected.some((p) => p.remote.cam)));
  $('screenVolumeWrap').classList.toggle('hidden', !sharers.some((p) => p.remote.screenAudio));

  const canChat = peers.some((p) => p.dc?.readyState === 'open');
  $('chatInput').disabled = !canChat;
  $('chatInput').placeholder = canChat ? 'Message… (Enter to send)' : 'You can chat once a friend joins';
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
        reject(new Error("Couldn't reach the room. Is the person who started it still in it?"));
      }
    };
    const timer = setTimeout(() => {
      if (winner) return;
      sockets.forEach((w) => w.close());
      reject(new Error("Couldn't reach the room (timed out). If you're on different networks, see the hint next to the host's invite button."));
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
    if (!urls.length) reject(new Error('No addresses to connect to'));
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
    setStatus(st.hosting ? 'Room server stopped'
      : 'Room closed — the host left or the connection dropped', 'bad');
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
        return joinError('The host has an older DuoCall — update to the same version');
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
        'room-full': `The room is full (${msg.max || 3} people max)`,
        'bad-password': 'Wrong server password',
        'no-room': 'No room name given',
        'old-version': 'The host has a newer DuoCall — please update',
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
  if (!m) throw new Error("That doesn't look like an invite code (it starts with duo:)");
  let b64 = m[1].replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  let data;
  try { data = JSON.parse(atob(b64)); } catch { throw new Error('The code is damaged — copy the whole thing'); }
  if (!Array.isArray(data.a) || !data.p || !data.r) throw new Error('The code is damaged — copy the whole thing');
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
  if (info.upnp.ok) return '✓ Port opened on your router — the code works over the internet.';
  if (kinds.has('internet')) return 'The code works over the internet (you have a public IP).';
  const parts = ['The code works on the same Wi-Fi'];
  if (kinds.has('tailscale')) parts[0] += ' and over Tailscale';
  return parts[0] + `. Over the internet only if everyone uses Tailscale (router didn't open the port: ${info.upnp.reason}).`;
}

// ---------------------------------------------------------------- local media
// ---------------------------------------------------------------- microphone + noise suppression
// off      — raw mic (echo cancellation only)
// standard — the browser's built-in noise suppression
// ai       — RNNoise (recurrent neural net, light)
// ai-max   — GTCRN (newer neural net, cleaner, heavier)
// The AI models run in an AudioWorklet (ns/*.js + wasm, from @sapphi-red/web-noise-suppressor).
const NOISE_MODES = {
  off: { hint: 'Only echo cancellation. Everything your mic hears goes through.' },
  standard: { hint: "The browser's built-in filter: steady hum and fans." },
  ai: { hint: 'Neural net (RNNoise): removes keyboards, fans, street noise. Light on CPU.',
    module: 'ns/rnnoise-worklet.js', processor: '@sapphi-red/web-noise-suppressor/rnnoise', wasm: 'rnnoise' },
  'ai-max': { hint: 'Newer neural net (GTCRN): the cleanest voice, uses more CPU.',
    module: 'ns/gtcrn-worklet.js', processor: '@sapphi-red/web-noise-suppressor/gtcrn', wasm: 'gtcrn' },
};

const wasmSimd = () => WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]));

async function loadAsset(name) {
  if (window.duocall?.readAsset) {
    const u8 = await window.duocall.readAsset(name);
    return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
  }
  return (await fetch(name)).arrayBuffer();
}

async function buildNoisePipeline(track, mode) {
  const m = NOISE_MODES[mode];
  if (!m?.module) return null;
  const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
  try {
    await ctx.audioWorklet.addModule(m.module);
    const wasmName = m.wasm === 'rnnoise' && wasmSimd() ? 'ns/rnnoise_simd.wasm' : `ns/${m.wasm}.wasm`;
    const wasmBinary = await loadAsset(wasmName);
    const node = new AudioWorkletNode(ctx, m.processor, {
      processorOptions: { maxChannels: 1, wasmBinary },
      channelCount: 1, channelCountMode: 'explicit', outputChannelCount: [1],
    });
    const src = ctx.createMediaStreamSource(new MediaStream([track]));
    const dest = ctx.createMediaStreamDestination();
    dest.channelCount = 1;
    src.connect(node).connect(dest);
    if (ctx.state !== 'running') await ctx.resume().catch(() => {});
    return {
      track: dest.stream.getAudioTracks()[0],
      close() {
        try { node.port.postMessage('destroy'); } catch {}
        dest.stream.getTracks().forEach((t) => t.stop());
        ctx.close().catch(() => {});
      },
    };
  } catch (e) {
    ctx.close().catch(() => {});
    throw e;
  }
}

async function startMic() {
  stopMic();
  const mode = st.noiseMode;
  try {
    st.local.mic = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: mode === 'standard', autoGainControl: true, channelCount: 1 },
      video: false,
    });
  } catch (e) {
    console.warn('no microphone', e);
    st.local.mic = null;
    st.micSend = null;
    return;
  }
  const raw = st.local.mic.getAudioTracks()[0];
  raw.enabled = st.micOn;
  st.micSend = raw;
  try {
    st.noise = await buildNoisePipeline(raw, mode);
    if (st.noise) st.micSend = st.noise.track;
  } catch (e) {
    console.warn('noise suppression unavailable', e);
    toast("AI noise suppression couldn't start — using the plain microphone");
  }
}

function stopMic() {
  st.noise?.close();
  st.noise = null;
  st.local.mic?.getTracks().forEach((t) => t.stop());
  st.local.mic = null;
  st.micSend = null;
}

async function setNoiseMode(mode) {
  if (!NOISE_MODES[mode] || mode === st.noiseMode) return;
  st.noiseMode = mode;
  saveSettings();
  syncNoiseSeg();
  if ($('call').classList.contains('hidden')) return;
  const old = { noise: st.noise, mic: st.local.mic };
  st.noise = null; st.local.mic = null; // keep the old chain alive until the new one is ready
  await startMic();
  await replaceOnAll(SLOT.AUDIO, st.micSend);
  old.noise?.close();
  old.mic?.getTracks().forEach((t) => t.stop());
  updateLayout();
}

function syncNoiseSeg() {
  for (const b of $('noiseSeg').querySelectorAll('button')) b.classList.toggle('active', b.dataset.ns === st.noiseMode);
  $('noiseHint').textContent = NOISE_MODES[st.noiseMode].hint;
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
      alert('Camera unavailable: ' + e.message);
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

// System audio for the shared screen — captured raw. Browser echo cancellation is built for
// voice and badly mangles music/video sound, so the call is removed from it by our own
// EchoRemoverGraph (echo.js) instead.
const SCREEN_AUDIO_CONSTRAINTS = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  channelCount: 2,
  sampleRate: 48000,
  restrictOwnAudio: true,
  suppressLocalAudioPlayback: false,
};

// Linux + PipeWire: take the sound from DuoCall's own virtual source, which receives every
// app's playback except DuoCall (see pipewire-share.js) — the call never gets into it, so no
// echo removal is needed. Returns null if unavailable; the caller then uses system loopback.
async function capturePipeWireSound() {
  if (!isElectron || window.duocall.platform !== 'linux') return null;
  const res = await window.duocall.pwShareStart().catch(() => null);
  if (!res?.ok) return null;
  try {
    let device = null;
    for (let i = 0; i < 20 && !device; i++) {
      const list = await navigator.mediaDevices.enumerateDevices();
      device = list.find((d) => d.kind === 'audioinput' && d.label.includes(res.label));
      if (!device) await new Promise((r) => setTimeout(r, 150));
    }
    if (!device) throw new Error('virtual source not visible');
    const s = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: { exact: device.deviceId },
        echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        channelCount: 2, sampleRate: 48000,
      },
    });
    return s.getAudioTracks()[0];
  } catch (e) {
    console.warn('PipeWire share sound failed, falling back to loopback', e);
    await window.duocall.pwShareStop().catch(() => {});
    return null;
  }
}

async function captureScreen(sourceId, withAudio) {
  st.pwShare = false;
  if (withAudio) {
    const track = await capturePipeWireSound();
    if (track) {
      if (isElectron) await window.duocall.selectSource(sourceId, false);
      let video;
      try {
        video = await navigator.mediaDevices.getDisplayMedia({ video: screenConstraints(), audio: false });
      } catch (e) {
        track.stop();
        await window.duocall.pwShareStop().catch(() => {});
        throw e;
      }
      video.addTrack(track);
      st.pwShare = true;
      return video;
    }
  }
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
        toast("Sharing computer sound isn't available on this system — sharing without sound");
      } catch (e2) { e = e2; }
    }
    if (!stream) {
      if (e.name !== 'NotAllowedError' && e.name !== 'AbortError') alert("Couldn't capture the screen: " + e.message);
      return;
    }
  }
  if (wantAudio && stream.getAudioTracks().length === 0) toast("The system didn't provide computer sound — sharing without sound");
  const track = stream.getVideoTracks()[0];
  await tuneScreenTrack(track);
  track.addEventListener('ended', () => stopShare());
  st.local.screen = stream;
  $('localScreen').srcObject = stream;
  st.local.screenAudio = await processScreenAudio(stream.getAudioTracks()[0]);
  await replaceOnAll(SLOT.SCREEN, track);
  await replaceOnAll(SLOT.SCREEN_AUDIO, st.local.screenAudio);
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
    toast(`${viewers} people are watching — you need ~${Math.round(q.kbps * viewers / 1000) + 2} Mbit/s upload. ` +
      'If it stutters for them, pick 1080p · 30 or 720p.');
  }
}

// Raw system sound -> echo remover -> track we send. Falls back to the raw track on failure.
// Not needed when the sound comes from the PipeWire source, which never contains the call.
async function processScreenAudio(raw) {
  closeEcho();
  if (!raw) return null;
  if (st.pwShare) return raw;
  try {
    st.echo = await EchoRemoverGraph.create(raw, {
      enabled: $('screenAec').checked,
      onStat: (s) => { st.echoStat = s; },
    });
    refreshEchoRefs();
    return st.echo.track;
  } catch (e) {
    console.warn('echo remover unavailable, sending raw system sound', e);
    st.echo = null;
    return raw;
  }
}

function stopPwShare() {
  if (st.pwShare && isElectron) window.duocall.pwShareStop().catch(() => {});
  st.pwShare = false;
}

function closeEcho() {
  st.echo?.close();
  st.echo = null;
  st.echoStat = null;
  setElementsMuted(false);
}

// While the echo remover plays the call through its own graph, the <audio> elements stay
// attached (Chromium only feeds remote WebRTC audio to Web Audio that way) but muted.
function setElementsMuted(muted) {
  for (const p of st.peers.values()) {
    p.dom.voice.muted = muted;
    p.dom.screenAudio.muted = muted;
  }
}

// Tell the echo remover what we are playing right now (voices + other people's screen sound).
function refreshEchoRefs() {
  if (!st.echo) return;
  setElementsMuted(true);
  const list = [];
  for (const p of st.peers.values()) {
    list.push({ key: 'v' + p.id, stream: p.dom.voice.srcObject, volume: p.dom.voice.volume });
    list.push({ key: 's' + p.id, stream: p.dom.screenAudio.srcObject, volume: p.dom.screenAudio.volume });
  }
  st.echo.setRefs(list);
}

async function stopShare() {
  if (!st.local.screen) return;
  st.local.screen.getTracks().forEach((t) => t.stop());
  st.local.screen = null;
  st.local.screenAudio = null;
  closeEcho();
  stopPwShare();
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
// macOS: explain how to grant (or re-grant) screen recording permission.
function showPermissionHelp() {
  const modal = $('permHelp');
  modal.classList.remove('hidden');
  const close = () => modal.classList.add('hidden');
  $('permCancel').onclick = close;
  $('permOpen').onclick = () => window.duocall.openScreenSettings();
  $('permRelaunch').onclick = () => window.duocall.relaunch();
}

function pickSource() {
  return new Promise(async (resolve) => {
    const mac = window.duocall.platform === 'darwin';
    if (mac) {
      const access = await window.duocall.screenAccess().catch(() => 'unknown');
      // 'not-determined': asking for sources makes macOS show its own prompt — let it.
      if (access === 'denied' || access === 'restricted') { showPermissionHelp(); return resolve(null); }
    }
    let sources;
    try {
      sources = await window.duocall.getSources();
    } catch (e) {
      if (mac) showPermissionHelp(); else alert("Couldn't list screens: " + e.message);
      return resolve(null);
    }
    if (!sources.length) {
      if (mac) showPermissionHelp(); else alert("The system didn't offer any screen to share.");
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
      if (added.length) toast(`Chat: got ${added.length} message${added.length === 1 ? '' : 's'} you missed`);
    }
  };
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
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return day.toLocaleDateString('en-US', {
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
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  box.append(el('div', 'msg-head', (mine ? 'You' : (m.n || 'No name')) + ' · ' + time));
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
  const who = m.n || 'Friend';
  if (document.fullscreenElement) toast(`${who}: ${m.x}`);
  if (!document.hasFocus() && 'Notification' in window) {
    try { new Notification(who, { body: m.x.slice(0, 200), silent: true }); } catch {}
  }
  updateLayout();
}

function clearChat() {
  if (!st.chat.length) return;
  if (!confirm('Delete the chat history on this computer?\n\nOthers keep theirs, and it may sync back on your next call.')) return;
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
  if (r.kind === 'audio') {
    let s = `${label}: ${dt > 0 ? Math.round((bytes - prevBytes) * 8 / dt / 1000) : '…'} kbit/s`;
    if (r.packetsReceived != null && prev) {
      const got = r.packetsReceived - prev.packetsReceived;
      const lost = (r.packetsLost ?? 0) - (prev.packetsLost ?? 0);
      if (got + lost > 0) s += ` · lost ${((100 * lost) / (got + lost)).toFixed(1)}%`;
      const samples = r.totalSamplesReceived - prev.totalSamplesReceived;
      const concealed = (r.concealedSamples ?? 0) - (prev.concealedSamples ?? 0);
      if (samples > 0) s += ` · concealed ${Math.round((100 * concealed) / samples)}%`;
    }
    return s;
  }
  const mbps = dt > 0 ? ((bytes - prevBytes) * 8 / dt / 1e6).toFixed(1) : '…';
  const res = r.frameWidth ? `${r.frameWidth}×${r.frameHeight}` : '—';
  const fps = r.framesPerSecond != null ? Math.round(r.framesPerSecond) : '—';
  const codec = codecs.get(r.codecId)?.replace('video/', '') || '';
  let s = `${label}: ${res} @ ${fps} fps · ${mbps} Mbit/s ${codec}`;
  if (r.qualityLimitationReason && r.qualityLimitationReason !== 'none') s += ` · limited by ${r.qualityLimitationReason}`;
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
  if (p.remote.screen) lines.push(fmtRtp(...(await pick(scr.receiver, 'inbound-rtp', 'in-scr')), codecs, '  screen ←'));
  if (p.remote.screenAudio) lines.push(fmtRtp(...(await pick(sa.receiver, 'inbound-rtp', 'in-sa')), codecs, '  screen sound ←'));
  lines.push(fmtRtp(...(await pick(p.transceiver(SLOT.AUDIO).receiver, 'inbound-rtp', 'in-voice')), codecs, '  voice ←'));
  if (p.remote.cam) lines.push(fmtRtp(...(await pick(cam.receiver, 'inbound-rtp', 'in-cam')), codecs, '  camera ←'));
  if (st.local.screen) lines.push(fmtRtp(...(await pick(scr.sender, 'outbound-rtp', 'out-scr')), codecs, '  your screen →'));
  let head = p.name;
  if (pair) {
    const local = all.get(pair.localCandidateId);
    const remote = all.get(pair.remoteCandidateId);
    const relay = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
    const rtt = pair.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) + ' ms' : '—';
    const bwe = pair.availableOutgoingBitrate ? (pair.availableOutgoingBitrate / 1e6).toFixed(1) + ' Mbit/s' : '—';
    head += ` — ping ${rtt} · ${relay ? 'via TURN' : 'direct'} · upload up to ${bwe}`;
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
  if (st.local.screen?.getAudioTracks().length && st.pwShare) {
    lines.push('Computer sound: captured without DuoCall (PipeWire) — friends never hear themselves');
  }
  if (st.echo && st.echoStat) {
    const e = st.echoStat;
    lines.push(e.delayMs == null ? 'Call in your shared sound: not detected yet'
      : `Call removed from your shared sound (delay ${e.delayMs} ms${e.gated ? ', muted — nothing else playing' : ''})`);
  }
  box.textContent = lines.join('\n') || 'Nobody here yet';
}

// ---------------------------------------------------------------- join / leave
function joinError(text) {
  $('joinError').textContent = text;
}

function requireName() {
  const name = $('username').value.trim();
  if (!name) {
    joinError('Enter your name first');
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
  setStatus('Connecting…', 'warn');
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
  btn.textContent = 'Starting…';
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
    joinError("Couldn't start a room: " + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Start a room';
  }
}

async function copyInvite() {
  if (!st.invite) return;
  if (window.duocall) await window.duocall.copy(st.invite);
  else await navigator.clipboard.writeText(st.invite).catch(() => {});
  const b = $('btnCopyInvite').querySelector('.lbl');
  b.textContent = 'Copied ✓';
  clearTimeout(copyInvite.t);
  copyInvite.t = setTimeout(() => (b.textContent = 'Copy invite'), 2500);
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
  if (!url || !room) return joinError('Enter the server address and a room name');
  st.hosting = null;
  enterCall({ urls: [normalizeWsUrl(url)], room, password: $('password').value });
}

async function leave() {
  st.leaving = true;
  send({ type: 'leave' });
  if (st.ws) { st.ws.onclose = null; st.ws.close(); }
  st.ws = null;
  closeAllPeers();
  stopMic();
  for (const k of ['cam', 'screen']) {
    st.local[k]?.getTracks().forEach((t) => t.stop());
    st.local[k] = null;
  }
  st.local.screenAudio = null;
  closeEcho();
  stopPwShare();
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
$('volume').oninput = (e) => { for (const p of st.peers.values()) p.dom.voice.volume = Number(e.target.value); refreshEchoRefs(); };
$('screenVolume').oninput = (e) => { for (const p of st.peers.values()) p.dom.screenAudio.volume = Number(e.target.value); refreshEchoRefs(); };
$('shareAudio').onchange = saveSettings;
$('screenAec').onchange = () => { saveSettings(); st.echo?.setEnabled($('screenAec').checked); };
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
  $('btnFull').querySelector('.lbl').textContent = fs ? 'Exit (Esc)' : 'Full screen';
  setIcon($('btnFull'), fs ? 'shrink' : 'expand');
  if (fs) stageActivity(); else $('stage').classList.remove('idle');
  if (!fs && !$('chat').classList.contains('hidden')) st.unread = 0; // messages were shown as toasts
  updateLayout();
});
// Shortcuts use physical keys, so they work with any keyboard layout.
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closePopovers();
  if ($('call').classList.contains('hidden') || e.target.matches('input, select, textarea')) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const actions = {
    KeyM: toggleMic,
    KeyV: toggleCam,
    KeyS: () => $('btnShare').click(),
    KeyI: () => $('btnStats').click(),
    KeyF: toggleFullscreen,
    KeyC: () => toggleChat(),
  };
  if (actions[e.code]) { e.preventDefault(); actions[e.code](); }
});

// Dock popovers (sharing options, volume).
function closePopovers(except) {
  for (const id of ['shareMenu', 'soundMenu', 'micMenu']) if (id !== except) $(id).classList.add('hidden');
}
// Opens above the button that triggered it, kept inside the window.
function togglePopover(id, anchor) {
  closePopovers(id);
  const pop = $(id);
  pop.classList.toggle('hidden');
  if (pop.classList.contains('hidden') || !anchor) return;
  const wrap = pop.parentElement.getBoundingClientRect();
  const a = anchor.getBoundingClientRect();
  const half = pop.offsetWidth / 2;
  const center = Math.min(Math.max(a.left + a.width / 2, half + 8), window.innerWidth - half - 8);
  pop.style.left = `${center - wrap.left}px`;
}
$('btnShareMenu').onclick = (e) => { e.stopPropagation(); togglePopover('shareMenu', $('btnShare').parentElement); };
$('btnSound').onclick = (e) => { e.stopPropagation(); togglePopover('soundMenu', $('btnSound')); };
$('btnMicMenu').onclick = (e) => { e.stopPropagation(); togglePopover('micMenu', $('btnMic').parentElement); };
for (const id of ['shareMenu', 'soundMenu', 'micMenu']) $(id).addEventListener('click', (e) => e.stopPropagation());
for (const b of $('noiseSeg').querySelectorAll('button')) b.onclick = () => setNoiseMode(b.dataset.ns);
document.addEventListener('click', () => closePopovers());

function syncQualitySeg() {
  for (const b of $('qualitySeg').querySelectorAll('button')) b.classList.toggle('active', b.dataset.q === $('quality').value);
}
for (const b of $('qualitySeg').querySelectorAll('button')) {
  b.onclick = () => { $('quality').value = b.dataset.q; syncQualitySeg(); onQualityChange(); };
}
if (window.duocall?.version) window.duocall.version().then((v) => ($('version').textContent = 'version ' + v));

loadSettings();
syncQualitySeg();
syncNoiseSeg();
loadChat().then(renderChat);
window.addEventListener('beforeunload', () => { if (saveTimer) { clearTimeout(saveTimer); writeChat(); } });
window.__duocall = st; // for debugging from devtools
