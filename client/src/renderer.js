'use strict';
// DuoCall renderer: calls for up to 3 people (WebRTC mesh — every pair connects directly) with
// mic, camera, screen/window sharing with system audio, and a persistent chat.
//
// Per pair of participants, the one who was in the room first ("offerer") creates four
// transceivers in a fixed order; the other side reuses them from the offer. Tracks are switched
// with replaceTrack(), so turning camera / screen on and off never needs renegotiation.
// Chat runs over a pre-negotiated DataChannel on each connection.
const SLOT = { AUDIO: 0, CAM: 1, SCREEN: 2, SCREEN_AUDIO: 3 };
const PROTOCOL = 3;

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
  shield: '<path d="M12 21.5s7.5-3.4 7.5-9.6V5.6L12 2.5 4.5 5.6v6.3c0 6.2 7.5 9.6 7.5 9.6z"/><path d="M8.8 12l2.2 2.2 4.3-4.4"/>',
  palette: '<path d="M12 2.5a9.5 9.5 0 0 0 0 19c1.3 0 2-.9 2-1.9 0-.5-.2-.9-.5-1.3-.3-.3-.5-.8-.5-1.3 0-1 .8-1.8 1.8-1.8h2.2a4.5 4.5 0 0 0 4.5-4.5c0-4.5-4.3-8.2-9.5-8.2z"/><circle cx="7.5" cy="11.5" r="1.2"/><circle cx="10.5" cy="7.5" r="1.2"/><circle cx="15.5" cy="8" r="1.2"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  clip: '<path d="M20.5 11.5l-8.2 8.2a5 5 0 0 1-7.1-7.1l8.6-8.6a3.4 3.4 0 0 1 4.8 4.8l-8.6 8.6a1.7 1.7 0 0 1-2.4-2.4l7.9-7.9"/>',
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

// ---------------------------------------------------------------- durable storage
// In the app: a file per key written at once by the main process (survives crashes);
// localStorage is kept as a mirror and is the only store in a plain browser.
function storeGet(key, fallback = null) {
  try {
    const fromFile = window.duocall?.storeGet?.(key);
    if (fromFile != null) return JSON.parse(fromFile);
  } catch {}
  try {
    const v = JSON.parse(localStorage.getItem(key));
    if (v != null) {
      if (window.duocall?.storeSet) window.duocall.storeSet(key, JSON.stringify(v)); // migrate
      return v;
    }
  } catch {}
  return fallback;
}

function storeSet(key, value) {
  const json = JSON.stringify(value);
  try { localStorage.setItem(key, json); } catch {}
  window.duocall?.storeSet?.(key, json).catch?.((e) => console.warn('store failed', key, e));
}

// ---------------------------------------------------------------- appearance
const THEME_MODES = ['dark', 'midnight', 'forest', 'plum', 'mono', 'oled', 'light', 'frost'];
const THEME_LABELS = { dark: 'Dark', midnight: 'Midnight', forest: 'Forest', plum: 'Plum', mono: 'Mono', oled: 'OLED', light: 'Light', frost: 'Frost' };
// [accent, hover, text on accent]
const ACCENTS = {
  tangerine: ['#ff8a3d', '#ffa25f', '#2a1205'],
  coral: ['#ff6b57', '#ff8a7a', '#3a0a04'],
  rose: ['#ff5c8a', '#ff80a5', '#3d0716'],
  magenta: ['#e35ce8', '#ea80ee', '#36073a'],
  grape: ['#a47cff', '#b999ff', '#1c0a44'],
  indigo: ['#6f7dff', '#8e99ff', '#0b1046'],
  sky: ['#4aa8ff', '#72bcff', '#041f3b'],
  teal: ['#22c3c3', '#4fd3d3', '#022e2e'],
  mint: ['#2fd18c', '#57e2a6', '#03261a'],
  lime: ['#9bdc3a', '#b2e866', '#1d2e03'],
  lemon: ['#ffcf33', '#ffdb66', '#352800'],
  cocoa: ['#c48a5a', '#d4a27a', '#2a1508'],
};

function applyTheme() {
  const t = st.theme || {};
  const mode = THEME_MODES.includes(t.mode) ? t.mode : 'dark';
  const [accent, hi, ink] = ACCENTS[t.accent] || ACCENTS.tangerine;
  const root = document.documentElement;
  root.dataset.mode = mode;
  root.style.setProperty('--accent', accent);
  root.style.setProperty('--accent-hi', hi);
  root.style.setProperty('--accent-ink', ink);
  for (const b of document.querySelectorAll('#modeSeg button')) b.classList.toggle('active', b.dataset.mode === mode);
  for (const b of document.querySelectorAll('#accentRow button')) b.classList.toggle('active', b.dataset.accent === (t.accent || 'tangerine'));
}

function setTheme(patch) {
  st.theme = { ...(st.theme || {}), ...patch };
  applyTheme();
  saveSettings();
}

// Small floating popovers anchored to a button (theme, security).
function openFloat(id, anchor) {
  const pop = $(id);
  const wasOpen = !pop.classList.contains('hidden');
  document.querySelectorAll('.float-pop').forEach((x) => x.classList.add('hidden'));
  if (wasOpen) return false;
  pop.classList.remove('hidden');
  const a = anchor.getBoundingClientRect();
  const w = pop.offsetWidth;
  pop.style.left = `${Math.min(Math.max(8, a.right - w), window.innerWidth - w - 8)}px`;
  pop.style.top = `${a.bottom + 8}px`;
  return true;
}

// ---------------------------------------------------------------- settings
const FIELDS = ['username', 'serverUrl', 'room', 'password', 'filesLimit'];
function loadSettings() {
  const saved = storeGet('duocall', {}) || {};
  for (const f of FIELDS) if (saved[f] != null) $(f).value = saved[f];
  if (/^\s*duo:/i.test($('serverUrl').value)) $('serverUrl').value = ''; // an invite pasted in the wrong box
  if (saved.quality) $('quality').value = saved.quality;
  if (saved.shareAudio != null) $('shareAudio').checked = saved.shareAudio;
  if (saved.sounds != null) $('callSounds').checked = saved.sounds;
  if (saved.msgSounds != null) $('msgSounds').checked = saved.msgSounds;
  if (saved.pttOn != null) $('pttOn').checked = saved.pttOn;
  if (saved.pttGlobal != null) $('pttGlobal').checked = saved.pttGlobal;
  st.devices = { mic: saved.micId || '', spk: saved.spkId || '', cam: saved.camId || '', names: saved.deviceNames || {} };
  if (typeof saved.pttKey === 'string' && saved.pttKey) st.pttKey = saved.pttKey;
  showPttKey();
  st.noiseMode = NOISE_MODES[saved.noise] ? saved.noise : 'ai';
  st.theme = saved.theme && typeof saved.theme === 'object' ? saved.theme : { mode: 'dark', accent: 'tangerine' };
  applyTheme();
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
  s.sounds = $('callSounds').checked;
  s.msgSounds = $('msgSounds').checked;
  s.pttOn = $('pttOn').checked;
  s.pttKey = st.pttKey;
  s.pttGlobal = $('pttGlobal').checked;
  s.micId = st.devices.mic;
  s.spkId = st.devices.spk;
  s.camId = st.devices.cam;
  s.deviceNames = st.devices.names;
  s.noise = st.noiseMode;
  s.theme = st.theme;
  s.clientId = st.clientId;
  storeSet('duocall', s);
  return s;
}

function normalizeWsUrl(u) {
  u = u.trim();
  if (/^https?:\/\//i.test(u)) return u.replace(/^http/i, 'ws');
  if (!/^wss?:\/\//i.test(u)) return 'ws://' + u;
  return u;
}

// Direct connections only (no TURN relay setting any more: an invite code pasted into that
// box once broke every call, and direct connections are all DuoCall needs).
function iceServers() {
  return [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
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
    screenTile.onclick = () => { st.focus = this.id; st.selfFocus = null; updateLayout(); };

    const voice = el('audio'); voice.autoplay = true;
    const screenAudio = el('audio'); screenAudio.autoplay = true;
    voice.volume = 1; // each friend's own level is applied once we know who it is (see applyVoiceVolume)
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
  let pc;
  try {
    pc = new RTCPeerConnection({ iceServers: iceServers(), bundlePolicy: 'max-bundle' });
  } catch (e) { // never let a server setting stop the call: go on with the public STUN server only
    console.warn('ICE servers rejected, using STUN only', e);
    pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }], bundlePolicy: 'max-bundle' });
  }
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
    // without the room server nobody can reconnect us, so a dead connection means they're gone
    if ((!st.ws || p.direct) && !st.leaving && ['failed', 'closed'].includes(pc.connectionState)) return directEnded(p);
    if (pc.connectionState === 'connected') {
      sendState(id);
      applySenderParams();
      p.wasConnected = true; // the join chime plays when their profile arrives (see onProfile)
    }
    updateLayout();
  };

  setupChatChannel(p);
  applySpeaker();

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
  if (p.wasConnected && !st.leaving) playSound('leave');
  if (!$('soundMenu').classList.contains('hidden')) renderFriendVols();
  refreshEchoRefs();
  if (st.focus === id) st.focus = null;
  refreshChatGroup();
  updateLayout();
}

