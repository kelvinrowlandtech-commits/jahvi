// features.js - the browser only MEASURES the song. It never decides which beats are good.
// Per ~11 ms slice it measures three numbers: loudness (RMS), bass energy (40-150 Hz) and onset strength
// (how sharply the sound changes, a mel-spectrogram flux like librosa's onset_strength).
// The three curves are sent to the server, which applies the (secret) weights and picks the beats.

export const HOP = 512;
export const N_FFT = 2048;
const N_MELS = 128;
const BASS_LOW = 40, BASS_HIGH = 150;
const TOP_DB = 80;

// slaney mel scale (the librosa default)
const F_SP = 200 / 3, MIN_LOG_HZ = 1000, MIN_LOG_MEL = MIN_LOG_HZ / F_SP, LOG_STEP = Math.log(6.4) / 27;
const hzToMel = (f) => (f >= MIN_LOG_HZ ? MIN_LOG_MEL + Math.log(f / MIN_LOG_HZ) / LOG_STEP : f / F_SP);
const melToHz = (m) => (m >= MIN_LOG_MEL ? MIN_LOG_HZ * Math.exp(LOG_STEP * (m - MIN_LOG_MEL)) : m * F_SP);

// Sparse triangular filters: {start, weights} per band, over bins 0 .. N_FFT/2 - 1
export function melFilterbank(sr, nFft = N_FFT, nMels = N_MELS) {
  const bins = nFft / 2;
  const fmax = sr / 2;
  const melMax = hzToMel(fmax);
  const edges = [];
  for (let i = 0; i < nMels + 2; i++) edges.push(melToHz((melMax * i) / (nMels + 1)));
  const bands = [];
  for (let m = 0; m < nMels; m++) {
    const lo = edges[m], mid = edges[m + 1], hi = edges[m + 2];
    const norm = 2 / (hi - lo);                       // slaney area normalisation
    let start = -1;
    const w = [];
    for (let k = 0; k < bins; k++) {
      const f = (k * sr) / nFft;
      const v = Math.max(0, Math.min((f - lo) / (mid - lo), (hi - f) / (hi - mid))) * norm;
      if (v > 0) {
        if (start < 0) start = k;
        w.push(v);
      } else if (start >= 0) {
        break;
      }
    }
    bands.push({ start: start < 0 ? 0 : start, weights: Float32Array.from(w) });
  }
  return bands;
}

export class FeatureExtractor {
  constructor(meyda, sampleRate) {
    this.meyda = meyda;
    this.sr = sampleRate;
    meyda.bufferSize = N_FFT;
    meyda.sampleRate = sampleRate;
    this.bands = melFilterbank(sampleRate);
    const binHz = sampleRate / N_FFT;
    this.bassLo = Math.max(1, Math.ceil(BASS_LOW / binHz));
    this.bassHi = Math.min(N_FFT / 2 - 1, Math.floor(BASS_HIGH / binHz));
    this.acc = new Float32Array(N_FFT / 2);          // centre padding, like librosa (centre=True)
    this.prevDb = null;
    this.runMax = -Infinity;
    this.rms = [];
    this.bass = [];
    this.onset = [];
  }

  push(chunk) {
    const merged = new Float32Array(this.acc.length + chunk.length);
    merged.set(this.acc, 0);
    merged.set(chunk, this.acc.length);
    let pos = 0;
    while (merged.length - pos >= N_FFT) {
      this._frame(merged.subarray(pos, pos + N_FFT));
      pos += HOP;
    }
    this.acc = merged.slice(pos);
  }

  finish() {
    this.push(new Float32Array(N_FFT / 2));          // let the last frames see the end of the song
    return this.curves();
  }

  _frame(frame) {
    const f = this.meyda.extract(['rms', 'powerSpectrum'], frame);
    const ps = f.powerSpectrum;
    this.rms.push(f.rms);

    let bassPower = 0;
    for (let k = this.bassLo; k <= this.bassHi; k++) bassPower += ps[k];
    this.bass.push(Math.sqrt(bassPower));

    const db = new Float32Array(N_MELS);
    for (let m = 0; m < N_MELS; m++) {
      const { start, weights } = this.bands[m];
      let p = 0;
      for (let i = 0; i < weights.length; i++) p += weights[i] * ps[start + i];
      db[m] = 10 * Math.log10(Math.max(1e-10, p));
      if (db[m] > this.runMax) this.runMax = db[m];
    }
    const floor = this.runMax - TOP_DB;               // like librosa's top_db, using the loudest value so far
    let flux = 0;
    if (this.prevDb) {
      for (let m = 0; m < N_MELS; m++) {
        const d = Math.max(db[m], floor) - Math.max(this.prevDb[m], floor);
        if (d > 0) flux += d;
      }
      flux /= N_MELS;
    }
    this.onset.push(flux);
    this.prevDb = db;
  }

  curves() {
    return { sr: this.sr, hop: HOP, n: this.rms.length, rms: this.rms, bass: this.bass, onset: this.onset };
  }
}

// 0..max -> uint16 little-endian -> base64 (what the server expects)
export function quantize(values) {
  let max = 0;
  for (let i = 0; i < values.length; i++) if (values[i] > max) max = values[i];
  const out = new Uint8Array(values.length * 2);
  const view = new DataView(out.buffer);
  const scale = max > 0 ? 65535 / max : 0;
  for (let i = 0; i < values.length; i++) view.setUint16(i * 2, Math.max(0, Math.min(65535, Math.round(values[i] * scale))), true);
  let bin = '';
  for (let i = 0; i < out.length; i += 0x8000) bin += String.fromCharCode.apply(null, out.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function payloadFromCurves(c) {
  return { sr: c.sr, hop: c.hop, n: c.n, rms: quantize(c.rms), bass: quantize(c.bass), onset: quantize(c.onset) };
}
