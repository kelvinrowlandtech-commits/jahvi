import test from 'node:test';
import assert from 'node:assert/strict';
import Meyda from 'meyda';
import { FeatureExtractor, melFilterbank, payloadFromCurves, HOP } from '../src/features.js';
import fs from 'node:fs';

function synth(sr, seconds, bpm) {
  const n = Math.floor(sr * seconds), y = new Float32Array(n), period = 60 / bpm;
  for (let b = 0; b * period < seconds; b++) {
    const t0 = Math.round(b * period * sr), strong = b % 4 === 0 ? 1 : 0.6;
    for (let i = 0; i < sr * 0.18 && t0 + i < n; i++) {
      const t = i / sr;
      y[t0 + i] += strong * Math.sin(2 * Math.PI * (55 + 80 * Math.exp(-t * 40)) * t) * Math.exp(-t * 18) * 0.8;   // kick
    }
    const h0 = t0 + Math.round(period * sr / 2);                                                                   // off-beat hat
    let seed = b * 7919 + 1;
    for (let i = 0; i < sr * 0.03 && h0 + i < n; i++) { seed = (seed * 16807) % 2147483647; y[h0 + i] += ((seed / 2147483647) * 2 - 1) * 0.15 * Math.exp(-i / (sr * 0.008)); }
  }
  return y;
}

test('mel filterbank is sane', () => {
  const bands = melFilterbank(44100);
  assert.equal(bands.length, 128);
  for (const b of bands) { assert.ok(b.weights.length >= 1); assert.ok(b.weights.every(Number.isFinite)); }
});

test('streaming gives the same curves for any chunking', () => {
  const sr = 44100, y = synth(sr, 8, 120);
  const a = new FeatureExtractor(Meyda, sr); a.push(y); const ca = a.finish();
  const b = new FeatureExtractor(Meyda, sr);
  for (let i = 0; i < y.length; i += 3333) b.push(y.subarray(i, Math.min(y.length, i + 3333)));
  const cb = b.finish();
  assert.equal(ca.n, cb.n);
  for (let i = 0; i < ca.n; i++) { assert.ok(Math.abs(ca.onset[i] - cb.onset[i]) < 1e-6); assert.ok(Math.abs(ca.bass[i] - cb.bass[i]) < 1e-6); }
  assert.ok(Math.abs(ca.n - Math.floor(y.length / HOP)) <= 3);
});

test('onset peaks line up with the kicks; payload shape', () => {
  const sr = 44100, bpm = 120, y = synth(sr, 20, bpm);
  const f = new FeatureExtractor(Meyda, sr); f.push(y);
  const c = f.finish(), fps = sr / HOP;
  let hit = 0, total = 0;
  for (let b = 1; b * 0.5 < 19; b++) {
    const center = Math.round(b * 0.5 * fps);
    let best = center, bv = -1;
    for (let i = center - 6; i <= center + 6; i++) if (c.onset[i] > bv) { bv = c.onset[i]; best = i; }
    total++; if (Math.abs(best - center) <= 3) hit++;
  }
  assert.ok(hit / total > 0.9, `onset aligned on ${hit}/${total} kicks`);
  const p = payloadFromCurves(c);
  assert.equal(Buffer.from(p.rms, 'base64').length, 2 * c.n);
  fs.mkdirSync('/tmp/jahvi', { recursive: true });
  fs.writeFileSync('/tmp/jahvi/curves.json', JSON.stringify(p));
  const wav = Buffer.alloc(44 + y.length * 2); wav.write('RIFF', 0); wav.writeUInt32LE(36 + y.length * 2, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(sr, 24); wav.writeUInt32LE(sr * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(y.length * 2, 40);
  for (let i = 0; i < y.length; i++) wav.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(y[i] * 32767))), 44 + i * 2);
  fs.writeFileSync('/tmp/jahvi/synth.wav', wav);
});
