// Removes the call itself (other people's voices played by DuoCall) from the captured system
// audio, without touching anything else (games, video, music).
//
// System loopback contains a *digital* copy of what we play, only delayed and slightly filtered
// by resampling — the path is fixed, not an acoustic echo. So instead of a voice echo
// canceller (which mangles music) we:
//   1. find the delay between our playback (reference) and the loopback — on the main thread,
//      with GCC-PHAT on 8 kHz copies that this processor streams out;
//   2. estimate the short FIR path around that delay by least squares over a ~3 s window
//      (Wiener solution, solved with Levinson recursion) and subtract its prediction.
// A long window matters: fast adaptive filters (NLMS) start "explaining" loud music with
// whatever the reference contains and inject noise; over seconds, music uncorrelated with
// the reference averages out. Two safety nets:
//   - the LS filter is only applied while it demonstrably lowers the energy (never makes the
//     sound worse, e.g. right after start when it has seen little data);
//   - when the capture is (almost) nothing but our own playback — nobody is playing anything
//     — the shared sound is simply gated to silence; there is nothing else in it to lose.
//     The gate opens within ~1 ms as soon as any other sound appears.
// With no confident delay nothing is subtracted or gated.
//
// Input 0: captured system audio (stereo). Input 1: everything DuoCall plays (mixed).
// Output: stereo, with the call removed.

const TAPS = 128;            // ±1.3 ms around the estimated delay
const HALF = TAPS >> 1;
const HISTORY = 48000;       // 1 s of reference history at 48 kHz
const DECIM = 6;             // 48 kHz -> 8 kHz for delay analysis
const SEND = 1024;           // decimated samples per message to the main thread
const QUANTUM = 128;
const LAMBDA = Math.exp(-QUANTUM / (48000 * 3)); // per-quantum forgetting, ~3 s window
const SOLVE_EVERY = 8;       // quanta (~21 ms)
const REG = 0.003;           // diagonal loading relative to r[0]
const MAX_NORM = 3;          // a real playback path has gain ~≤1; reject anything wild
const ECHO_ONLY = 0.12;      // LS residual / capture energy below this = nothing else playing
const MATURE = 200;          // quanta with playback before the LS filter may be used (~0.5 s)
const GATE_OPEN = 1 - Math.exp(-1 / (0.001 * 48000));  // ~1 ms to open
const GATE_CLOSE = 1 - Math.exp(-1 / (0.03 * 48000));  // ~30 ms to close

function levinson(r, b, n, f, bk, x, tmp) {
  if (!(r[0] > 0)) return false;
  f[0] = 1 / r[0]; x[0] = b[0] / r[0];
  for (let m = 1; m < n; m++) {
    let ef = 0;
    for (let i = 0; i < m; i++) ef += r[m - i] * f[i];
    const den = 1 - ef * ef;
    if (!(den > 1e-12)) return false;
    for (let i = 0; i < m; i++) bk[i] = f[m - 1 - i];
    tmp[0] = f[0] / den;
    for (let i = 1; i < m; i++) tmp[i] = (f[i] - ef * bk[i - 1]) / den;
    tmp[m] = (-ef * bk[m - 1]) / den;
    for (let i = 0; i <= m; i++) f[i] = tmp[i];
    let ex = 0;
    for (let i = 0; i < m; i++) ex += r[m - i] * x[i];
    const c = b[m] - ex;
    for (let i = 0; i <= m; i++) x[i] = (i < m ? x[i] : 0) + c * f[m - i];
  }
  return true;
}

// Reuse a buffer (cleared) when a new share resets the processor, instead of allocating.
const zeroed = (a, Type, n) => (a && a.length === n ? a.fill(0) : new Type(n));

