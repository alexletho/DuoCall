// Video calls at full quality: the camera is sent at 1080p (when the camera can), with a
// 4 Mbit/s budget, in the best H.264 profile both sides support; voice goes at 64 kbit/s.
const path = require('path');
const L = require('./lib');

L.run(async () => {
  const browser = await L.launchBrowser();
  const A = await L.person(browser, 'Anya'), B = await L.person(browser, 'Borya');
  const room = 'cq' + Date.now();
  await L.joinServer(A, room); await L.joinServer(B, room);
  await L.waitPeers(A, 1); await L.waitPeers(B, 1);
  await A.click('#btnCam');
  await A.waitForTimeout(6000);
  const stats = await B.evaluate(async () => {
    const p = [...window.__duocall.peers.values()][0];
    const all = await p.pc.getStats();
    const codecs = new Map(); all.forEach((r) => { if (r.type === 'codec') codecs.set(r.id, r); });
    let cam = null; (await p.transceiver(1).receiver.getStats()).forEach((r) => { if (r.type === 'inbound-rtp') cam = r; });
    return { h: cam?.frameHeight, w: cam?.frameWidth, fps: cam?.framesPerSecond, bytes: cam?.bytesReceived, t: cam?.timestamp,
      fmtp: codecs.get(cam?.codecId)?.sdpFmtpLine || '', mime: codecs.get(cam?.codecId)?.mimeType };
  });
  await A.waitForTimeout(2000);
  const later = await B.evaluate(async () => {
    const p = [...window.__duocall.peers.values()][0];
    let cam = null; (await p.transceiver(1).receiver.getStats()).forEach((r) => { if (r.type === 'inbound-rtp') cam = r; });
    return { bytes: cam?.bytesReceived, t: cam?.timestamp };
  });
  const mbps = ((later.bytes - stats.bytes) * 8 / (later.t - stats.t) / 1000).toFixed(1);
  L.check('friend receives the camera at 1080p', stats.h === 1080, `${stats.w}×${stats.h} @ ${Math.round(stats.fps)} fps, ${mbps} Mb/s`);
  // the test camera is a simple moving drawing (needs little); check the budget the encoder gets
  const enc = await A.evaluate(async () => {
    const p = [...window.__duocall.peers.values()][0];
    const s = p.transceiver(1).sender;
    let o = null; (await s.getStats()).forEach((r) => { if (r.type === 'outbound-rtp') o = r; });
    return { max: s.getParameters().encodings[0].maxBitrate, target: o?.targetBitrate };
  });
  L.check('camera budget is 4 Mbit/s (was 1.5)', enc.max === 4000000, `cap ${enc.max / 1e6} Mb/s, encoder target ${(enc.target / 1e6).toFixed(1)} Mb/s`);
  L.check('the encoder actually gets more than the old cap', enc.target > 1600000, `${(enc.target / 1e6).toFixed(1)} Mb/s`);
  L.check('H.264 Main or High profile (not Baseline)', /video\/H264/i.test(stats.mime) && /profile-level-id=(4d|64)/i.test(stats.fmtp), stats.fmtp);
  const voice = await A.evaluate(async () => {
    const p = [...window.__duocall.peers.values()][0];
    let o = null; (await p.transceiver(0).sender.getStats()).forEach((r) => { if (r.type === 'outbound-rtp') o = r; });
    return { target: o?.targetBitrate, sdp: /a=fmtp:\d+ [^\r\n]*maxaveragebitrate=64000/.test(p.pc.localDescription.sdp) };
  });
  L.check('voice asks for 64 kbit/s', voice.sdp && voice.target >= 60000, `target ${Math.round((voice.target || 0) / 1000)} kb/s`);
  await B.screenshot({ path: path.join(__dirname, 'out', 'camera-quality.png') });
  await browser.close();
});
