'use strict';
// Main-thread half of the echo remover (see echo-worklet.js): builds the Web Audio graph
// capture + reference -> worklet -> MediaStream track, and estimates the playback->loopback
// delay with GCC-PHAT on 8 kHz copies streamed out of the worklet.

const ECHO_RATE = 8000;          // analysis sample rate
const ECHO_WIN = 16384;          // analysis window (~2 s)
const ECHO_FFT = 32768;          // zero-padded FFT size (no circular wrap for lags < 2 s)
const ECHO_MAX_LAG = 4000;       // search up to 500 ms
const ECHO_CONFIDENCE = 7;       // peak / mean |corr| needed to trust a delay

class FFT {
  constructor(n) {
    this.n = n;
    this.rev = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / n);
      this.sin[i] = Math.sin((2 * Math.PI * i) / n);
    }
  }

  // In-place complex FFT; inverse=true gives the unscaled inverse transform.
  run(re, im, inverse = false) {
    const n = this.n;
    const rev = this.rev;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    const sign = inverse ? 1 : -1;
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let start = 0; start < n; start += size) {
        for (let k = 0; k < half; k++) {
          const wr = this.cos[k * step];
          const wi = sign * this.sin[k * step];
          const a = start + k;
          const b = a + half;
          const xr = re[b] * wr - im[b] * wi;
          const xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
        }
      }
    }
  }
}

class EchoRemoverGraph {
  // onNoEcho: called once if, after ~20 s of conversation, the call was never found in the
  // captured sound (e.g. the OS already excludes DuoCall) — the caller can then drop the graph.
  static async create(captureTrack, { enabled = true, onStat, onNoEcho, sinkId = '' } = {}) {
    const g = new EchoRemoverGraph();
    const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    if (sinkId) ctx.setSinkId?.(sinkId).catch(() => {}); // play through the speakers chosen in Settings
    g.ctx = ctx;
    await ctx.audioWorklet.addModule('echo-worklet.js');
    const node = new AudioWorkletNode(ctx, 'echo-remover', {
      numberOfInputs: 2,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
    });
    g.node = node;
    ctx.createMediaStreamSource(new MediaStream([captureTrack])).connect(node, 0, 0);
    g.refMix = ctx.createGain();
    g.refMix.connect(node, 0, 1);
    const dest = ctx.createMediaStreamDestination();
    dest.channelCount = 2;
    node.connect(dest);
    g.track = dest.stream.getAudioTracks()[0];
    g.refs = new Map(); // key -> { stream, src, gain }
    g.onStat = onStat;
    g.onNoEcho = onNoEcho;
    g.talkWindows = 0;
    g.fft = new FFT(ECHO_FFT);
    g.bufRef = new Float32Array(ECHO_WIN);
    g.bufCap = new Float32Array(ECHO_WIN);
    g.filled = 0;
    g.sinceEstimate = 0;
    g.candidate = null;
    g.delay = null;
    node.port.onmessage = (e) => {
      if (e.data.ref) g.push(e.data.ref, e.data.cap);
      else if (e.data.stat) g.onStat?.({ ...e.data.stat, delayMs: g.delay != null ? Math.round(g.delay / 48) : null });
    };
    g.setEnabled(enabled);
    if (ctx.state !== 'running') await ctx.resume().catch(() => {});
    return g;
  }

  setEnabled(on) {
    this.node.port.postMessage({ enabled: !!on });
  }

  // Everything DuoCall plays: [{ key, stream, volume }]. Diffed, so cheap to call often.
  // While the remover runs, these streams are *played through this graph* (the <audio>
  // elements are muted by the caller): the reference is then exactly what reaches the
  // speakers, instead of a copy that drifts by fractions of a millisecond.
  setRefs(list) {
    const seen = new Set();
    for (const { key, stream, volume } of list) {
      if (!stream || !stream.getAudioTracks().length) continue;
      seen.add(key);
      let r = this.refs.get(key);
      if (r && r.stream !== stream) {
        r.src.disconnect();
        this.refs.delete(key);
        r = null;
      }
      if (!r) {
        const src = this.ctx.createMediaStreamSource(stream);
        const gain = this.ctx.createGain();
        src.connect(gain);
        gain.connect(this.refMix);
        gain.connect(this.ctx.destination);
        r = { stream, src, gain };
        this.refs.set(key, r);
      }
      r.gain.gain.value = volume;
    }
    for (const [key, r] of this.refs) {
      if (!seen.has(key)) {
        r.src.disconnect();
        r.gain.disconnect();
        this.refs.delete(key);
      }
    }
  }