class EchoRemover extends AudioWorkletProcessor {
  constructor() {
    super();
    this.init();
    this.port.onmessage = (e) => {
      const d = e.data;
      if (d.reset) this.init(); // a new share reuses this processor (see echo.js)
      if (typeof d.delay === 'number') {
        if (this.delay < 0 || Math.abs(d.delay - this.delay) > 8) this.resetModel();
        this.delay = d.delay;
      }
      if (typeof d.enabled === 'boolean') this.enabled = d.enabled;
    };
  }

  init() {
    this.ref = zeroed(this.ref, Float32Array, HISTORY);
    this.pos = 0;
    this.w = zeroed(this.w, Float32Array, TAPS);   // least-squares filter
    this.echoOnly = false;
    this.useLs = false;
    this.mature = 0;
    this.lsS = 0; this.capS = 0;       // ~30 ms smoothed energies (gate decision)
    this.lsL = 0; this.capL = 0;       // ~0.5 s smoothed energies (is the filter helping?)
    this.gain = 1;
    this.r = zeroed(this.r, Float64Array, TAPS);  // reference autocorrelation (Toeplitz)
    this.p = zeroed(this.p, Float64Array, TAPS);  // cross-correlation capture × reference window
    this.rb = zeroed(this.rb, Float64Array, TAPS);
    this.pb = zeroed(this.pb, Float64Array, TAPS);
    this.rr = zeroed(this.rr, Float64Array, TAPS);
    this.sol = zeroed(this.sol, Float64Array, TAPS);
    this.f = zeroed(this.f, Float64Array, TAPS); this.bk = zeroed(this.bk, Float64Array, TAPS); this.tmp = zeroed(this.tmp, Float64Array, TAPS + 1);
    this.delay = -1;
    this.enabled = true;
    this.quanta = 0;
    this.capE = 0; this.outE = 0; this.harm = 0;
    this.decRef = zeroed(this.decRef, Float32Array, SEND);
    this.decCap = zeroed(this.decCap, Float32Array, SEND);
    this.decN = 0;
    this.accR = 0; this.accC = 0; this.accK = 0;
    this.statQuanta = 0; this.solves = 0; this.resets = 0;
  }

  resetModel() {
    this.w.fill(0); this.r.fill(0); this.p.fill(0);
    this.echoOnly = false; this.useLs = false; this.mature = 0;
    this.lsS = 0; this.capS = 0; this.lsL = 0; this.capL = 0;
  }

