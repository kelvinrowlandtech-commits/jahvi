// features.js - the measuring half of beat.py: 22050 Hz mono -> mel spectrogram and loudness. Nothing is chosen here.
export const SR = 22050;
const HOP = 441, NFFT = 1024, BINS = 513, MELS = 128;

function bessel0(x) { let s = 1, t = 1; for (let k = 1; k < 32; k++) { t *= (x / (2 * k)) ** 2; s += t; } return s; }

// streaming windowed-sinc resampler, set up like FFmpeg's default (32 taps, Kaiser 9, cutoff 0.97).
// The filter weights are worked out once per phase; the loop over the audio is then a plain multiply-and-add.
function phaseTaps(frac, half, scale) {
  const w = new Float64Array(2 * half);
  let norm = 0;
  for (let k = 0; k < 2 * half; k++) {
    const x = Math.abs(frac - (k - half + 1)), a = Math.PI * x * scale;
    if (x < half) w[k] = (a ? Math.sin(a) / a : 1) * bessel0(9 * Math.sqrt(1 - (x / half) ** 2));
    norm += w[k];
  }
  for (let k = 0; k < w.length; k++) w[k] /= norm;
  return w;
}

export class Resampler {
  constructor(from) {
    let a = from, b = SR;
    while (b) [a, b] = [b, a % b];
    this.up = SR / a; this.down = from / a;        // output n sits at input position n * down / up
    const same = from === SR;
    const scale = Math.min(1, SR / from) * (same ? 1 : 0.97);
    this.half = same ? 0 : Math.ceil(16 / Math.min(1, SR / from));
    this.phases = same ? [] : Array.from({ length: this.up }, (_, p) => phaseTaps(p / this.up, this.half, scale));
    this.buf = new Float32Array(0); this.base = 0; this.n = 0; this.total = 0;
    this.out = []; this.chunk = new Float32Array(65536); this.fill = 0;
  }
  _emit(v) {
    this.chunk[this.fill++] = v;
    if (this.fill === this.chunk.length) { this.out.push(this.chunk); this.chunk = new Float32Array(65536); this.fill = 0; }
  }
  push(x, final = false) {
    if (!this.half) { for (let i = 0; i < x.length; i++) this._emit(x[i]); return; }
    this.total += x.length;
    const joined = new Float32Array(this.buf.length + x.length);
    joined.set(this.buf); joined.set(x, this.buf.length);
    this.buf = joined;
    const { half, up, down, base, total } = this, end = final ? total : total - half - 1, taps = 2 * half;
    let c = Math.floor((this.n * down) / up);
    while (c < end) {
      const w = this.phases[(this.n * down) % up], start = c - half + 1;
      let sum = 0;
      if (start >= 0 && start + taps <= total) {
        for (let k = 0, i = start - base; k < taps; k++, i++) sum += w[k] * joined[i];
      } else {
        for (let k = 0; k < taps; k++) sum += w[k] * joined[Math.min(Math.max(start + k, 0), total - 1) - base];
      }
      this._emit(sum);
      this.n++;
      c = Math.floor((this.n * down) / up);
    }
    const keep = Math.max(0, c - half - 1 - base);
    this.buf = joined.slice(keep); this.base = base + keep;
  }
  finish() {
    this.push(new Float32Array(0), true);
    const y = new Float32Array(this.out.length * 65536 + this.fill);
    this.out.forEach((c, i) => y.set(c, i * 65536));
    y.set(this.chunk.subarray(0, this.fill), this.out.length * 65536);
    this.out = [];
    return y;
  }
}

function filterbank() {
  const hz2mel = (f) => (f < 1000 ? f / (200 / 3) : 15 + Math.log(f / 1000) / (Math.log(6.4) / 27));
  const mel2hz = (m) => (m < 15 ? (m * 200) / 3 : 1000 * Math.exp((Math.log(6.4) / 27) * (m - 15)));
  const lo = hz2mel(30), hi = hz2mel(11000);
  const pts = Array.from({ length: 130 }, (_, i) => mel2hz(lo + ((hi - lo) * i) / 129));
  return Array.from({ length: MELS }, (_, m) => {
    const idx = [], w = [];
    for (let k = 0; k < BINS; k++) {
      const f = (k * SR) / NFFT;
      const v = Math.min((f - pts[m]) / (pts[m + 1] - pts[m]), (pts[m + 2] - f) / (pts[m + 2] - pts[m + 1]));
      if (v > 0) { idx.push(k); w.push(v); }
    }
    return { idx, w };
  });
}

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { const a = re[i]; re[i] = re[j]; re[j] = a; const b = im[i]; im[i] = im[j]; im[j] = b; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const next = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = next;
      }
    }
  }
}

export function measure(y) {
  const n = y.length, L = Math.floor(n / HOP) + 1, bank = filterbank();
  const at = (i) => { const j = i - 512; return y[j < 0 ? -j : j >= n ? 2 * n - 2 - j : j]; };   // reflect padding
  const win = Float64Array.from({ length: NFFT }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / NFFT));
  const mel = new Float32Array(L * MELS), rms = new Float32Array(L), bass = new Float32Array(L), onset = new Float32Array(L);
  const re = new Float64Array(NFFT), im = new Float64Array(NFFT), mag = new Float64Array(BINS);
  for (let f = 0; f < L; f++) {
    for (let i = 0; i < NFFT; i++) { re[i] = at(f * HOP + i) * win[i]; im[i] = 0; }
    fft(re, im);
    for (let k = 0; k < BINS; k++) mag[k] = Math.hypot(re[k], im[k]) / NFFT;
    for (let m = 0; m < MELS; m++) {
      const { idx, w } = bank[m];
      let s = 0;
      for (let k = 0; k < idx.length; k++) s += mag[idx[k]] * w[k];
      const v = Math.log1p(1000 * s);
      mel[f * MELS + m] = v;
      if (m < 15) bass[f] += v / 15;
      if (f) onset[f] += Math.max(0, mel[f * MELS + m] - mel[(f - 1) * MELS + m]);
    }
    if (f * HOP < n) {
      const stop = Math.min(n, f * HOP + 1102);
      let sq = 0;
      for (let i = f * HOP; i < stop; i++) sq += y[i] * y[i];
      rms[f] = Math.sqrt(sq / (stop - f * HOP) + 1e-12);
    }
  }
  return { L, mel, rms, bass, onset };
}

// beat model in chunks of CHUNK frames, the last one padded with zeros (as beat.py does)
const CHUNK = 1000;
export async function runModel(ort, session, { L, mel }, onProgress) {
  const out = new Float32Array(L);
  for (let s = 0; s < L; s += CHUNK) {
    const chunk = new Float32Array(CHUNK * MELS);
    chunk.set(mel.subarray(s * MELS, Math.min(L, s + CHUNK) * MELS));
    const res = await session.run({ mel: new ort.Tensor('float32', chunk, [1, CHUNK, MELS]) });
    out.set(res.beat_logits.data.subarray(0, Math.min(CHUNK, L - s)), s);
    if (onProgress) onProgress(Math.min(1, (s + CHUNK) / L));
  }
  return out;
}
  