const alive = (p) => p.pc?.connectionState === 'connected' && p.dc?.readyState === 'open';

// Is anything still arriving from this person directly? (WebRTC itself needs ~15 s to notice that
// the other side is gone; sound and its reports arrive all the time.)
async function stillReceiving(p, ms = 2500) {
  const bytes = async () => {
    let n = 0;
    (await p.pc.getStats()).forEach((r) => { if (r.type === 'transport') n += r.bytesReceived || 0; });
    return n;
  };
  try {
    await new Promise((r) => setTimeout(r, 500)); // what was already on its way
    const before = await bytes();
    await new Promise((r) => setTimeout(r, ms));
    return alive(p) && (await bytes()) > before;
  } catch { return false; }
}

// A friend we only had a direct connection to (no room server between us) is gone.
function directEnded(p) {
  if (st.held && p.isHost) {
    st.held = false;
    return hostLost(p);
  }
  removePeer(p.id);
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

// Video codec: chosen by the *sender* per encoding (RTCRtpEncodingParameters.codec), so each
// person's setting decides how their own video is compressed, whatever the others prefer.
// Automatic = H.264: hardware VideoToolbox on macOS, VA-API on Linux when enabled, and even
// in software OpenH264 needs about half the CPU of libvpx VP8 for screen sharing (measured
// 13% vs 24% of a core for 1080p60 moving content).
// H.264: the least CPU, and hardware-encoded on a Mac.
function preferredCodec() {
  return 'video/H264';
}

function applyCodecPreference() { /* kept for callers; selection happens in setEncoding */ }

// H.264 profiles, best first: High and Main compress noticeably better than Baseline (same
// bitrate, sharper picture). Only profiles our own encoder can produce (getCapabilities) and
// the friend accepted (params.codecs) are considered — Mac hardware does High, Linux
// software does Main.
const H264_ORDER = ['640c', '6400', '4d00', '42e0', '4200'];
const profileOf = (c) => (/profile-level-id=(\w{4})/i.exec(c.sdpFmtpLine || '')?.[1] || '').toLowerCase();
function pickCodec(params) {
  const want = preferredCodec().toLowerCase();
  const sendable = new Set((RTCRtpSender.getCapabilities?.('video')?.codecs || [])
    .filter((c) => c.mimeType.toLowerCase() === want).map(profileOf));
  const list = (params.codecs || []).filter((c) => c.mimeType.toLowerCase() === want &&
    /packetization-mode=1/.test(c.sdpFmtpLine || '') && (!sendable.size || sendable.has(profileOf(c))));
  for (const prof of H264_ORDER) {
    const hit = list.find((c) => profileOf(c) === prof);
    if (hit) return hit;
  }
  return list[0] || (params.codecs || []).find((c) => c.mimeType.toLowerCase() === want) || null;
}

// Screen audio is music/games, not voice: stereo Opus with a high bitrate on the second audio
// m-section. Applied to both descriptions — the remote one makes our encoder send stereo,
// our local one makes our decoder keep stereo instead of downmixing.
// Starting guess for the connection speed (kbit/s). WebRTC otherwise starts at ~300 and needs
// 10–20 s to climb, so a first share began at 270p and crept up (a second share in the same
// call started at 1080p, the estimate already high). If the link is slower, it drops in ~1–2 s.
const START_KBPS = 5000;

// SDP tweaks, applied to our own and the friend's description: start bitrate for video,
// stereo high-quality Opus for the screen's sound (the second audio section).
// Voice: Opus at 64 kbit/s (Chromium's default is ~32) — clearly fuller, still tiny.
const VOICE_KBPS = 64;

function tuneSdp(desc) {
  let audioIdx = 0;
  const sdp = desc.sdp.split(/(?=^m=)/m).map((sec) => {
    if (sec.startsWith('m=video')) return withStartBitrate(sec);
    if (!sec.startsWith('m=audio')) return sec;
    if (audioIdx++ === 0) return withVoiceBitrate(sec);
    const pt = /a=rtpmap:(\d+) opus\/48000/i.exec(sec)?.[1];
    if (!pt) return sec;
    return sec.replace(new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`), (_m, params) => {
      const kept = params.split(';').filter((x) => x && !/^(stereo|sprop-stereo|maxaveragebitrate|usedtx)=/.test(x));
      return `a=fmtp:${pt} ` + [...kept, 'stereo=1', 'sprop-stereo=1', 'maxaveragebitrate=160000', 'usedtx=0'].join(';');
    });
  }).join('');
  return { type: desc.type, sdp };
}

function withVoiceBitrate(sec) {
  const pt = /a=rtpmap:(\d+) opus\/48000/i.exec(sec)?.[1];
  if (!pt) return sec;
  return sec.replace(new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`), (_m, params) => `a=fmtp:${pt} ` +
    [...params.split(';').filter((x) => x && !/^maxaveragebitrate=/.test(x)), `maxaveragebitrate=${VOICE_KBPS * 1000}`].join(';'));
}

function withStartBitrate(sec) {
  const eol = sec.includes('\r\n') ? '\r\n' : '\n';
  const pts = [...sec.matchAll(/a=rtpmap:(\d+) (H264|VP8|VP9|AV1)\//gi)].map((m) => m[1]);
  for (const pt of pts) {
    const fmtp = new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`);
    if (fmtp.test(sec)) {
      sec = sec.replace(fmtp, (_m, params) => `a=fmtp:${pt} ` +
        [...params.split(';').filter((x) => x && !/^x-google-start-bitrate=/.test(x)), `x-google-start-bitrate=${START_KBPS}`].join(';'));
    } else {
      sec = sec.replace(new RegExp(`(a=rtpmap:${pt} [^\\r\\n]*)`), `$1${eol}a=fmtp:${pt} x-google-start-bitrate=${START_KBPS}`);
    }
  }
  return sec;
}

async function setLocal(p, desc) {
  try {
    await p.pc.setLocalDescription(tuneSdp(desc));
  } catch (e) {
    console.warn('tuned SDP rejected, using default', e);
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
  await pc.setRemoteDescription(tuneSdp(sdp));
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

async function setEncoding(sender, patch, extra, withCodec) {
  try {
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) return;
    Object.assign(params.encodings[0], patch);
    if (withCodec) {
      const codec = pickCodec(params);
      if (codec) params.encodings[0].codec = codec;
    }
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
    if (mic) await setEncoding(mic.sender, { maxBitrate: VOICE_KBPS * 1000, priority: 'high', networkPriority: 'high' });
    const sa = p.transceiver(SLOT.SCREEN_AUDIO);
    if (sa) await setEncoding(sa.sender, { maxBitrate: 160 * 1000, priority: 'high', networkPriority: 'high' });
    const scr = p.transceiver(SLOT.SCREEN);
    if (scr) {
      await setEncoding(scr.sender,
        { maxBitrate: q.kbps * 1000, maxFramerate: q.fps, scaleResolutionDownBy: 1, priority: 'medium', networkPriority: 'medium' },
        { degradationPreference: q.fps >= 60 ? 'maintain-framerate' : 'maintain-resolution' }, true);
    }
    const cam = p.transceiver(SLOT.CAM);
    // camera: full 1080p quality; while a screen is shared too, the screen still wins (priority)
    if (cam) await setEncoding(cam.sender, { maxBitrate: CAM.kbps * 1000, maxFramerate: CAM.fps, priority: 'low', networkPriority: 'low' }, null, true);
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
  d.flags.textContent = (p.connected && !r.mic ? ' 🔇' : '') + (r.screen ? ' 🖥' : '') + (p.verWarn ? ' ⚠️' : '');
  d.flags.title = p.verWarn || '';
  if (p.avatar) {
    if (d.avatar.dataset.src !== p.avatar) {
      d.avatar.dataset.src = p.avatar;
      d.avatar.textContent = '';
      const img = el('img');
      img.src = p.avatar;
      img.alt = '';
      d.avatar.append(img);
    }
    d.avatar.classList.add('has-img');
  } else {
    d.avatar.textContent = r.name ? r.name.trim()[0].toUpperCase() : '?';
    delete d.avatar.dataset.src;
    d.avatar.classList.remove('has-img');
  }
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
  const anchor = $('localAnchor'); // remote tiles go before the local ones

  // Your own camera / screen preview can be enlarged onto the stage (click it; click to go back).
  if (st.selfFocus === 'cam' && !st.local.cam) st.selfFocus = null;
  if (st.selfFocus === 'screen' && !st.local.screen) st.selfFocus = null;
  const self = st.selfFocus;
  const selfTile = self === 'cam' ? $('tileLocalCam') : self === 'screen' ? $('tileLocalScreen') : null;

  peers.forEach(updatePeerCard);

  for (const p of peers) {
    const sharing = p.connected && p.remote.screen;
    if (focus || self) {
      // Something big is on the stage: everyone else goes to the side.
      place(p.dom.card, tiles, anchor);
      if (p === focus && !self) {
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
  for (const t of [$('tileLocalCam'), $('tileLocalScreen')]) {
    if (t === selfTile) {
      place(t, $('stage'), $('stats'));
      t.classList.add('self-big');
      t.title = 'Click to make it small again';
    } else {
      if (t.parentElement !== tiles) place(t, tiles);
      t.classList.remove('self-big');
      t.title = 'Click to enlarge';
    }
  }
  stageScreen.classList.toggle('hidden', !focus || !!self);
  grid.classList.toggle('hidden', !!focus || !!self || !peers.length);
  grid.dataset.count = String(peers.length);
  $('placeholder').classList.toggle('hidden', peers.length > 0 || !!self);
  $('placeholderText').textContent = st.ws ? 'Waiting for friends…'
    : st.net ? (st.net.host ? `Lost the connection to ${st.net.host}` : 'Connection lost') : st.roomClosed ? 'The room is closed. Leave and start a new one to call again.' : 'Connecting…';
  renderNet();

  $('tileLocalCam').classList.toggle('active', !!st.local.cam);
  $('tileLocalScreen').classList.toggle('active', !!st.local.screen);
  tiles.classList.toggle('empty', !tiles.querySelector('.participant, .screen-tile, .tile.active'));

  // status line
  if (st.ws) {
    const count = `${1 + peers.length}/${st.maxPeers}`;
    if (connected.length) setStatus(`With ${joinNames(connected.map((p) => p.name))} · ${count}`, 'ok');
    else if (peers.length) setStatus(`Connecting… · ${count}`, 'warn');
    else setStatus(`Waiting for friends · ${count}`, 'warn');
  } else if (st.net) {
    setStatus(st.net.busy ? 'Reconnecting…' : st.net.host ? `Lost the connection to ${st.net.host}` : 'Connection lost', 'bad');
  } else if (st.held) {
    setStatus(`With ${joinNames(connected.map((p) => p.name))} · direct, room out of reach`, 'ok');
  } else if (st.roomClosed) {
    if (connected.length) setStatus(`With ${joinNames(connected.map((p) => p.name))} · room closed to new people`, 'ok');
    else if (st.hosting) setStatus('Room server stopped', 'bad');
    else setStatus('Room closed — the host left or the connection dropped', 'bad');
  }
  const flags = sharers.map((p) => `${p.name} is sharing${p.remote.screenAudio ? ' with sound' : ''}`);
  if (sharers.length > 1) flags.push('click a screen on the side to switch');
  $('remoteFlags').textContent = flags.join(' · ');

  const mic = $('btnMic');
  mic.disabled = !st.local.mic;
  mic.classList.toggle('off', !!st.local.mic && !st.micOn);
  setIcon(mic, st.local.mic && st.micOn ? 'mic' : 'micOff');
  mic.title = !st.local.mic ? 'No microphone found' : pttOn() ? `Push to talk: hold ${keyLabel(st.pttKey)}`
    : st.micOn ? 'Mute (M)' : 'Unmute (M)';
  mic.classList.toggle('ptt', pttOn());
  const cam = $('btnCam');
  cam.classList.toggle('on', !!st.local.cam);
  setIcon(cam, st.local.cam ? 'cam' : 'camOff');
  cam.title = st.local.cam ? 'Turn camera off (V)' : 'Turn camera on (V)';
  $('btnShare').classList.toggle('live', !!st.local.screen);
  $('shareLabel').textContent = st.local.screen ? 'Stop' : 'Share';
  $('btnShare').title = st.local.screen ? 'Stop sharing (S)' : 'Share your screen (S)';
  $('btnFull').classList.toggle('hidden', !(focus || self || connected.some((p) => p.remote.cam)));
  $('screenVolumeWrap').classList.toggle('hidden', !sharers.some((p) => p.remote.screenAudio));

  if (!$('secMenu').classList.contains('hidden')) renderSecurity();
  const canChat = peers.some((p) => p.dc?.readyState === 'open' && p.clientId);
  $('btnAttach').disabled = !canChat;
  $('chatInput').disabled = !canChat;
  $('chatInput').placeholder = canChat ? 'Message…' : 'Waiting for a friend…';
  $('chatBadge').textContent = st.unread > 99 ? '99+' : String(st.unread);
  $('chatBadge').classList.toggle('hidden', !st.unread);
  if (st.unread !== st.shownUnread) {
    st.shownUnread = st.unread;
    window.duocall?.setUnread(st.unread);
  }
}

// Encryption / safety-code popover.
async function renderSecurity() {
  const box = $('secList');
  const peers = [...st.peers.values()].filter((p) => p.connected);
  const rows = await Promise.all(peers.map(async (p) => [p.name, await safetyCode(p)]));
  box.textContent = '';
  if (!rows.length) box.append(el('p', 'sec-empty', 'Codes appear when friends are connected.'));
  for (const [name, code] of rows) {
    const row = el('div', 'sec-row');
    row.append(el('span', 'sec-name', name), el('span', 'sec-code', code || '…'));
    box.append(row);
  }
  $('secWarn').classList.toggle('hidden', st.protectedRoom !== false);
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

// ---------------------------------------------------------------- signaling security
// Everything participants send each other through the signaling server (offers/answers with
// the DTLS fingerprints, ICE candidates, names) is sealed with AES-GCM under a key derived
// from the invite secret. The server only relays opaque boxes; anyone without the invite code
// can neither read nor forge them — so nobody can slip their own keys into the call.
// The room password is never sent: the server checks an HMAC over a one-time nonce.
const te = new TextEncoder();
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const sha256 = (str) => crypto.subtle.digest('SHA-256', te.encode(str));

async function deriveKeys(secret) {
  st.joinKey = await crypto.subtle.importKey('raw', await sha256('duocall-v3-join|' + secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  st.boxKey = await crypto.subtle.importKey('raw', await sha256('duocall-v3-box|' + secret),
    { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function joinProof(room, nonce) {
  const sig = await crypto.subtle.sign('HMAC', st.joinKey, te.encode(`join|${room}|${nonce}`));
  return [...new Uint8Array(sig)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

async function seal(body) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, st.boxKey, te.encode(JSON.stringify({ ...body, t: Date.now() })));
  return { iv: b64(iv), ct: b64(ct) };
}

async function unseal(box) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(box.iv) }, st.boxKey, unb64(box.ct));
  const body = JSON.parse(new TextDecoder().decode(pt));
  if (!(Math.abs(Date.now() - body.t) < 10 * 60 * 1000)) throw new Error('stale message'); // replay guard
  return body;
}

// Per-pair safety code: 4 emoji from both DTLS certificate fingerprints. If friends see the
// same code, the encrypted connection really ends at them (no one in the middle).
const SAFETY_EMOJI = ['🐶', '🐱', '🦊', '🐻', '🐼', '🐨', '🐯', '🦁', '🐮', '🐷', '🐸', '🐵', '🐔', '🐧', '🦉', '🦄',
  '🐝', '🐢', '🐙', '🦀', '🐳', '🐬', '🦋', '🌵', '🌲', '🌻', '🍄', '🌈', '⭐', '🌙', '☀️', '⚡',
  '🔥', '❄️', '🍎', '🍌', '🍉', '🍇', '🍓', '🍒', '🍍', '🥑', '🍕', '🍔', '🌮', '🍩', '🍪', '🎂',
  '⚽', '🏀', '🎸', '🎧', '🎮', '🚀', '🚗', '⛵', '✈️', '🏠', '⏰', '🔑', '💡', '📷', '🎁', '⚓'];
const fingerprint = (sdp) => /a=fingerprint:sha-256 ([0-9A-F:]+)/i.exec(sdp || '')?.[1]?.toUpperCase();

async function safetyCode(p) {
  const a = fingerprint(p.pc?.localDescription?.sdp);
  const b = fingerprint(p.pc?.remoteDescription?.sdp);
  if (!a || !b) return null;
  const h = new Uint8Array(await sha256([a, b].sort().join('|')));
  const bits = (h[0] << 16) | (h[1] << 8) | h[2];
  return [18, 12, 6, 0].map((sh) => SAFETY_EMOJI[(bits >> sh) & 63]).join(' ');
}

// ---------------------------------------------------------------- signaling
function sendServer(msg) {
  if (st.ws && st.ws.readyState === WebSocket.OPEN) st.ws.send(JSON.stringify(msg));
}

// Messages for other participants: sealed, sent in order.
function send(msg) {
  const { to, ...body } = msg;
  const ws = st.ws;
  st.txChain = (st.txChain || Promise.resolve()).then(async () => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const box = await seal(body);
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'box', to, ...box }));
  }).catch((e) => console.warn('send failed', e));
}

// Try every address in parallel (LAN / Tailscale / internet) — first one that opens wins.
function connectSignaling(urls, room) {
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
        // the server greets with a nonce; we answer with an HMAC proof (see onSignal 'hello')
        st.helloWait = {
          room,
          resolve,
          timer: setTimeout(() => {
            st.helloWait = null;
            reject(new Error('The host has an older DuoCall — update to the same version'));
          }, 5000),
        };
      };
    }
    if (!urls.length) reject(new Error('No addresses to connect to'));
  });
}

// The room server is out of reach and so is the host.
function hostLost(host, timedOut = false) {
  const others = [...st.peers.values()].filter((p) => !p.isHost && alive(p));
  if (others.length) {
    // No goodbye from the host, but we still reach the others directly: our network is fine,
    // the host's app crashed (or the host lost their connection).
    // (With your own server and no host in the room, it's that server that stopped.)
    st.roomClosed = true;
    st.hostCrashed = host?.name || 'server';
    for (const p of [...st.peers.values()]) if (p.isHost || !alive(p)) removePeer(p.id);
    toast(host ? `${host.name}'s DuoCall closed unexpectedly (crashed or lost connection), so nobody new can join. You can keep talking.`
      : 'The room server stopped, so nobody new can join. You can keep talking.');
  } else {
    // Just us and the host. From here a crashed host app and a connection broken on the way (a VPN,
    // a router) look the same, so we only name who we lost, not whose fault it is.
    connectionLost(host && !timedOut && navigator.onLine ? host.name : null);
  }
  updateLayout();
}

function useSocket(ws) {
  st.ws = ws;
  st.rxChain = Promise.resolve();
  st.txChain = Promise.resolve();
  st.badBoxes = 0;
  st.hostClosed = false;
  st.held = false;
  ws.onerror = null;
  ws.onclose = () => {
    if (st.ws !== ws || st.leaving) return;
    st.ws = null;
    clearInterval(st.pingTimer);
    const timedOut = st.timedOut;
    st.timedOut = false;
    const host = [...st.peers.values()].find((p) => p.isHost);
    if (st.hostClosed || st.hosting) {
      // The room server lives in the host's app, so it's gone when the host leaves. Everyone
      // else is connected directly, so they keep talking — only nobody new can join.
      st.roomClosed = true;
      st.hostCrashed = null;
      for (const p of [...st.peers.values()]) if (!alive(p)) removePeer(p.id);
      if (st.peers.size) toast('The host left, so the room is closed to new people. You can keep talking.');
    } else if (host && alive(host)) {
      // Calls don't go through the room server, so don't hang up just because it's out of reach
      // (a VPN or a router can break that connection alone). Hang up only if the host is silent too.
      st.held = true;
      stillReceiving(host).then((ok) => {
        if (!st.held || st.leaving || st.ws || st.peers.get(host.id) !== host) return;
        if (!ok) { st.held = false; hostLost(host, timedOut); } else sendState();
        updateLayout();
      });
    } else hostLost(host, timedOut);
    updateLayout();
  };
  // Keep-alive: a dead network can leave a socket "open" for minutes. Servers from 1.1 on
  // answer pings; with an older host we never time out (no pong ever comes).
  st.lastRx = performance.now();
  st.pongSeen = false;
  clearInterval(st.pingTimer);
  st.pingTimer = setInterval(() => {
    if (st.ws !== ws) return clearInterval(st.pingTimer);
    if (st.pongSeen && performance.now() - st.lastRx > 30000) {
      st.timedOut = true; // we stopped hearing from the server: probably our own network
      const h = ws.onclose;
      ws.onclose = null;
      ws.close();
      h?.();
      return;
    }
    sendServer({ type: 'ping' });
  }, 10000);
  const PEER_TYPES = new Set(['offer', 'answer', 'ice', 'state']);
  ws.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    st.lastRx = performance.now();
    if (msg.type === 'pong') { st.pongSeen = true; return; }
    if (msg.type === 'room-closed') { st.hostClosed = true; return; }
    // handle strictly in order (unsealing is async)
    st.rxChain = (st.rxChain || Promise.resolve()).then(async () => {
      if (st.ws !== ws) return;
      if (msg.type === 'box') {
        let body;
        try {
          body = await unseal(msg);
        } catch {
          st.badBoxes = (st.badBoxes || 0) + 1;
          if (st.badBoxes === 3) toast("Ignoring messages that don't match this room's invite code");
          return;
        }
        if (!PEER_TYPES.has(body.type)) return;
        return onSignal({ ...body, from: msg.from });
      }
      if (PEER_TYPES.has(msg.type)) return; // unsealed peer messages are never trusted
      return onSignal(msg);
    }).catch((err) => console.error('signal error', msg.type, err));
  };
}

async function onSignal(msg) {
  const from = msg.from;
  const p = from ? st.peers.get(from) : null;
  switch (msg.type) {
    case 'hello': {
      const w = st.helloWait;
      if (!w) return;
      st.helloWait = null;
      clearTimeout(w.timer);
      if ((msg.v || 0) < PROTOCOL) {
        await leave();
        return joinError('The host has an older DuoCall — update to the same version');
      }
      sendServer({ type: 'join', v: PROTOCOL, room: w.room, proof: await joinProof(w.room, msg.nonce) });
      w.resolve();
      break;
    }

    case 'joined':
      if (!Array.isArray(msg.peers)) {
        await leave();
        return joinError('The host has an older DuoCall — update to the same version');
      }
      st.myId = msg.id;
      st.maxPeers = msg.max || 3;
      st.joinWait?.resolve();
      st.joinWait = null;
      if (st.hosting) playSound('open');
      // We are the newcomer: everyone already inside will send us an offer.
      for (const id of msg.peers) createPeer(id, false);
      updateLayout();
      break;

    case 'peer-joined':
      await makeOffer(createPeer(msg.id, true));
      break;

    case 'peer-left': {
      const p0 = st.peers.get(msg.id);
      // only their connection to the room broke: keep the call if we still hear them directly
      if (msg.lost && p0 && alive(p0)) {
        p0.direct = true;
        stillReceiving(p0).then((ok) => {
          if (st.peers.get(msg.id) !== p0) return;
          if (ok) sendState(); else removePeer(msg.id);
        });
      } else removePeer(msg.id);
      break;
    }

    case 'offer': {
      const peer = p && !p.offerer ? p : createPeer(from, false);
      await handleOffer(peer, msg.sdp);
      break;
    }

    case 'answer':
      if (!p) return;
      await p.pc.setRemoteDescription(tuneSdp(msg.sdp));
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
      applyState(p, msg);
      break;

    case 'error': {
      const text = {
        'room-full': `The room is full (${msg.max || 3} people max)`,
        'bad-password': 'Wrong server password',
        'no-room': 'No room name given',
        'old-version': 'The host has a newer DuoCall — please update',
      }[msg.error] || msg.error;
      if (st.joinWait) { st.joinWait.reject(new Error(text)); st.joinWait = null; break; } // reconnecting
      await leave();
      joinError(text);
      break;
    }
  }
}

function applyState(p, msg) {
  p.remote = {
    name: String(msg.name || '').slice(0, 32),
    mic: !!msg.mic, cam: !!msg.cam, screen: !!msg.screen, screenAudio: !!msg.screenAudio,
  };
  updateLayout();
}

// Without `to` the server relays to everyone in the room. People the server can't reach
// (or everyone, if we can't reach the server) get it over the direct channel.
function sendState(to) {
  const state = {
    type: 'state',
    name: st.settings?.username || '',
    mic: !!st.local.mic && st.micOn,
    cam: !!st.local.cam,
    screen: !!st.local.screen,
    screenAudio: !!st.local.screen?.getAudioTracks().length,
  };
  send({ ...state, to });
  for (const p of st.peers.values()) {
    if ((!to || to === p.id) && (!st.ws || p.direct) && p.dc?.readyState === 'open') p.dc.send(JSON.stringify(state));
  }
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
  const audio = { echoCancellation: true, noiseSuppression: mode === 'standard', autoGainControl: true, channelCount: 1 };
  try {
    try {
      const id = await deviceId('audioinput', 'mic');
      st.local.mic = await navigator.mediaDevices.getUserMedia({
        audio: { ...audio, ...(id ? { deviceId: { exact: id } } : {}) }, video: false,
      });
    } catch (e) {
      if (!st.devices.mic) throw e;
      console.warn('chosen microphone failed:', e.name, e.message);
      // the chosen microphone isn't plugged in: use the default one
      st.local.mic = await navigator.mediaDevices.getUserMedia({ audio, video: false });
      toast("Your chosen microphone isn't connected — using the default one");
    }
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
  if (pttOn()) { toast(`Push to talk is on: hold ${keyLabel(st.pttKey)} to talk. You can turn it off in Settings (⚙).`); return; }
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
      st.local.cam = await openCamera();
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

// Camera: the best common webcam mode, 1080p at 30 fps (cameras that can't do it give their
// best below, e.g. 720p).
const CAM = { w: 1920, h: 1080, fps: 30, kbps: 4000 };
async function openCamera() {
  const video = { width: { ideal: CAM.w }, height: { ideal: CAM.h }, frameRate: { ideal: CAM.fps } };
  if (st.devices.cam) {
    try {
      const id = await deviceId('videoinput', 'cam');
      return await navigator.mediaDevices.getUserMedia({ video: { ...video, deviceId: { exact: id } }, audio: false });
    } catch {
      toast("Your chosen camera isn't connected — using the default one");
    }
  }
  return navigator.mediaDevices.getUserMedia({ video, audio: false });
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
      sinkId: st.devices.spk,
      enabled: true,
      onStat: (s) => { st.echoStat = s; },
      onNoEcho: () => bypassEcho(),
    });
    st.echoBypassed = false;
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

// The OS already keeps DuoCall out of the captured sound (typical on macOS): send the raw
// sound and stop spending CPU on the remover.
async function bypassEcho() {
  const raw = st.local.screen?.getAudioTracks()[0];
  if (!st.echo || !raw) return;
  st.local.screenAudio = raw;
  await replaceOnAll(SLOT.SCREEN_AUDIO, raw);
  closeEcho();
  st.echoBypassed = true;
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

let audioCtx = null;
// Small synthesized sounds. notes: [frequency Hz, start s, glide-to Hz?]; len: note length s.
const SOUNDS = {
  open: { notes: [[523.25, 0], [659.25, 0.1], [783.99, 0.2], [1046.5, 0.3]] }, // you started a room
  join: { notes: [[659.25, 0], [987.77, 0.11]] },                               // someone came in
  leave: { notes: [[783.99, 0], [523.25, 0.13]] },                              // someone left
  message: { notes: [[1174.66, 0], [1567.98, 0.07]], peak: 0.07, len: 0.3, chat: true }, // got a message
  send: { notes: [[420, 0, 900]], peak: 0.08, len: 0.12, octave: 0, chat: true },        // "pop" when you send
};
const soundAt = {};
function playSound(kind, force = false) {
  const snd = SOUNDS[kind];
  if (!snd || (!force && !$(snd.chat ? 'msgSounds' : 'callSounds').checked)) return;
  const now = performance.now();
  if (soundAt[kind] != null && now - soundAt[kind] < (snd.chat ? 150 : 700)) return; // two friends at once → one chime
  soundAt[kind] = now;
  st.soundLog?.push(kind); // tests
  try {
    if (!audioCtx) {
      audioCtx = new AudioContext();
      if (st.devices.spk) audioCtx.setSinkId?.(st.devices.spk).catch(() => {});
    }
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    const t0 = audioCtx.currentTime + 0.02;
    const len = snd.len || 0.4;
    for (const [f, dt, f2] of snd.notes) {
      const o = audioCtx.createOscillator();
      const o2 = audioCtx.createOscillator(); // soft octave on top: a bell rather than a beep
      const g = audioCtx.createGain();
      const g2 = audioCtx.createGain();
      const t = t0 + dt;
      o.frequency.setValueAtTime(f, t);
      o2.frequency.setValueAtTime(f * 2, t);
      if (f2) {
        o.frequency.exponentialRampToValueAtTime(f2, t + len * 0.7);
        o2.frequency.exponentialRampToValueAtTime(f2 * 2, t + len * 0.7);
      }
      g2.gain.value = snd.octave ?? 0.25;
      const peak = snd.peak || 0.12;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(peak, t + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t + len);
      o.connect(g);
      o2.connect(g2).connect(g);
      g.connect(audioCtx.destination);
      for (const x of [o, o2]) { x.start(t); x.stop(t + len + 0.05); }
    }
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
// Connection details (I): a compact card — this computer's CPU / memory, then one block per
// friend (ping, path, and one line per stream). Full details sit in each line's tooltip.
const HW_ENC = /VideoToolbox|VAAPI|MediaFoundation|MediaCodec|V4L2|NVENC|QSV|External|Hardware/i;

// One stream → { text, title, warn } or null when there's nothing yet.
function fmtRtp(r, prev, codecs) {
  if (!r) return null;
  const dt = prev ? (r.timestamp - prev.timestamp) / 1000 : 0;
  const bytes = r.bytesReceived ?? r.bytesSent ?? 0;
  const prevBytes = prev ? (prev.bytesReceived ?? prev.bytesSent ?? 0) : 0;
  const rate = dt > 0 ? (bytes - prevBytes) * 8 / dt : null;
  if (r.kind === 'audio') {
    const parts = [rate == null ? '…' : `${Math.round(rate / 1000)} kb/s`];
    let warn = false;
    if (r.packetsReceived != null && prev) {
      const got = r.packetsReceived - prev.packetsReceived;
      const lost = (r.packetsLost ?? 0) - (prev.packetsLost ?? 0);
      const lossPct = got + lost > 0 ? (100 * lost) / (got + lost) : 0;
      if (lossPct >= 0.5) { parts.push(`${lossPct.toFixed(lossPct < 10 ? 1 : 0)}% lost`); warn = lossPct >= 3; }
      const samples = r.totalSamplesReceived - prev.totalSamplesReceived;
      const concealed = (r.concealedSamples ?? 0) - (prev.concealedSamples ?? 0);
      const cPct = samples > 0 ? Math.round((100 * concealed) / samples) : 0;
      if (cPct >= 2) { parts.push(`${cPct}% patched`); warn = warn || cPct >= 10; }
    }
    return { text: parts.join(' · '), title: 'Audio: bitrate, lost packets, and how much had to be patched over', warn };
  }
  const codec = codecs.get(r.codecId)?.replace(/^(video|audio)\//, '') || '';
  const impl = r.encoderImplementation || r.decoderImplementation || '';
  const parts = [
    r.frameHeight ? `${r.frameHeight}p` : '…',
    r.framesPerSecond != null ? `${Math.round(r.framesPerSecond)} fps` : '… fps',
    rate == null ? '…' : `${(rate / 1e6).toFixed(1)} Mb/s`,
    codec + (impl && HW_ENC.test(impl) ? ' hw' : ''),
  ];
  const limit = r.qualityLimitationReason && r.qualityLimitationReason !== 'none' ? r.qualityLimitationReason : null;
  if (limit) parts.push(`⚠ ${limit === 'bandwidth' ? 'network' : limit}`);
  const title = `${r.frameWidth || '?'}×${r.frameHeight || '?'} · ${codec}${impl ? ' · ' + impl : ''}${limit ? ' · limited by ' + limit : ''}`;
  return { text: parts.filter(Boolean).join(' · '), title, warn: !!limit };
}

async function peerStats(p) {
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
  const lines = [];
  const add = async (label, getter, type, key) => {
    const v = fmtRtp(...(await pick(getter, type, key)), codecs);
    if (v) lines.push({ label, ...v });
  };
  await add('voice', p.transceiver(SLOT.AUDIO).receiver, 'inbound-rtp', 'in-voice');
  if (p.remote.screen) await add('screen', scr.receiver, 'inbound-rtp', 'in-scr');
  if (p.remote.screenAudio) await add('screen sound', p.transceiver(SLOT.SCREEN_AUDIO).receiver, 'inbound-rtp', 'in-sa');
  if (p.remote.cam) await add('camera', cam.receiver, 'inbound-rtp', 'in-cam');
  if (st.local.screen) await add('you send', scr.sender, 'outbound-rtp', 'out-scr');
  if (st.local.cam) await add('your cam', cam.sender, 'outbound-rtp', 'out-cam');
  const head = [];
  if (pair) {
    const local = all.get(pair.localCandidateId);
    const remote = all.get(pair.remoteCandidateId);
    const relay = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
    if (pair.currentRoundTripTime != null) head.push({ text: `${Math.round(pair.currentRoundTripTime * 1000)} ms`, title: 'Ping (round trip)' });
    head.push({ text: relay ? 'via TURN' : 'direct', title: relay ? 'Goes through your TURN server' : 'Straight between you, no server in between' });
    if (pair.availableOutgoingBitrate) head.push({ text: `↑ ${(pair.availableOutgoingBitrate / 1e6).toFixed(1)} Mb/s`, title: 'Upload WebRTC thinks you can use towards this friend' });
  }
  return { name: p.name, head, lines };
}

const chip = (text, title, cls = '') => { const e = el('span', 'st-chip' + (cls ? ' ' + cls : ''), text); if (title) e.title = title; return e; };

async function updateStats() {
  const box = $('stats');
  if (box.classList.contains('hidden')) return;
  const rows = [];
  // this computer
  const me = el('div', 'st-block');
  const head = el('div', 'st-head');
  head.append(el('b', null, 'This computer'));
  const m = await window.duocall?.appMetrics?.().catch(() => null);
  if (m) {
    const cpu = Math.round(m.cpu);
    head.append(chip(`CPU ${cpu}%`, `All DuoCall processes, in % of one CPU core (this computer has ${m.cores}). 100% = one core fully busy.`, cpu > 150 ? 'warn' : ''),
      chip(`RAM ${m.memExact ? '' : '≤ '}${Math.round(m.memMB)} MB`, m.memExact ? 'Memory used by all DuoCall processes'
        : 'Memory of all DuoCall processes added up — memory they share is counted more than once, so the real use is lower'));
    const parts = Object.entries(m.parts).filter(([, v]) => v >= 1).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${Math.round(v)}`);
    me.append(head);
    if (parts.length) me.append(el('div', 'st-sub', parts.join(' · ')));
  } else {
    head.append(chip('CPU / RAM: in the app only', 'The browser version cannot see its own CPU use'));
    me.append(head);
  }
  rows.push(me);
  // friends
  for (const p of st.peers.values()) {
    if (!p.pc || !p.connected) continue;
    const s = await peerStats(p);
    const b = el('div', 'st-block');
    const h = el('div', 'st-head');
    h.append(el('b', null, s.name), ...s.head.map((x) => chip(x.text, x.title)));
    b.append(h);
    for (const l of s.lines) {
      const line = el('div', 'st-line' + (l.warn ? ' warn' : ''));
      line.title = l.title;
      line.append(el('span', 'st-k', l.label), el('span', 'st-v', l.text));
      b.append(line);
    }
    rows.push(b);
  }
  // shared sound
  let sound = null;
  if (st.local.screen?.getAudioTracks().length && st.pwShare) sound = 'shared sound: PipeWire, call left out';
  else if (st.echoBypassed && st.local.screen) sound = 'shared sound: the system already leaves the call out';
  else if (st.echo && st.echoStat) sound = st.echoStat.delayMs == null ? 'shared sound: looking for the call in it…'
    : `shared sound: call removed (${st.echoStat.delayMs} ms)${st.echoStat.gated ? ', muted' : ''}`;
  if (sound) rows.push(el('div', 'st-note', sound));
  if (rows.length === 1) rows.push(el('div', 'st-note', 'Nobody here yet'));
  box.replaceChildren(...rows);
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
  // Invite key (or the server password). Without one, the room name is the only shared secret.
  st.protectedRoom = !!password;
  await deriveKeys(password || 'room:' + room);
  joinError('');
  st.settings = saveSettings();
  st.leaving = false;
  st.roomClosed = false;
  st.hostCrashed = null;
  st.net = null;
  st.target = { urls, room, password };
  st.micOn = !$('pttOn').checked; // push to talk: mic off until the key is held
  showScreen('call');
  syncGlobalPtt();
  $('invite').classList.toggle('hidden', !st.hosting);
  setStatus('Connecting…', 'warn');
  resetChatSession();
  await startMic();
  updateLayout();
  try {
    await connectSignaling(urls, room);
  } catch (err) {
    await leave();
    joinError(err.message);
    return;
  }
  updateLayout();
  startCallTimers();
}

async function hostRoom() {
  if (!requireName()) return;
  const btn = $('btnHost');
  btn.disabled = true;
  btn.textContent = 'Starting…';
  joinError('');
  try {
    const info = await startHosting();
    await enterCall({ urls: [`ws://127.0.0.1:${info.port}`], room: info.room, password: info.password });
  } catch (e) {
    st.hosting = null;
    joinError("Couldn't start a room: " + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Start a room';
  }
}

// Opens a room in this app (embedded server) and copies its invite code.
async function startHosting() {
  const [info, publicIp] = await Promise.all([window.duocall.hostStart(), stunPublicIp()]);
  if (publicIp && !info.addrs.some((a) => a.host === publicIp)) info.addrs.push({ kind: 'internet?', host: publicIp });
  st.hosting = info;
  st.invite = encodeInvite(info);
  $('inviteInfo').textContent = describeHosting(info);
  await copyInvite();
  return info;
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
  st.held = false;
  if (st.peers.size) playSound('leave');
  st.leaving = true;
  st.net = null;
  clearInterval(st.netTick);
  clearInterval(st.pingTimer);
  st.joinWait = null;
  sendServer({ type: 'leave' });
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
  stopCallTimers();
  window.duocall?.pttGlobal?.(null).catch(() => {});
  if (st.hosting && window.duocall) await window.duocall.hostStop().catch(() => {});
  st.hosting = null;
  st.invite = null;
  st.unread = 0;
  resetChatSession();
  showScreen('join');
}

// ---------------------------------------------------------------- reconnecting / moving rooms
const RETRY_EVERY = 60; // seconds between automatic tries
const RETRY_MAX = 3;    // automatic tries before giving up (the button still works)

// Leave the current room connection (keeping mic, camera and screen) and join `target`.
// Resolves once the server let us in.
async function switchRoom(target) {
  if (st.ws) { const ws = st.ws; st.ws = null; ws.onclose = null; ws.close(); }
  clearInterval(st.pingTimer);
  // the same friends reconnecting: no join chimes for them
  st.quietIds = new Set([...st.peers.values()].map((p) => p.clientId).filter(Boolean));
  closeAllPeers();
  st.roomClosed = false;
  st.hostClosed = false;
  st.hostCrashed = null;
  st.target = target;
  st.protectedRoom = !!target.password;
  await deriveKeys(target.password || 'room:' + target.room);
  updateLayout();
  const joined = new Promise((resolve, reject) => {
    st.joinWait = { resolve, reject };
    setTimeout(() => reject(new Error('timed out')), 12000);
  });
  joined.catch(() => {});
  try {
    await connectSignaling(target.urls, target.room);
    await joined;
  } finally {
    st.joinWait = null;
  }
  if (st.leaving) throw new Error('left'); // pressed Leave while we were reconnecting
}

// host: the name of the host we lost, when our own network still looks fine.
// The first try comes after a second, as often only the room connection broke. If it breaks
// again soon after that, we wait the normal time instead of reconnecting in a loop.
function connectionLost(host = null) {
  st.quietIds = new Set([...st.peers.values()].map((p) => p.clientId).filter(Boolean));
  closeAllPeers();
  const quick = !st.quickAt || Date.now() - st.quickAt > 60000;
  if (quick) st.quickAt = Date.now();
  st.net = { tries: 0, busy: false, host, quick, next: Date.now() + (quick ? 1 : st.retryEverySec || RETRY_EVERY) * 1000 };
  clearInterval(st.netTick);
  st.netTick = setInterval(renderNet, 1000);
  toast(`${host ? `Lost the connection to ${host}` : 'Connection lost'}. DuoCall is trying to get back in.`);
}

async function retryNow() {
  const n = st.net;
  if (!n || n.busy || !st.target) return;
  n.busy = true;
  updateLayout();
  try {
    await switchRoom(st.target);
    st.net = null;
    clearInterval(st.netTick);
    toast('Reconnected');
  } catch (e) {
    if (st.ws) { const ws = st.ws; st.ws = null; ws.onclose = null; ws.close(); }
    n.busy = false;
    if (n.quick) n.quick = false; // the extra first try doesn't count
    else n.tries++;
    n.error = e.message;
    n.next = n.tries < RETRY_MAX ? Date.now() + (st.retryEverySec || RETRY_EVERY) * 1000 : null;
    if (!n.next) clearInterval(st.netTick);
  }
  updateLayout();
}

// The bar at the top of the stage: lost connection / room closed by the host.
function renderNet() {
  const n = st.net;
  let text = '', retry = false, reopen = false;
  if (n) {
    retry = !n.busy;
    if (n.busy) text = 'Reconnecting…';
    else if (n.next) {
      const secs = Math.max(0, Math.ceil((n.next - Date.now()) / 1000));
      const what = n.host ? `Lost the connection to ${n.host}.` : 'Connection lost.';
      if (n.quick && secs) text = 'Reconnecting…';
      else if (!secs) { retryNow(); text = 'Reconnecting…'; retry = false; }
      else text = `${what} Trying again in ${secs} s (try ${n.tries + 1} of ${RETRY_MAX}).`;
    } else text = n.host ? `Can't reach ${n.host}'s room. Ask them for a new invite code.`
      : `Couldn't reconnect after ${RETRY_MAX} tries.`;
  } else if (st.roomClosed && !st.ws && !st.leaving && !$('call').classList.contains('hidden')) {
    const here = [...st.peers.values()].some((p) => p.connected);
    text = !here ? 'The room is closed.'
      : st.hostCrashed === 'server' ? 'The room server stopped, so nobody new can join.'
      : st.hostCrashed ? `${st.hostCrashed}'s DuoCall closed unexpectedly, so nobody new can join.`
      : 'The host left, so nobody new can join.';
    reopen = here && isElectron && !st.reopening;
    if (st.reopening) text = 'Opening the room again…';
  }
  $('netBanner').classList.toggle('hidden', !text);
  $('netText').textContent = text;
  $('btnRetry').classList.toggle('hidden', !retry);
  $('btnReopen').classList.toggle('hidden', !reopen);
}

// The host left but some of us are still talking: open a new room here and bring the others
// along (they get the invite over the encrypted chat channel and move by themselves).
async function reopenRoom() {
  if (!isElectron || st.reopening) return;
  st.reopening = true;
  renderNet();
  try {
    const info = await startHosting();
    st.reopenedAt = Date.now();
    for (const p of chatPeers()) p.dc.send(JSON.stringify({ type: 'rehost', invite: st.invite }));
    await switchRoom({ urls: [`ws://127.0.0.1:${info.port}`], room: info.room, password: info.password });
    $('invite').classList.remove('hidden');
    toast('The room is open again and its invite code is copied. Your friends are moving over.');
  } catch (e) {
    toast("Couldn't open the room: " + e.message);
  }
  st.reopening = false;
  updateLayout();
}

// A friend re-opened the room (see reopenRoom): follow them.
async function followRoom(p, invite) {
  let target;
  try { target = decodeInvite(invite); } catch { return; }
  if (st.hosting) {
    // we both pressed "Open room again" at once: the smaller id wins, the other one follows
    if (!(st.reopenedAt && Date.now() - st.reopenedAt < 30000 && p.clientId < st.clientId)) return;
    await window.duocall.hostStop().catch(() => {});
    st.hosting = null;
    st.invite = null;
    $('invite').classList.add('hidden');
  } else if (!st.roomClosed) return;
  toast(`${p.name} opened the room again — moving over…`);
  try {
    await switchRoom(target);
  } catch {
    if (!st.net) connectionLost();
  }
  updateLayout();
}

// ---------------------------------------------------------------- settings window
const VOL_KEY = 'duocall-volumes';
st.friendVol = storeGet(VOL_KEY, {}) || {};
const friendVol = (cid) => (cid && typeof st.friendVol[cid] === 'number' ? st.friendVol[cid] : 1);
function applyVoiceVolume(p) {
  p.dom.voice.volume = Math.max(0, Math.min(1, friendVol(p.clientId)));
}

function openSettings() {
  closePopovers();
  document.querySelectorAll('.float-pop').forEach((x) => x.classList.add('hidden'));
  renderStorage();
  $('settings').classList.remove('hidden');
  renderDevices().then(startMeter);
}
function closeSettings() {
  stopKeyPick();
  stopMeter();
  $('settings').classList.add('hidden');
}

// ---------------------------------------------------------------- devices (Settings)
st.devices = { mic: '', spk: '', cam: '', names: {} }; // '' = the system default; names: for matching

// Device ids can change (another USB port, a browser reset): fall back to the device's name.
async function deviceId(kind, key) {
  const id = st.devices[key];
  if (!id) return '';
  let list = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  if (!list.some((d) => d.deviceId === id) && list.some((d) => !d.label)) list = await listDevices(); // names hidden until allowed
  const same = list.filter((d) => d.kind === kind);
  if (same.some((d) => d.deviceId === id)) return id;
  const byName = st.devices.names[key] && same.find((d) => d.label === st.devices.names[key]);
  if (byName) {
    st.devices[key] = byName.deviceId;
    saveSettings();
    return byName.deviceId;
  }
  return id; // not plugged in: the caller falls back to the default
}
const pickDevice = (key, sel) => {
  st.devices[key] = sel.value;
  st.devices.names[key] = sel.value ? sel.selectedOptions[0].textContent : '';
  saveSettings();
};
async function listDevices() {
  let list = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  if (list.some((d) => d.kind === 'audioinput' && !d.label)) {
    // names only show after the first microphone permission: ask once, quietly
    try {
      const tmp = await navigator.mediaDevices.getUserMedia({ audio: true });
      tmp.getTracks().forEach((t) => t.stop());
      list = await navigator.mediaDevices.enumerateDevices();
    } catch {}
  }
  return list;
}
function fillDevices(sel, list, kind, key, word) {
  const current = st.devices[key];
  sel.textContent = '';
  const def = el('option', null, 'System default');
  def.value = '';
  sel.append(def);
  list.filter((d) => d.kind === kind && d.deviceId && !['default', 'communications'].includes(d.deviceId))
    .forEach((d, i) => { const o = el('option', null, d.label || `${word} ${i + 1}`); o.value = d.deviceId; sel.append(o); });
  const byId = [...sel.options].find((o) => o.value && o.value === current);
  const byName = [...sel.options].find((o) => o.value && o.textContent === st.devices.names[key]);
  const hit = byId || (current && byName);
  if (hit && hit.value !== current) { st.devices[key] = hit.value; saveSettings(); }
  sel.value = hit ? hit.value : '';
}
async function renderDevices() {
  const list = await listDevices();
  fillDevices($('micDevice'), list, 'audioinput', 'mic', 'Microphone');
  fillDevices($('spkDevice'), list, 'audiooutput', 'spk', 'Speakers');
  fillDevices($('camDevice'), list, 'videoinput', 'cam', 'Camera');
  $('spkDevice').disabled = !('setSinkId' in HTMLMediaElement.prototype);
}
const inCall = () => !$('call').classList.contains('hidden');

// Everything DuoCall plays goes to the chosen speakers: friends' voices and screen sound,
// the chimes, and the echo remover's playback.
function applySpeaker() {
  const id = st.devices.spk;
  if (id && !applySpeaker.checked) { // once per run: re-find the speakers by name if their id changed
    applySpeaker.checked = true;
    deviceId('audiooutput', 'spk').then((fresh) => { if (fresh !== id) applySpeaker(); });
  }
  for (const a of document.querySelectorAll('#audioSinks audio')) if (a.sinkId !== id) a.setSinkId?.(id).catch(() => {});
  if (audioCtx && audioCtx.sinkId !== id) audioCtx.setSinkId?.(id).catch(() => {});
  if (st.echo?.ctx && st.echo.ctx.sinkId !== id) st.echo.ctx.setSinkId?.(id).catch(() => {});
}

$('micDevice').onchange = async () => {
  pickDevice('mic', $('micDevice'));
  startMeter();
  if (!inCall() || !st.local.mic) return;
  const old = { noise: st.noise, mic: st.local.mic };
  st.noise = null; st.local.mic = null; // keep the old one going until the new one is ready
  await startMic();
  if (st.local.mic) for (const t of st.local.mic.getAudioTracks()) t.enabled = st.micOn;
  await replaceOnAll(SLOT.AUDIO, st.micSend);
  old.noise?.close();
  old.mic?.getTracks().forEach((t) => t.stop());
  updateLayout();
};
$('camDevice').onchange = async () => {
  pickDevice('cam', $('camDevice'));
  if (!inCall() || !st.local.cam) return;
  const old = st.local.cam;
  try { st.local.cam = await openCamera(); } catch (e) { toast('Camera unavailable: ' + e.message); return; }
  $('localCam').srcObject = st.local.cam;
  await replaceOnAll(SLOT.CAM, st.local.cam.getVideoTracks()[0]);
  old.getTracks().forEach((t) => t.stop());
};
$('spkDevice').onchange = () => {
  pickDevice('spk', $('spkDevice'));
  if (audioCtx) audioCtx.setSinkId?.(st.devices.spk).catch(() => {});
  applySpeaker();
};
$('btnSpkTest').onclick = () => { applySpeaker(); playSound('open', true); };
navigator.mediaDevices?.addEventListener?.('devicechange', () => { if (!$('settings').classList.contains('hidden')) renderDevices(); });

// Mic test: a level bar for the chosen microphone while Settings is open (its own capture,
// so it also moves when you're muted).
let meter = null;
async function startMeter() {
  stopMeter();
  const m = { stopped: false };
  meter = m;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        ...(st.devices.mic ? { deviceId: { ideal: await deviceId('audioinput', 'mic') } } : {}) },
    });
  } catch { return; }
  if (m.stopped || meter !== m) { stream.getTracks().forEach((t) => t.stop()); return; }
  m.stream = stream;
  m.ctx = new AudioContext();
  const an = m.ctx.createAnalyser();
  an.fftSize = 1024;
  m.ctx.createMediaStreamSource(stream).connect(an);
  const buf = new Float32Array(an.fftSize);
  const tick = () => {
    if (m.stopped) return;
    an.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += v * v;
    const db = 20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-9); // -60 dB … 0 dB → 0 … 100 %
    $('micMeter').style.width = `${Math.max(0, Math.min(100, (db + 60) * (100 / 60))).toFixed(0)}%`;
    m.raf = requestAnimationFrame(tick);
  };
  tick();
}
function stopMeter() {
  if (!meter) return;
  meter.stopped = true;
  cancelAnimationFrame(meter.raf);
  meter.stream?.getTracks().forEach((t) => t.stop());
  meter.ctx?.close().catch(() => {});
  meter = null;
  $('micMeter').style.width = '0%';
}

// Push to talk in other apps (games): a key watcher in the main process, only during calls.
async function syncGlobalPtt() {
  if (!window.duocall?.pttGlobal) return;
  const want = $('pttOn').checked && $('pttGlobal').checked && inCall();
  if (!want) { await window.duocall.pttGlobal(null).catch(() => {}); return setPttHint(); }
  const r = await window.duocall.pttGlobal(st.pttKey).catch(() => ({ ok: false, reason: 'unavailable' }));
  setPttHint(r);
  if (!r.ok && r.reason !== 'mac-permission') toast("Push to talk in other apps couldn't start — it still works while DuoCall is in front");
}
function setPttHint(r) {
  const h = $('pttHint');
  if (!$('pttOn').checked || !$('pttGlobal').checked) h.textContent = 'Works while the DuoCall window is in front.';
  else if (!r || r.ok) h.textContent = r?.wayland ? 'Works in every app during calls. On Wayland, only while an X11 app is in front.'
    : 'Works in every app, only while you are in a call.';
  else if (r.reason === 'mac-permission') h.textContent = 'macOS needs a permission: System Settings → Privacy & Security → Accessibility → switch DuoCall on. Then switch this off and on again.';
  else if (r.reason === 'no-x11') h.textContent = 'Not available on this desktop (Wayland without X11). Works while DuoCall is in front.';
  else h.textContent = "Couldn't start on this computer. Works while DuoCall is in front.";
}
$('pttGlobal').onchange = () => { saveSettings(); syncGlobalPtt(); };
window.duocall?.onPttGlobal?.((down) => { if (pttOn()) setMicLive(down); });
if (!isElectron) $('pttGlobalRow').classList.add('hidden');

function renderFriendVols() {
  const box = $('friendVols');
  box.textContent = '';
  const peers = [...st.peers.values()].filter((p) => p.clientId);
  if (!peers.length) {
    box.append(el('p', 'pop-hint', 'Nobody here yet.'));
    return;
  }
  for (const p of peers) {
    const row = el('label', 'slider-row friend-vol');
    const pct = el('span', 'vol-pct');
    const input = el('input');
    input.type = 'range'; input.min = '0'; input.max = '1'; input.step = '0.05';
    input.value = String(friendVol(p.clientId));
    const show = () => { pct.textContent = `${Math.round(Number(input.value) * 100)}%`; };
    input.oninput = () => {
      st.friendVol[p.clientId] = Number(input.value);
      storeSet(VOL_KEY, st.friendVol);
      applyVoiceVolume(p);
      refreshEchoRefs();
      show();
    };
    show();
    row.append(el('span', 'vol-name', p.name), input, pct);
    box.append(row);
  }
}

async function renderStorage() {
  const used = $('storageUsed');
  if (!window.duocall?.attUsage) { used.textContent = 'Files are kept in memory in the browser version.'; $('btnOpenFiles').classList.add('hidden'); return; }
  const bytes = await window.duocall.attUsage().catch(() => 0);
  used.textContent = `Received files use ${fmtSize(bytes)}`;
}

// Push to talk: hold a key (default Space) to open the mic. Only while DuoCall is in front —
// the system doesn't give apps key releases from other windows without extra permissions.
const keyLabel = (code) => code === 'Space' ? 'Space' : code.replace(/^Key/, '').replace(/^Digit/, '').replace(/^Numpad/, 'Num ')
  .replace(/^Arrow/, '').replace('Backquote', '`').replace('ShiftLeft', 'Left Shift').replace('ShiftRight', 'Right Shift')
  .replace('ControlLeft', 'Left Ctrl').replace('ControlRight', 'Right Ctrl').replace('AltLeft', 'Left Alt').replace('AltRight', 'Right Alt');
st.pttKey = 'Space';
const pttOn = () => $('pttOn').checked && !$('call').classList.contains('hidden');
function setMicLive(on) {
  if (!st.local.mic || st.micOn === on) return;
  st.micOn = on;
  for (const t of st.local.mic.getAudioTracks()) t.enabled = on;
  sendState();
  updateLayout();
}
function showPttKey() { $('pttKey').textContent = keyLabel(st.pttKey); }
let keyPick = null;
function stopKeyPick() {
  if (!keyPick) return;
  document.removeEventListener('keydown', keyPick, true);
  keyPick = null;
  $('pttKey').classList.remove('picking');
  showPttKey();
}
$('pttKey').onclick = () => {
  if (keyPick) return stopKeyPick();
  $('pttKey').textContent = 'Press a key…';
  $('pttKey').classList.add('picking');
  keyPick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.code !== 'Escape') { st.pttKey = e.code; saveSettings(); syncGlobalPtt(); }
    stopKeyPick();
  };
  document.addEventListener('keydown', keyPick, true);
};
$('pttOn').onchange = () => {
  saveSettings();
  syncGlobalPtt();
  if ($('call').classList.contains('hidden')) return;
  if ($('pttOn').checked) setMicLive(false);
  else toast('Push to talk is off. Your mic is muted — press M to unmute.');
  updateLayout();
};
document.addEventListener('keydown', (e) => {
  if (!pttOn() || e.code !== st.pttKey || keyPick || e.target.matches('input, select, textarea')) return;
  e.preventDefault();
  e.stopImmediatePropagation(); // the key may also be a shortcut (M, V, …): talking wins
  if (!e.repeat) setMicLive(true);
}, true);
document.addEventListener('keyup', (e) => { if (pttOn() && e.code === st.pttKey) setMicLive(false); });
window.addEventListener('blur', () => { if (pttOn()) setMicLive(false); });

$('btnSettingsJoin').onclick = openSettings;
$('btnSettingsCall').onclick = openSettings;
$('settingsClose').onclick = closeSettings;
$('settings').addEventListener('click', (e) => { if (e.target === $('settings')) closeSettings(); });
$('btnOpenFiles').onclick = () => window.duocall?.attOpenFolder();
$('btnLicenses').onclick = () => window.duocall?.openLicenses();
if (!window.duocall?.openLicenses) $('btnLicenses').classList.add('hidden');
$('btnRetry').onclick = retryNow;
$('btnReopen').onclick = reopenRoom;

// An invite code pasted into the server box (browser version) goes where it belongs.
for (const f of ['serverUrl']) {
  $(f).addEventListener('input', () => {
    const v = $(f).value.trim();
    if (!/^duo:/i.test(v)) return;
    $(f).value = '';
    $('inviteCode').value = v;
    saveSettings();
    joinError("That was an invite code — it's now in the invite box. Press Join.");
    $('inviteCode').focus();
  });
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
$('callSounds').onchange = () => saveSettings();
$('msgSounds').onchange = () => saveSettings();
// Speaking highlights and connection details only matter on screen: pause them while the
// window is minimized or hidden (the call itself keeps running).
function startCallTimers() {
  stopCallTimers();
  if (document.hidden || $('call').classList.contains('hidden')) return;
  st.statsTimer = setInterval(updateStats, 1000);
  st.levelTimer = setInterval(pollLevels, 250);
}
function stopCallTimers() {
  clearInterval(st.statsTimer);
  clearInterval(st.levelTimer);
  st.statsTimer = st.levelTimer = null;
}
document.addEventListener('visibilitychange', () => (document.hidden ? stopCallTimers() : startCallTimers()));

$('screenVolume').oninput = (e) => {
  for (const p of st.peers.values()) p.dom.screenAudio.volume = Number(e.target.value);
  $('screenVolumePct').textContent = `${Math.round(Number(e.target.value) * 100)}%`;
  refreshEchoRefs();
};
$('shareAudio').onchange = saveSettings;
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
  if (e.key === 'Escape') { closePopovers(); closeSettings(); document.querySelectorAll('.float-pop').forEach((x) => x.classList.add('hidden')); }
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
$('btnSound').onclick = (e) => { e.stopPropagation(); renderFriendVols(); togglePopover('soundMenu', $('btnSound')); };
for (const m of THEME_MODES) {
  const b = el('button', 'mode-' + m, THEME_LABELS[m]);
  b.dataset.mode = m;
  b.onclick = () => setTheme({ mode: m });
  $('modeSeg').append(b);
}
for (const [name, [color]] of Object.entries(ACCENTS)) {
  const b = el('button', 'swatch');
  b.dataset.accent = name;
  b.title = name[0].toUpperCase() + name.slice(1);
  b.style.background = color;
  b.onclick = () => setTheme({ accent: name });
  $('accentRow').append(b);
}
applyTheme();
$('btnThemeJoin').onclick = (e) => { e.stopPropagation(); openFloat('themeMenu', e.currentTarget); };
$('btnThemeCall').onclick = (e) => { e.stopPropagation(); openFloat('themeMenu', e.currentTarget); };
$('btnSecurity').onclick = (e) => { e.stopPropagation(); if (openFloat('secMenu', e.currentTarget)) renderSecurity(); };
for (const id of ['themeMenu', 'secMenu']) $(id).addEventListener('click', (e) => e.stopPropagation());
document.addEventListener('click', () => document.querySelectorAll('.float-pop').forEach((x) => x.classList.add('hidden')));
$('tileLocalCam').onclick = () => { st.selfFocus = st.selfFocus === 'cam' ? null : 'cam'; updateLayout(); };
$('tileLocalScreen').onclick = () => { st.selfFocus = st.selfFocus === 'screen' ? null : 'screen'; updateLayout(); };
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
st.appVersion = isElectron ? null : 'web';
if (window.duocall?.version) window.duocall.version().then((v) => { st.appVersion = v; $('version').textContent = 'version ' + v; $('aboutVersion').textContent = 'DuoCall ' + v; });

loadSettings();
syncQualitySeg();
syncNoiseSeg();
// The experimental Linux VA-API switch is gone: if it was ever turned on, turn it back off
// (main.js reads it before Chromium starts, so it applies from the next start).
window.duocall?.configGet?.().then((cfg) => { if (cfg.hwVideo) window.duocall.configSet({ hwVideo: false }); });
// The app starts rooms itself; connecting to a separate server is for the browser version.
if (isElectron) $('ownServer').classList.add('hidden');
// chat.js (loaded next) wires and loads the chat.
window.__duocall = st; // for debugging from devtools
