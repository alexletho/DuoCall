'use strict';
// DuoCall renderer: 1:1 WebRTC call (P2P) with mic, camera and screen/window sharing.
//
// Media layout is fixed — the "host" (first in room) creates three transceivers in this order,
// the "guest" reuses them from the offer. Tracks are switched with replaceTrack(), so turning
// camera / screen on and off never needs renegotiation.
const SLOT = { AUDIO: 0, CAM: 1, SCREEN: 2 };

const PRESETS = {
  '720p30':  { w: 1280, h: 720,  fps: 30, kbps: 4000 },
  '720p60':  { w: 1280, h: 720,  fps: 60, kbps: 6000 },
  '1080p30': { w: 1920, h: 1080, fps: 30, kbps: 8000 },
  '1080p60': { w: 1920, h: 1080, fps: 60, kbps: 12000 },
};

const $ = (id) => document.getElementById(id);
const isElectron = !!window.duocall;

const st = {
  ws: null,
  pc: null,
  role: null,            // 'host' | 'guest'
  pendingIce: [],
  settings: null,
  local: { mic: null, cam: null, screen: null },
  micOn: true,
  remote: { mic: false, cam: false, screen: false },
  statsTimer: null,
  prevStats: new Map(),
  leaving: false,
};

// ---------------------------------------------------------------- settings
const FIELDS = ['serverUrl', 'room', 'password', 'turnUrl', 'turnUser', 'turnPass', 'codec'];
function loadSettings() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('duocall') || '{}'); } catch {}
  for (const f of FIELDS) if (saved[f] != null) $(f).value = saved[f];
  if (saved.quality) $('quality').value = saved.quality;
  const q = new URLSearchParams(location.search); // handy for testing: ?server=...&room=...
  if (q.get('server')) $('serverUrl').value = q.get('server');
  if (q.get('room')) $('room').value = q.get('room');
}
function saveSettings() {
  const s = {};
  for (const f of FIELDS) s[f] = $(f).value.trim();
  s.quality = $('quality').value;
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
    : connected ? 'Собеседник в звонке' : 'Соединяемся…';

  $('tileLocalCam').classList.toggle('active', !!st.local.cam);
  $('tileLocalScreen').classList.toggle('active', !!st.local.screen);

  $('btnMic').classList.toggle('on', st.micOn && !!st.local.mic);
  $('btnMic').textContent = !st.local.mic ? 'Нет микрофона' : st.micOn ? 'Микрофон' : 'Микрофон выкл';
  $('btnCam').classList.toggle('on', !!st.local.cam);
  $('btnShare').classList.toggle('live', !!st.local.screen);
  $('btnShare').textContent = st.local.screen ? 'Остановить показ' : 'Показать экран';

  const flags = [];
  if (connected) {
    if (!st.remote.mic) flags.push('🔇 у собеседника выключен микрофон');
    if (st.remote.screen) flags.push('🖥 собеседник показывает экран');
  }
  $('remoteFlags').textContent = flags.join(' · ');
}

// ---------------------------------------------------------------- signaling
function send(msg) {
  if (st.ws && st.ws.readyState === WebSocket.OPEN) st.ws.send(JSON.stringify(msg));
}

function connectSignaling() {
  return new Promise((resolve, reject) => {
    let opened = false;
    const ws = new WebSocket(normalizeWsUrl(st.settings.serverUrl));
    st.ws = ws;
    ws.onopen = () => {
      opened = true;
      send({ type: 'join', room: st.settings.room, password: st.settings.password });
      resolve();
    };
    ws.onerror = () => { if (!opened) reject(new Error('Не удалось подключиться к серверу')); };
    ws.onclose = () => {
      if (st.ws !== ws || st.leaving) return;
      if (!opened) return;
      setStatus('Соединение с сервером потеряно', 'bad');
      // An established P2P call keeps working without the server; only new negotiation needs it.
    };
    ws.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      onSignal(msg).catch((err) => console.error('signal error', msg.type, err));
    };
  });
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
      await st.pc.setRemoteDescription(msg.sdp);
      await flushIce();
      await applySenderParams();
      break;

    case 'ice':
      if (!st.pc) return;
      if (st.pc.remoteDescription) await st.pc.addIceCandidate(msg.candidate).catch(() => {});
      else st.pendingIce.push(msg.candidate);
      break;

    case 'state':
      st.remote = { mic: !!msg.mic, cam: !!msg.cam, screen: !!msg.screen };
      updateLayout();
      break;

    case 'error': {
      const text = {
        'room-full': 'В комнате уже двое',
        'bad-password': 'Неверный пароль сервера',
        'no-room': 'Не указана комната',
      }[msg.error] || msg.error;
      await leave();
      $('joinError').textContent = text;
      break;
    }
  }
}

