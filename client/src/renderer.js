'use strict';
// DuoCall renderer: 1:1 WebRTC call (P2P) with mic, camera and screen/window sharing.
//
// Media layout is fixed — the "host" (first in room) creates four transceivers in this order,
// the "guest" reuses them from the offer. Tracks are switched with replaceTrack(), so turning
// camera / screen on and off never needs renegotiation. Chat runs over a pre-negotiated DataChannel.
const SLOT = { AUDIO: 0, CAM: 1, SCREEN: 2, SCREEN_AUDIO: 3 };

const PRESETS = {
  '720p30':  { w: 1280, h: 720,  fps: 30, kbps: 4000 },
  '720p60':  { w: 1280, h: 720,  fps: 60, kbps: 6000 },
  '1080p30': { w: 1920, h: 1080, fps: 30, kbps: 8000 },
  '1080p60': { w: 1920, h: 1080, fps: 60, kbps: 12000 },
};

const $ = (id) => document.getElementById(id);
function emptyRemote() {
  return { name: '', mic: false, cam: false, screen: false, screenAudio: false };
}
const remoteName = () => st.remote.name || 'Собеседник';
const isElectron = !!window.duocall;

const st = {
  ws: null,
  pc: null,
  role: null,            // 'host' | 'guest'
  pendingIce: [],
  settings: null,
  local: { mic: null, cam: null, screen: null },
  micOn: true,
  remote: emptyRemote(),
  dc: null,              // chat DataChannel
  chat: [],
  unread: 0,
  statsTimer: null,
  prevStats: new Map(),
  leaving: false,
  hosting: null,         // room info when this app runs the server
  invite: null,
};

// ---------------------------------------------------------------- settings
const FIELDS = ['username', 'serverUrl', 'room', 'password', 'turnUrl', 'turnUser', 'turnPass', 'codec'];
function loadSettings() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('duocall') || '{}'); } catch {}
  for (const f of FIELDS) if (saved[f] != null) $(f).value = saved[f];
  if (saved.quality) $('quality').value = saved.quality;
  if (saved.shareAudio != null) $('shareAudio').checked = saved.shareAudio;
  if (saved.screenAec != null) $('screenAec').checked = saved.screenAec;
  const q = new URLSearchParams(location.search); // handy for testing: ?server=...&room=...
  if (q.get('server')) $('serverUrl').value = q.get('server');
  if (q.get('room')) $('room').value = q.get('room');
  if (q.get('code')) $('inviteCode').value = q.get('code');
}
function saveSettings() {
  const s = {};
  for (const f of FIELDS) s[f] = $(f).value.trim();
  s.quality = $('quality').value;
  s.shareAudio = $('shareAudio').checked;
  s.screenAec = $('screenAec').checked;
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

// ---------------------------------------------------------------- UI helpers
function setStatus(text, level = '') {
  const el = $('status');
  el.textContent = text;
  el.className = 'status ' + level;
}

function showScreen(name) {
  $('join').classList.toggle('hidden', name !== 'join');
  $('call').classList.toggle('hidden', name !== 'call');
}

function place(video, parent) {
  if (video.parentElement !== parent) {
    parent.prepend(video);
    video.play().catch(() => {});
  }
}

function updateLayout() {
  const stage = $('stage');
  const rScreen = $('remoteScreen');
  const rCam = $('remoteCam');
  const connected = st.pc && st.pc.connectionState === 'connected';
  const showScreenRemote = connected && st.remote.screen;
  const showCamRemote = connected && st.remote.cam;

  rScreen.classList.toggle('active', showScreenRemote);
  if (showScreenRemote && showCamRemote) {
    place(rCam, $('tileRemoteCam'));
    $('tileRemoteCam').classList.add('active');
  } else {
    place(rCam, stage);
    $('tileRemoteCam').classList.remove('active');
  }
  rCam.classList.toggle('active', showCamRemote);

  $('placeholder').classList.toggle('hidden', showScreenRemote || showCamRemote);
  $('placeholderText').textContent = !st.pc ? 'Ждём собеседника…'
    : connected ? `${remoteName()} в звонке` : 'Соединяемся…';
  $('avatar').textContent = connected && st.remote.name ? st.remote.name.trim()[0].toUpperCase() : '?';
  $('remoteCamLabel').textContent = remoteName();
  $('btnFull').classList.toggle('hidden', !(showScreenRemote || showCamRemote));
  $('screenVolumeWrap').classList.toggle('hidden', !(connected && st.remote.screen && st.remote.screenAudio));

  $('tileLocalCam').classList.toggle('active', !!st.local.cam);
  $('tileLocalScreen').classList.toggle('active', !!st.local.screen);

  $('btnMic').classList.toggle('on', st.micOn && !!st.local.mic);
  $('btnMic').textContent = !st.local.mic ? 'Нет микрофона' : st.micOn ? 'Микрофон' : 'Микрофон выкл';
  $('btnCam').classList.toggle('on', !!st.local.cam);
  $('btnShare').classList.toggle('live', !!st.local.screen);
  $('btnShare').textContent = st.local.screen ? 'Остановить показ' : 'Показать экран';
  $('chatInput').disabled = !(st.dc && st.dc.readyState === 'open');
  $('chatInput').placeholder = $('chatInput').disabled ? 'Чат заработает, когда собеседник подключится' : 'Сообщение… (Enter — отправить)';
  $('chatBadge').textContent = st.unread > 99 ? '99+' : String(st.unread);
  $('chatBadge').classList.toggle('hidden', !st.unread);

  const flags = [];
  if (connected) {
    if (!st.remote.mic) flags.push(`🔇 ${remoteName()}: микрофон выключен`);
    if (st.remote.screen) flags.push(`🖥 ${remoteName()} показывает экран${st.remote.screenAudio ? ' со звуком' : ''}`);
  }
  $('remoteFlags').textContent = flags.join(' · ');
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
        send({ type: 'join', room, password });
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
    if (st.hosting) return setStatus('Сервер комнаты остановлен', 'bad');
    closePeer();
    setStatus('Комната закрыта — создатель вышел или пропала связь', 'bad');
    updateLayout();
  };
  ws.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    onSignal(msg).catch((err) => console.error('signal error', msg.type, err));
  };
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
  return parts[0] + `. Через интернет — только если у обоих Tailscale (роутер не открыл порт: ${info.upnp.reason}).`;
}

