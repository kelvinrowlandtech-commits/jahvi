import test from 'node:test';
import assert from 'node:assert/strict';
import { boundaries, sourceTime, inWindow, titleAlpha } from '../src/timeline.js';
import { mixClip, cubic } from '../src/audiomix.js';

const plan = { fps: 30, length: 3.0, clips: [
  { v: 0, src: 10, dur: 1.0, out: 0, windows: [[0.4, 1.0]] },
  { v: 1, src: 5, dur: 1.2345, out: 1.0, windows: [] },
  { v: 0, src: 40, dur: 0.7655, out: 2.2345, windows: [[0, 0.7]] }] };

test('boundaries are contiguous and cover the whole montage', () => {
  const f = boundaries(plan, 30), s = boundaries(plan, 48000);
  assert.deepEqual(f, [0, 30, 67, 90]);
  assert.equal(s[0], 0); assert.equal(s[3], 144000);
  for (let k = 0; k < 3; k++) assert.ok(s[k + 1] >= s[k]);
  let frames = 0; for (let k = 0; k < 3; k++) frames += f[k + 1] - f[k]; assert.equal(frames, 90);
});

test('source time and effect window', () => {
  assert.equal(sourceTime(plan.clips[0], 0, 30), 10);
  assert.ok(Math.abs(sourceTime(plan.clips[0], 15, 30) - 10.5) < 1e-9);
  assert.equal(inWindow(plan.clips[0], 0.39), false); assert.equal(inWindow(plan.clips[0], 0.4), true); assert.equal(inWindow(plan.clips[0], 1.0), false);
});

test('title fades in, holds, fades out, then stops', () => {
  const t = { seconds: 3, fade_in: 0.25, fade_out: 0.4 };
  assert.equal(titleAlpha(0, t), 0); assert.ok(Math.abs(titleAlpha(0.125, t) - 0.5) < 1e-9);
  assert.equal(titleAlpha(1.5, t), 1); assert.ok(Math.abs(titleAlpha(2.8, t) - 0.5) < 1e-9);
  assert.equal(titleAlpha(3, t), 0); assert.equal(titleAlpha(1, null), 0);
});

const sine = (sr, f, seconds, ts = 0) => ({ timestamp: ts, sampleRate: sr, channels: [Float32Array.from({ length: Math.round(sr * seconds) }, (_, i) => Math.sin(2 * Math.PI * f * i / sr))] });

test('resampling 44.1k -> 48k keeps a clean sine across buffer boundaries', () => {
  const sr = 48000, n = sr, f = 440;
  const full = sine(44100, f, 1.5);
  const a = { ...full, channels: [full.channels[0].slice(0, 20000)] };
  const b = { timestamp: 20000 / 44100, sampleRate: 44100, channels: [full.channels[0].slice(20000)] };
  const [L, R] = mixClip({ n, sr, clipSrc: 0.25, clipOut: 0, videoBuffers: [a, b], videoGain: 1, fade: 0, musicBuffers: [], musicTime0: 0, musicGain: 0, musicFadeOut: null });
  for (let i = 100; i < n - 100; i += 1) { const t = 0.25 + i / sr; assert.ok(Math.abs(L[i] - Math.sin(2 * Math.PI * f * t)) < 2e-3, `i=${i}`); }
  assert.deepEqual(Array.from(L.slice(0, 50)), Array.from(R.slice(0, 50)));       // mono -> both channels
});

test('cut fades, gains and music alignment', () => {
  const sr = 48000, n = 24000;
  const game = { timestamp: 0, sampleRate: sr, channels: [new Float32Array(sr * 2).fill(0.5)] };
  const song = { timestamp: 0, sampleRate: sr, channels: [new Float32Array(sr * 10)] };
  song.channels[0][sr * 4 + 12000] = 1;                                           // one click at 4.25 s of the song
  const [L] = mixClip({ n, sr, clipSrc: 0.5, clipOut: 1.0, videoBuffers: [game], videoGain: 0.2, fade: 0.04,
    musicBuffers: [song], musicTime0: 4.0, musicGain: 0.8, musicFadeOut: null });   // song time 4.0 + 0.25 = 4.25 at output sample 12000
  assert.equal(L[0], 0); assert.ok(Math.abs(L[n - 1]) < 0.01);                    // game sound faded to zero at both cuts
  assert.ok(Math.abs(L[6000] - 0.1) < 1e-6);                                      // game 0.5 * volume 0.2
  assert.ok(Math.abs(L[12000] - 0.9) < 1e-6, `click at ${L[12000]}`);             // game 0.1 + click 1 * 0.8, exactly at 4.25 s
  const [E] = mixClip({ n, sr, clipSrc: 0, clipOut: 9.5, videoBuffers: [], videoGain: 0, fade: 0, musicBuffers: [{ timestamp: 0, sampleRate: sr, channels: [new Float32Array(sr * 20).fill(1)] }],
    musicTime0: 9.5, musicGain: 1, musicFadeOut: { start: 9.7, len: 0.6 } });
  assert.equal(E[0], 1); assert.ok(Math.abs(E[(0.4 * sr)] - (1 - 0.2 / 0.6)) < 1e-3);   // fading after 9.7 s
});

test('cubic is exact on a line', () => { const a = Float32Array.from({ length: 20 }, (_, i) => 2 * i + 1); assert.ok(Math.abs(cubic(a, 7.25) - 15.5) < 1e-5); });