  push(ref, cap) {
    const n = ref.length;
    this.bufRef.copyWithin(0, n);
    this.bufCap.copyWithin(0, n);
    this.bufRef.set(ref, ECHO_WIN - n);
    this.bufCap.set(cap, ECHO_WIN - n);
    this.filled = Math.min(ECHO_WIN, this.filled + n);
    this.sinceEstimate += n;
    if (this.filled === ECHO_WIN && this.sinceEstimate >= ECHO_RATE) {
      this.sinceEstimate = 0;
      this.estimate();
    }
  }

  estimate() {
    let refEnergy = 0;
    for (let i = 0; i < ECHO_WIN; i++) refEnergy += this.bufRef[i] * this.bufRef[i];
    if (refEnergy / ECHO_WIN < 1e-6) return; // nobody talked — nothing to learn from
    this.talkWindows++;
    if (this.delay == null && this.candidate == null && this.talkWindows === 20) this.onNoEcho?.();

    const M = ECHO_FFT;
    const cr = new Float64Array(M), ci = new Float64Array(M);
    const rr = new Float64Array(M), ri = new Float64Array(M);
    for (let i = 0; i < ECHO_WIN; i++) { cr[i] = this.bufCap[i]; rr[i] = this.bufRef[i]; }
    this.fft.run(cr, ci);
    this.fft.run(rr, ri);
    // cross-spectrum with PHAT weighting, limited to the voice band (150 Hz – 3.8 kHz)
    const lo = Math.floor((150 / ECHO_RATE) * M);
    const hi = Math.floor((3800 / ECHO_RATE) * M);
    for (let k = 0; k < M; k++) {
      const kk = k <= M / 2 ? k : M - k;
      if (kk < lo || kk > hi) { cr[k] = 0; ci[k] = 0; continue; }
      const re = cr[k] * rr[k] + ci[k] * ri[k];
      const im = ci[k] * rr[k] - cr[k] * ri[k];
      const mag = Math.hypot(re, im) + 1e-12;
      cr[k] = re / mag; ci[k] = im / mag;
    }
    this.fft.run(cr, ci, true);

    let best = 0, bestLag = 0, sum = 0;
    for (let lag = 0; lag <= ECHO_MAX_LAG; lag++) {
      const v = cr[lag];
      sum += Math.abs(v);
      if (v > best) { best = v; bestLag = lag; }
    }
    const confidence = best / (sum / (ECHO_MAX_LAG + 1) + 1e-12);
    if (confidence < ECHO_CONFIDENCE) return;

    // sub-sample refinement (parabola through the peak)
    let frac = 0;
    if (bestLag > 0 && bestLag < ECHO_MAX_LAG) {
      const a = cr[bestLag - 1], b = cr[bestLag], c = cr[bestLag + 1];
      const den = a - 2 * b + c;
      if (den < 0) frac = Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den));
    }
    const delay48 = Math.round((bestLag + frac) * 6);
    // accept after two agreeing estimates, so a single fluke can't move the filter
    if (this.candidate != null && Math.abs(this.candidate - delay48) <= 6) {
      if (this.delay == null || Math.abs(this.delay - delay48) > 3) {
        this.delay = delay48;
        this.node.port.postMessage({ delay: delay48 });
      }
    }
    this.candidate = delay48;
  }

  close() {
    for (const r of this.refs.values()) r.src.disconnect();
    this.refs.clear();
    this.track.stop();
    this.ctx.close().catch(() => {});
  }
}

window.EchoRemoverGraph = EchoRemoverGraph;