async function onSignal(msg) {
  switch (msg.type) {
    case 'joined':
      if (msg.peers > 0) {
        st.role = 'guest';
        setStatus('Соединяемся с собеседником…', 'warn');
        createPeer();
      } else {
        st.role = 'host';
        setStatus('В комнате. Ждём собеседника…', 'warn');
      }
      updateLayout();
      break;

    case 'peer-joined':
      st.role = 'host';
      closePeer();
      setStatus('Собеседник зашёл, соединяемся…', 'warn');
      createPeer();
      await makeOffer();
      break;

    case 'peer-left':
      closePeer();
      st.role = 'host';
      setStatus('Собеседник вышел. Ждём…', 'warn');
      updateLayout();
      break;

    case 'offer':
      if (!st.pc) createPeer();
      await handleOffer(msg.sdp);
      break;

    case 'answer':
      if (!st.pc) return;
      await st.pc.setRemoteDescription(tuneScreenAudioSdp(msg.sdp));
      await flushIce();
      await applySenderParams();
      break;

    case 'ice':
      if (!st.pc) return;
      if (st.pc.remoteDescription) await st.pc.addIceCandidate(msg.candidate).catch(() => {});
      else st.pendingIce.push(msg.candidate);
      break;

    case 'state':
      st.remote = {
        name: String(msg.name || '').slice(0, 32),
        mic: !!msg.mic, cam: !!msg.cam, screen: !!msg.screen, screenAudio: !!msg.screenAudio,
      };
      if (st.pc?.connectionState === 'connected') setStatus(`В звонке с ${remoteName()}`, 'ok');
      updateLayout();
      break;

    case 'error': {
      const text = {
        'room-full': 'В комнате уже двое',
        'bad-password': 'Неверный пароль сервера',
        'no-room': 'Не указана комната',
      }[msg.error] || msg.error;
      await leave();
      joinError(text);
      break;
    }
  }
}