function sendState() {
  send({ type: 'state', mic: !!st.local.mic && st.micOn, cam: !!st.local.cam, screen: !!st.local.screen });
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
  };

  pc.onconnectionstatechange = () => {
    if (pc !== st.pc) return;
    const s = pc.connectionState;
    if (s === 'connected') { setStatus('В звонке', 'ok'); sendState(); applySenderParams(); }
    else if (s === 'connecting') setStatus('Соединяемся…', 'warn');
    else if (s === 'disconnected') setStatus('Связь прерывается…', 'warn');
    else if (s === 'failed') setStatus('Не удалось соединиться напрямую (нужен TURN?)', 'bad');
    updateLayout();
  };

  if (st.role === 'host') {
    pc.addTransceiver('audio', { direction: 'sendrecv' });
    pc.addTransceiver('video', { direction: 'sendrecv' });
    pc.addTransceiver('video', { direction: 'sendrecv' });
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
  st.pc = null;
  st.pendingIce = [];
  st.remote = { mic: false, cam: false, screen: false };
  for (const id of ['remoteAudio', 'remoteCam', 'remoteScreen']) $(id).srcObject = null;
}

function transceiver(slot) {
  return st.pc ? st.pc.getTransceivers()[slot] : null;
}

function attachLocalTracks() {
  const t = st.pc.getTransceivers();
  const mic = st.local.mic && st.local.mic.getAudioTracks()[0];
  const cam = st.local.cam && st.local.cam.getVideoTracks()[0];
  const scr = st.local.screen && st.local.screen.getVideoTracks()[0];
  t[SLOT.AUDIO]?.sender.replaceTrack(mic || null);
  t[SLOT.CAM]?.sender.replaceTrack(cam || null);
  t[SLOT.SCREEN]?.sender.replaceTrack(scr || null);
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

async function makeOffer() {
  const pc = st.pc;
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  send({ type: 'offer', sdp: pc.localDescription });
}

async function handleOffer(sdp) {
  const pc = st.pc;
  await pc.setRemoteDescription(sdp);
  for (const t of pc.getTransceivers()) t.direction = 'sendrecv';
  attachLocalTracks();
  applyCodecPreference();
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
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
  const cam = transceiver(SLOT.CAM);
  try {
    const params = cam.sender.getParameters();
    if (params.encodings && params.encodings.length) {
      params.encodings[0].maxBitrate = 1500 * 1000;
      await cam.sender.setParameters(params);
    }
  } catch {}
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

async function startShare() {
  if (isElectron) {
    const id = await pickSource();
    if (!id) return;
    await window.duocall.selectSource(id);
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: screenConstraints(), audio: false });
  } catch (e) {
    if (e.name !== 'NotAllowedError' && e.name !== 'AbortError') alert('Не удалось захватить экран: ' + e.message);
    return;
  }
  const track = stream.getVideoTracks()[0];
  await tuneScreenTrack(track);
  track.addEventListener('ended', () => stopShare());
  st.local.screen = stream;
  $('localScreen').srcObject = stream;
  await transceiver(SLOT.SCREEN)?.sender.replaceTrack(track);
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
async function join(e) {
  e.preventDefault();
  $('joinError').textContent = '';
  st.settings = saveSettings();
  st.leaving = false;
  st.micOn = true;
  showScreen('call');
  setStatus('Подключение к серверу…', 'warn');
  await startMic();
  updateLayout();
  try {
    await connectSignaling();
  } catch (err) {
    await leave();
    $('joinError').textContent = err.message;
    return;
  }
  st.statsTimer = setInterval(updateStats, 1000);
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
  showScreen('join');
}

// ---------------------------------------------------------------- wiring
$('joinForm').addEventListener('submit', join);
$('btnMic').onclick = toggleMic;
$('btnCam').onclick = toggleCam;
$('btnShare').onclick = () => (st.local.screen ? stopShare() : startShare());
$('quality').onchange = onQualityChange;
$('btnLeave').onclick = leave;
$('btnStats').onclick = () => { $('stats').classList.toggle('hidden'); updateStats(); };
$('volume').oninput = (e) => { $('remoteAudio').volume = Number(e.target.value); };
for (const id of ['remoteScreen', 'remoteCam']) {
  $(id).addEventListener('dblclick', (e) => {
    if (document.fullscreenElement) document.exitFullscreen();
    else e.currentTarget.requestFullscreen().catch(() => {});
  });
}
document.addEventListener('keydown', (e) => {
  if ($('call').classList.contains('hidden') || e.target.matches('input, select')) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === 'm' || k === 'ь') toggleMic();
  else if (k === 'v' || k === 'м') toggleCam();
  else if (k === 's' || k === 'ы') $('btnShare').click();
  else if (k === 'i' || k === 'ш') $('btnStats').click();
});

loadSettings();
window.__duocall = st; // for debugging from devtools