  solve() {
    const r0 = this.r[0];
    // need some recent playback energy (≈ -60 dBFS average over the window)
    if (!(r0 > 1e-6 / (1 - LAMBDA) * QUANTUM)) return;
    for (let k = 0; k < TAPS; k++) this.rr[k] = this.r[k];
    this.rr[0] = r0 * (1 + REG);
    if (!levinson(this.rr, this.p, TAPS, this.f, this.bk, this.sol, this.tmp)) return;
    let norm = 0;
    for (let k = 0; k < TAPS; k++) norm += this.sol[k] * this.sol[k];
    if (!(Math.sqrt(norm) < MAX_NORM)) return;
    for (let k = 0; k < TAPS; k++) this.w[k] = this.sol[k];
    this.solves++;
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const cap = inputs[0];
    const refIn = inputs[1];
    const n = out[0].length;
    const capL = cap && cap[0];
    const capR = cap && (cap[1] || cap[0]);
    const ref0 = refIn && refIn[0];
    const ref1 = refIn && (refIn[1] || refIn[0]);
    const outL = out[0];
    const outR = out[1] || out[0];
    const buf = this.ref, w = this.w, rb = this.rb, pb = this.pb;
    const active = this.enabled && this.delay >= 0 && this.delay + TAPS < HISTORY;
    const subtract = active && this.useLs;
    const gateTarget = active && this.echoOnly ? 0 : 1;
    let capE = 0, outE = 0, lsE = 0, refE = 0;
    rb.fill(0); pb.fill(0);

    for (let i = 0; i < n; i++) {
      const x0 = ref0 ? (ref0[i] + ref1[i]) * 0.5 : 0;
      const l = capL ? capL[i] : 0;
      const rr = capR ? capR[i] : 0;
      buf[this.pos] = x0;
      const mid = (l + rr) * 0.5;

      this.accR += x0; this.accC += mid;
      if (++this.accK === DECIM) {
        this.decRef[this.decN] = this.accR / DECIM;
        this.decCap[this.decN] = this.accC / DECIM;
        this.accR = 0; this.accC = 0; this.accK = 0;
        if (++this.decN === SEND) {
          this.port.postMessage({ ref: this.decRef.slice(), cap: this.decCap.slice() });
          this.decN = 0;
        }
      }

      let y = 0;
      if (active) {
        let idx = this.pos - this.delay + HALF;
        if (idx < 0) idx += HISTORY;
        // statistics for the least-squares fit + its prediction
        let yl = 0;
        for (let k = 0, j = idx, q = this.pos; k < TAPS; k++) {
          const xw = buf[j];
          yl += w[k] * xw;
          pb[k] += mid * xw;
          rb[k] += x0 * buf[q];
          if (--j < 0) j = HISTORY - 1;
          if (--q < 0) q = HISTORY - 1;
        }
        const el = mid - yl;
        lsE += el * el;
        refE += x0 * x0;
        if (subtract) y = yl;
      }
      // gate: opens fast, closes slowly
      this.gain += (gateTarget - this.gain) * (gateTarget > this.gain ? GATE_OPEN : GATE_CLOSE);
      const ol = (l - y) * this.gain, or = (rr - y) * this.gain;
      outL[i] = ol;
      if (outR !== outL) outR[i] = or;
      capE += mid * mid;
      outE += (ol + or) * (ol + or) * 0.25;
      if (++this.pos === HISTORY) this.pos = 0;
    }

    if (active) {
      for (let k = 0; k < TAPS; k++) {
        this.r[k] = LAMBDA * this.r[k] + rb[k];
        this.p[k] = LAMBDA * this.p[k] + pb[k];
      }
      if (++this.quanta % SOLVE_EVERY === 0) this.solve();
      const playing = refE > n * 1e-6;
      this.lsS = 0.9 * this.lsS + 0.1 * lsE;
      this.capS = 0.9 * this.capS + 0.1 * capE;
      if (playing) {
        this.mature++;
        this.lsL = 0.995 * this.lsL + 0.005 * lsE;
        this.capL = 0.995 * this.capL + 0.005 * capE;
      }
      this.useLs = this.mature > MATURE && this.lsL < 0.97 * this.capL;
      // Nothing but our own playback in the capture (as far as the LS model can tell)?
      // Any other sound — even between words — makes the residual large and opens the gate.
      this.echoOnly = this.useLs && this.capS > 1e-9 && this.lsS < ECHO_ONLY * this.capS;
      // safety: if subtracting ever makes the sound louder for ~0.3 s, drop the model
      this.capE = 0.95 * this.capE + 0.05 * capE;
      this.outE = 0.95 * this.outE + 0.05 * outE;
      if (this.outE > 1.25 * this.capE + 1e-9) {
        if (++this.harm > 110) { this.resetModel(); this.harm = 0; this.resets++; }
      } else {
        this.harm = 0;
      }
    }

    if (++this.statQuanta >= 375) { // ~1 s
      let norm = 0;
      for (let k = 0; k < TAPS; k++) norm += w[k] * w[k];
      this.port.postMessage({ stat: { delay: this.delay, solves: this.solves, resets: this.resets, norm: Math.sqrt(norm), useLs: this.useLs, gated: this.echoOnly, helpDb: this.capL > 0 ? 10 * Math.log10((this.lsL + 1e-15) / this.capL) : null } });
      this.statQuanta = 0; this.solves = 0; this.resets = 0;
    }
    return true;
  }
}

registerProcessor('echo-remover', EchoRemover);