function sendState() {
  send({
    type: 'state',
    name: st.settings?.username || '',
    mic: !!st.local.mic && st.micOn,
    cam: !!st.local.cam,
    screen: !!st.local.screen,
    screenAudio: !!st.local.screen?.getAudioTracks().length,
  });
}

// ---------------------------------------------------------------- peer connection
function createPeer() {
  const pc = new RTCPeerConnection({ iceServers: iceServers(), bundlePolicy: 'max-bundle' });
  st.pc = pc;
  st.pendingIce = [];
  st.prevStats.clear();

  pc.onicecandidate = (e) => { if (e.candidate) send({ type: 'ice', candidate: e.candidate }); };

  pc.ontrack = (e) => {
    const slot = pc.getTransceivers().indexOf(e.transceiver);
    const stream = new MediaStream([e.track]);
    if (slot === SLOT.AUDIO) $('remoteAudio').srcObject = stream;
    else if (slot === SLOT.CAM) $('remoteCam').srcObject = stream;
    else if (slot === SLOT.SCREEN) $('remoteScreen').srcObject = stream;
    else if (slot === SLOT.SCREEN_AUDIO) $('remoteScreenAudio').srcObject = stream;
  };

  setupChatChannel(pc);

  pc.onconnectionstatechange = () => {
    if (pc !== st.pc) return;
    const s = pc.connectionState;
    if (s === 'connected') { setStatus(`В звонке с ${remoteName()}`, 'ok'); sendState(); applySenderParams(); }
    else if (s === 'connecting') setStatus('Соединяемся…', 'warn');
    else if (s === 'disconnected') setStatus('Связь прерывается…', 'warn');
    else if (s === 'failed') setStatus('Не удалось соединиться напрямую (нужен TURN?)', 'bad');
    updateLayout();
  };

  if (st.role === 'host') {
    pc.addTransceiver('audio', { direction: 'sendrecv' });
    pc.addTransceiver('video', { direction: 'sendrecv' });
    pc.addTransceiver('video', { direction: 'sendrecv' });
    pc.addTransceiver('audio', { direction: 'sendrecv' }); // screen / system audio
    attachLocalTracks();
    applyCodecPreference();
  }
  return pc;
}

function closePeer() {
  if (st.pc) {
    st.pc.onconnectionstatechange = null;
    st.pc.close();
  }
  if (st.dc) { st.dc.onclose = null; st.dc.close(); }
  st.dc = null;
  st.pc = null;
  st.pendingIce = [];
  st.remote = emptyRemote();
  for (const id of ['remoteAudio', 'remoteCam', 'remoteScreen', 'remoteScreenAudio']) $(id).srcObject = null;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}

function transceiver(slot) {
  return st.pc ? st.pc.getTransceivers()[slot] : null;
}

function attachLocalTracks() {
  const t = st.pc.getTransceivers();
  const mic = st.local.mic && st.local.mic.getAudioTracks()[0];
  const cam = st.local.cam && st.local.cam.getVideoTracks()[0];
  const scr = st.local.screen && st.local.screen.getVideoTracks()[0];
  const scrAudio = st.local.screen && st.local.screen.getAudioTracks()[0];
  t[SLOT.AUDIO]?.sender.replaceTrack(mic || null);
  t[SLOT.CAM]?.sender.replaceTrack(cam || null);
  t[SLOT.SCREEN]?.sender.replaceTrack(scr || null);
  t[SLOT.SCREEN_AUDIO]?.sender.replaceTrack(scrAudio || null);
}

function applyCodecPreference() {
  const pref = st.settings.codec;
  if (!pref || pref === 'auto' || !RTCRtpReceiver.getCapabilities) return;
  const caps = RTCRtpReceiver.getCapabilities('video');
  if (!caps) return;
  const first = caps.codecs.filter((c) => c.mimeType.toLowerCase() === pref.toLowerCase());
  if (!first.length) { console.warn('codec not supported', pref); return; }
  const rest = caps.codecs.filter((c) => c.mimeType.toLowerCase() !== pref.toLowerCase());
  for (const slot of [SLOT.CAM, SLOT.SCREEN]) {
    try { transceiver(slot).setCodecPreferences([...first, ...rest]); } catch (e) { console.warn(e); }
  }
}

