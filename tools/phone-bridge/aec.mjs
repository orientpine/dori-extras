// Echo of our own answer, fitted out of what the phone sends back, so a cut-in is judged on the owner's voice alone.
// One delay and one gain are fitted over the last 400 ms (re-fitted every 100 ms); a 20 ms frame alone over-fits
// (it took 20% off a cut-in with no echo at all, 2026-12-04).
const REF_N = 8000 * 4; // 4 s of what we sent, at 8 kHz
const H = 3200; // 400 ms of what came back, for the fit
const MIN_LAG = -800, MAX_LAG = 8 * 600; // echo comes back -100..600 ms from when we expect it to play
const SLIP = 160; // 20 ms
// at least this: our echo is on the line, take it out. 0.3 let a chance fit (0.3-0.45 on an echo-free line, 2026-12-04) cut his voice and slow cut-ins to 1.3-1.4 s; real echo fits 0.94-1.0
const MIN_RHO = Number(process.env.VC_PHONE_ECHO_MIN_RHO ?? 0.6);
const NO_RHO = 0.15; // below this while our voice was audible: no echo on the line (barge test 0.01-0.14, echo 0.94-1.0)
const MIN_REF_RMS = 300; // our voice audible in the fitted window, so a weak match means no echo rather than nothing to match

export class EchoFit {
  constructor() {
    this.ref = new Float32Array(REF_N);
    this.refAt = new Float64Array(REF_N).fill(-1);
    this.inp = new Float32Array(H);
    this.inEnd = -1; // timeline index just past the last input sample kept
    this.frames = 0;
    this.lag = null;
    this.gain = 0;
    this.rho = 0;
    this.state = 'unknown'; // 'echo' | 'none' | 'unknown', from the last fit
    this.stats = { fits: 0, resets: 0, rhos: [], lags: [] }; // numbers only, read and cleared once per turn
  }

  reset() { // the echo path stays the same through a call: keep the fitted delay and gain, so a new turn starts fitted
    this.refAt.fill(-1);
    this.inEnd = -1;
    this.frames = 0;
    this.state = this.lag === null ? 'unknown' : 'echo'; // a delay found on an earlier turn holds from the next turn's first frame
  }

  refGet(j) {
    const q = ((j % REF_N) + REF_N) % REF_N;
    return this.refAt[q] === j ? this.ref[q] : 0;
  }

  played(j0, pcm) { // pcm[k] plays at timeline j0 + k
    for (let k = 0; k < pcm.length; k++) { const j = j0 + k, q = j % REF_N; this.ref[q] = pcm[k]; this.refAt[q] = j; }
  }

  fit() {
    const b = this.inEnd - H;
    let xx = 0;
    for (let k = 0; k < H; k++) xx += this.inp[k] * this.inp[k];
    if (xx <= 0) return;
    // coarse: 4-sample means, every lag of 4
    const D = 4, n = H / D, x4 = new Float32Array(n);
    for (let k = 0; k < n; k++) x4[k] = (this.inp[k * D] + this.inp[k * D + 1] + this.inp[k * D + 2] + this.inp[k * D + 3]) / D;
    const span = (MAX_LAG - MIN_LAG) / D, r4 = new Float32Array(n + span + 1), c4 = new Float64Array(r4.length + 1);
    const rb = b - MAX_LAG; // r4[i] = mean of ref at rb + i*D ..
    for (let i = 0; i < r4.length; i++) {
      const j = rb + i * D;
      r4[i] = (this.refGet(j) + this.refGet(j + 1) + this.refGet(j + 2) + this.refGet(j + 3)) / D;
      c4[i + 1] = c4[i] + r4[i] * r4[i];
    }
    let best = -1, bs = 0;
    for (let s = 0; s <= span; s++) {
      const rr = c4[s + n] - c4[s];
      if (rr <= 0) continue;
      let xr = 0;
      for (let k = 0; k < n; k++) xr += x4[k] * r4[s + k];
      const f = xr > 0 ? (xr * xr) / rr : 0;
      if (f > best) { best = f; bs = s; }
    }
    if (best <= 0) return;
    // fine: full rate around the coarse peak
    let bl = null, bf = -1, bxr = 0, brr = 0;
    const lc = MAX_LAG - bs * D;
    for (let d = lc - D - 2; d <= lc + D + 2; d++) {
      let xr = 0, rr = 0;
      for (let k = 0; k < H; k++) { const r = this.refGet(b + k - d); xr += this.inp[k] * r; rr += r * r; }
      const f = rr > 0 && xr > 0 ? (xr * xr) / rr : 0;
      if (f > bf) { bf = f; bl = d; bxr = xr; brr = rr; }
    }
    const rho = brr > 0 ? bxr / Math.sqrt(xx * brr) : 0;
    this.rho = rho;
    this.stats.fits++;
    if (this.stats.rhos.length < 60) { this.stats.rhos.push(Math.round(rho * 100) / 100); this.stats.lags.push(bl / 8); }
    if (rho >= MIN_RHO) { this.lag = bl; this.gain = bxr / brr; this.state = 'echo'; return; }
    this.state = rho < NO_RHO && Math.sqrt(brr / H) > MIN_REF_RMS ? 'none' : 'unknown';
  }

  // x: one input frame whose first sample is timeline a; returns [raw rms, rms left once our echo is taken out]
  frame(x, a) {
    const n = x.length;
    if (this.inEnd !== a) { this.inp.fill(0); this.frames = 0; this.stats.resets++; } // a gap: start the history over
    this.inp.copyWithin(0, n);
    this.inp.set(x, H - n);
    this.inEnd = a + n;
    if (++this.frames % 5 === 0 && this.frames >= H / n) this.fit();
    let e = 0;
    for (let k = 0; k < n; k++) e += x[k] * x[k];
    if (this.state !== 'echo') return [Math.sqrt(e / n), Math.sqrt(e / n)];
    // each answer piece re-anchors our play clock by a few ms (run 5: a fixed delay added energy, 3029 -> 3233),
    // so each frame takes the best delay within 20 ms of the fitted one, gain at most twice the fitted gain
    let best = 0;
    for (let d = this.lag - SLIP; d <= this.lag + SLIP; d++) {
      let xr = 0, rr = 0;
      for (let k = 0; k < n; k++) { const r = this.refGet(a + k - d); xr += x[k] * r; rr += r * r; }
      if (rr <= 0 || xr <= 0) continue;
      const g = Math.min(xr / rr, 2 * this.gain);
      const f = 2 * g * xr - g * g * rr; // energy taken out by g*ref
      if (f > best) best = f;
    }
    return [Math.sqrt(e / n), Math.sqrt(Math.max(0, e - best) / n)];
  }
}