// Our own description must also say stereo=1, otherwise the decoder downmixes to mono.
async function setLocal(desc) {
  try {
    await st.pc.setLocalDescription(tuneScreenAudioSdp(desc));
  } catch (e) {
    console.warn('stereo SDP rejected, using default', e);
    await st.pc.setLocalDescription(desc);
  }
}

async function makeOffer() {
  const pc = st.pc;
  const offer = await pc.createOffer();
  await setLocal(offer);
  send({ type: 'offer', sdp: pc.localDescription });
}

// Screen audio is music/games, not voice: ask the other side to send it as stereo Opus with a
// high bitrate. We edit the *remote* description (what the peer says it can receive), which
// makes our encoder send stereo; the peer does the same on its side.
function tuneScreenAudioSdp(desc) {
  let audioIdx = 0;
  const sdp = desc.sdp.split(/(?=^m=)/m).map((sec) => {
    if (!sec.startsWith('m=audio') || audioIdx++ !== 1) return sec;
    const pt = /a=rtpmap:(\d+) opus\/48000/i.exec(sec)?.[1];
    if (!pt) return sec;
    return sec.replace(new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`), (_m, params) => {
      const kept = params.split(';').filter((p) => p && !/^(stereo|sprop-stereo|maxaveragebitrate|usedtx)=/.test(p));
      return `a=fmtp:${pt} ` + [...kept, 'stereo=1', 'sprop-stereo=1', 'maxaveragebitrate=160000', 'usedtx=0'].join(';');
    });
  }).join('');
  return { type: desc.type, sdp };
}

async function handleOffer(sdp) {
  const pc = st.pc;
  await pc.setRemoteDescription(tuneScreenAudioSdp(sdp));
  for (const t of pc.getTransceivers()) t.direction = 'sendrecv';
  attachLocalTracks();
  applyCodecPreference();
  const answer = await pc.createAnswer();
  await setLocal(answer);
  send({ type: 'answer', sdp: pc.localDescription });
  await flushIce();
}

async function flushIce() {
  const list = st.pendingIce;
  st.pendingIce = [];
  for (const c of list) await st.pc.addIceCandidate(c).catch(() => {});
}

// Bitrate / framerate caps for the screen sender — without these WebRTC keeps 1080p60 blurry.
let paramsChain = Promise.resolve();
function applySenderParams() {
  // Serialize: overlapping get/setParameters calls invalidate each other's transaction.
  paramsChain = paramsChain.then(doApplySenderParams, doApplySenderParams);
  return paramsChain;
}

async function doApplySenderParams() {
  const t = transceiver(SLOT.SCREEN);
  if (!t || !st.pc.remoteDescription) return;
  const p = PRESETS[$('quality').value];
  try {
    const params = t.sender.getParameters();
    if (!params.encodings || !params.encodings.length) return;
    const enc = params.encodings[0];
    enc.maxBitrate = p.kbps * 1000;
    enc.maxFramerate = p.fps;
    enc.scaleResolutionDownBy = 1;
    enc.priority = 'high';
    enc.networkPriority = 'high';
    params.degradationPreference = p.fps >= 60 ? 'maintain-framerate' : 'maintain-resolution';
    await t.sender.setParameters(params);
  } catch (e) {
    console.warn('setParameters failed', e);
  }
  const caps = [[SLOT.CAM, 1500 * 1000], [SLOT.SCREEN_AUDIO, 160 * 1000]];
  for (const [slot, bitrate] of caps) {
    const tr = transceiver(slot);
    if (!tr) continue;
    try {
      const params = tr.sender.getParameters();
      if (params.encodings && params.encodings.length) {
        params.encodings[0].maxBitrate = bitrate;
        await tr.sender.setParameters(params);
      }
    } catch {}
  }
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
    await transceiver(SLOT.CAM)?.sender.replaceTrack(null);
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
    await transceiver(SLOT.CAM)?.sender.replaceTrack(st.local.cam.getVideoTracks()[0]);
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
// the other person's voice — so they would hear themselves. restrictOwnAudio is meant to fix
// that but isn't supported on Linux; echo cancellation removes it (measured ~55 dB) and keeps
// music in stereo, at the cost of slight ducking while the other person talks.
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
  await transceiver(SLOT.SCREEN)?.sender.replaceTrack(track);
  await transceiver(SLOT.SCREEN_AUDIO)?.sender.replaceTrack(stream.getAudioTracks()[0] || null);
  await applySenderParams();
  sendState();
  updateLayout();
}

async function stopShare() {
  if (!st.local.screen) return;
  st.local.screen.getTracks().forEach((t) => t.stop());
  st.local.screen = null;
  $('localScreen').srcObject = null;
  await transceiver(SLOT.SCREEN)?.sender.replaceTrack(null);
  await transceiver(SLOT.SCREEN_AUDIO)?.sender.replaceTrack(null);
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
    if (!sources.length) return resolve(null);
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
        const b = document.createElement('button');
        b.className = 'source';
        const img = document.createElement(s.thumbnail ? 'img' : 'div');
        if (s.thumbnail) img.src = s.thumbnail; else img.className = 'noimg';
        const label = document.createElement('span');
        label.textContent = s.name;
        b.append(img, label);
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

// ---------------------------------------------------------------- chat
function setupChatChannel(pc) {
  // negotiated + fixed id: both sides create it themselves, no extra signaling needed.
  const dc = pc.createDataChannel('chat', { negotiated: true, id: 0, ordered: true });
  st.dc = dc;
  dc.onopen = () => updateLayout();
  dc.onclose = () => updateLayout();
  dc.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === 'chat' && typeof m.text === 'string') addChatMessage('remote', m.text.slice(0, 4000));
  };
}

function sendChat() {
  const input = $('chatInput');
  const text = input.value.trim();
  if (!text || !st.dc || st.dc.readyState !== 'open') return;
  st.dc.send(JSON.stringify({ type: 'chat', text }));
  addChatMessage('me', text);
  input.value = '';
  autosizeChatInput();
}

const URL_RE = /(https?:\/\/[^\s<>"']+)/g;
function renderText(el, text) {
  for (const part of text.split(URL_RE)) {
    if (/^https?:\/\//.test(part)) {
      const a = document.createElement('a');
      a.href = part;
      a.textContent = part;
      a.target = '_blank';
      a.rel = 'noreferrer';
      el.append(a);
    } else if (part) {
      el.append(part);
    }
  }
}

function addChatMessage(from, text) {
  const msg = { from, text, ts: new Date() };
  st.chat.push(msg);
  const list = $('chatList');
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  const el = document.createElement('div');
  el.className = 'msg ' + from;
  const head = document.createElement('div');
  head.className = 'msg-head';
  head.textContent = (from === 'me' ? 'Вы' : remoteName()) + ' · ' +
    msg.ts.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const body = document.createElement('div');
  body.className = 'msg-body';
  renderText(body, text);
  el.append(head, body);
  $('chatEmpty').classList.add('hidden');
  list.append(el);
  if (atBottom || from === 'me') list.scrollTop = list.scrollHeight;

  if (from === 'remote') {
    const chatVisible = !$('chat').classList.contains('hidden') && !document.fullscreenElement;
    if (!chatVisible) st.unread++;
    if (!chatVisible || !document.hasFocus()) beep();
    if (document.fullscreenElement) toast(`${remoteName()}: ${text}`);
    if (!document.hasFocus() && 'Notification' in window) {
      try { new Notification(remoteName(), { body: text.slice(0, 200), silent: true }); } catch {}
    }
    updateLayout();
  }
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
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text.length > 160 ? text.slice(0, 160) + '…' : text;
  $('toasts').append(el);
  setTimeout(() => el.classList.add('out'), 4500);
  setTimeout(() => el.remove(), 5000);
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

async function updateStats() {
  const el = $('stats');
  if (!st.pc || el.classList.contains('hidden')) return;
  const lines = [];
  const scr = transceiver(SLOT.SCREEN);
  const cam = transceiver(SLOT.CAM);
  const all = await st.pc.getStats();
  const codecs = new Map();
  let pair = null;
  all.forEach((r) => {
    if (r.type === 'codec') codecs.set(r.id, r.mimeType);
    if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r;
  });
  const pick = async (getter, type, key) => {
    let found = null;
    (await getter.getStats()).forEach((r) => { if (r.type === type) found = r; });
    const prev = st.prevStats.get(key);
    if (found) st.prevStats.set(key, found);
    return [found, prev];
  };
  if (scr) {
    lines.push(fmtRtp(...(await pick(scr.receiver, 'inbound-rtp', 'in-scr')), codecs, 'Экран ←'));
    if (st.local.screen) lines.push(fmtRtp(...(await pick(scr.sender, 'outbound-rtp', 'out-scr')), codecs, 'Экран →'));
  }
  if (cam && st.remote.cam) lines.push(fmtRtp(...(await pick(cam.receiver, 'inbound-rtp', 'in-cam')), codecs, 'Камера ←'));
  const sa = transceiver(SLOT.SCREEN_AUDIO);
  const fmtAudio = (r, prev, label) => {
    if (!r) return null;
    const dt = prev ? (r.timestamp - prev.timestamp) / 1000 : 0;
    const bytes = r.bytesReceived ?? r.bytesSent ?? 0;
    const prevBytes = prev ? (prev.bytesReceived ?? prev.bytesSent ?? 0) : 0;
    const kbps = dt > 0 ? Math.round((bytes - prevBytes) * 8 / dt / 1000) : '…';
    return `${label}: ${kbps} кбит/с`;
  };
  if (sa && st.remote.screenAudio) lines.push(fmtAudio(...(await pick(sa.receiver, 'inbound-rtp', 'in-sa')), 'Звук экрана ←'));
  if (sa && st.local.screen?.getAudioTracks().length) lines.push(fmtAudio(...(await pick(sa.sender, 'outbound-rtp', 'out-sa')), 'Звук экрана →'));
  if (pair) {
    const local = all.get(pair.localCandidateId);
    const remote = all.get(pair.remoteCandidateId);
    const relay = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
    const rtt = pair.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) + ' мс' : '—';
    const bwe = pair.availableOutgoingBitrate ? (pair.availableOutgoingBitrate / 1e6).toFixed(1) + ' Мбит/с' : '—';
    lines.push(`Пинг: ${rtt} · канал: ${relay ? 'через TURN' : 'напрямую (P2P)'} · оценка отдачи: ${bwe}`);
  }
  el.textContent = lines.join('\n');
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
  await startMic();
  updateLayout();
  try {
    await connectSignaling(urls, room, password);
  } catch (err) {
    await leave();
    joinError(err.message);
    return;
  }
  st.statsTimer = setInterval(updateStats, 1000);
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
  closePeer();
  for (const k of ['mic', 'cam', 'screen']) {
    st.local[k]?.getTracks().forEach((t) => t.stop());
    st.local[k] = null;
  }
  $('localCam').srcObject = null;
  $('localScreen').srcObject = null;
  clearInterval(st.statsTimer);
  if (st.hosting && window.duocall) await window.duocall.hostStop().catch(() => {});
  st.hosting = null;
  st.invite = null;
  st.chat = [];
  st.unread = 0;
  $('chatList').querySelectorAll('.msg').forEach((m) => m.remove());
  $('chatEmpty').classList.remove('hidden');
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
$('volume').oninput = (e) => { $('remoteAudio').volume = Number(e.target.value); };
$('screenVolume').oninput = (e) => { $('remoteScreenAudio').volume = Number(e.target.value); };
$('shareAudio').onchange = saveSettings;
$('btnChat').onclick = () => toggleChat();
$('btnChatClose').onclick = () => toggleChat(false);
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
window.__duocall = st; // for debugging from devtools
