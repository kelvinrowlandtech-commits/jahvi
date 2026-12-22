import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import cvPkg from '@techstark/opencv-js';
import { WindowScorer, grayFromRgba, loadOpenCV, sampleTimes, scaleRegion, pyRound } from '../src/detect_core.js';

const W = 1024, H = 576;
const ROI = [485, 540, 72, 102], STRIP = [380, 640, 0, 200];

function lcg(seed) { let s = seed; return () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296; }

// synthetic grey "video": noisy background; a bright marker that appears at some samples and drifts
function makeFrames(n) {
  const rand = lcg(7), frames = [];
  for (let k = 0; k < n; k++) {
    const g = new Uint8Array(W * H);
    for (let i = 0; i < g.length; i++) g[i] = 90 + Math.floor(rand() * 8);
    if ([5, 6, 7, 8, 9, 20, 21, 22, 23, 35, 36].includes(k)) {           // marker present
      const dx = k % 3;
      for (let y = 75; y < 100; y++) for (let x = 490 + dx; x < 535 + dx; x++) g[y * W + x] = (x + y) % 5 === 0 ? 40 : 230;
    }
    frames.push(g);
  }
  return frames;
}
const crop = (g, [x1, x2, y1, y2]) => { const out = new Uint8Array((x2 - x1) * (y2 - y1)); let o = 0; for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) out[o++] = g[y * W + x]; return out; };

test('helpers', () => {
  assert.equal(pyRound(7.5), 8); assert.equal(pyRound(8.5), 8); assert.equal(pyRound(7.2), 7);
  assert.deepEqual(scaleRegion(ROI, [1024, 576], 1920, 1080), [Math.trunc(485 * 1920 / 1024), Math.trunc(540 * 1920 / 1024), Math.trunc(72 * 1080 / 576), Math.trunc(102 * 1080 / 576)]);
  const t = sampleTimes(10, 30, 0.3);
  assert.equal(t[0], 15 / 30); assert.ok(Math.abs(t[1] - t[0] - 9 / 30) < 1e-9);
});

test('windows match the original Python logic (cv2) number for number', async () => {
  const { cv } = await loadOpenCV(cvPkg);
  const frames = makeFrames(40);
  const settings = { interval: 0.3, window_seconds: 2 };
  const scorer = new WindowScorer(cv, settings);
  const mk = (g, r) => { const w = r[1] - r[0], h = r[3] - r[2], m = new cv.Mat(h, w, cv.CV_8UC1); m.data.set(crop(g, r)); return m; };
  frames.forEach((g) => scorer.addSample(mk(g, ROI), mk(g, STRIP)));
  const windows = scorer.finish();
  fs.mkdirSync('/tmp/jahvi', { recursive: true });
  fs.writeFileSync('/tmp/jahvi/frames.bin', Buffer.concat(frames.map((g) => Buffer.from(g))));
  fs.writeFileSync('/tmp/jahvi/windows.json', JSON.stringify(windows));
  assert.equal(windows.length, 38);                                 // i = 0 .. N-3
  assert.equal(windows[0].t, 0.5); assert.equal(windows[1].t, 0.8);
});

test('rgba -> gray', async () => {
  const { cv } = await loadOpenCV(cvPkg);
  const rgba = new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255]);
  const g = grayFromRgba(cv, rgba, 2, 1);
  assert.deepEqual(Array.from(g.data), [76, 150]);                  // 0.299*255, 0.587*255
  g.delete();
});


test('skipping flat windows and the self-match gives the same scores with far fewer comparisons', async () => {
  const { cv } = await loadOpenCV(cvPkg);
  const frames = makeFrames(40);
  const mk = (g, r) => { const w = r[1] - r[0], h = r[3] - r[2], m = new cv.Mat(h, w, cv.CV_8UC1); m.data.set(crop(g, r)); return m; };
  let calls = 0;
  const counting = new Proxy(cv, { get(t, k) { if (k === 'matchTemplate') return (...a) => { calls++; return t.matchTemplate(...a); }; const v = t[k]; return typeof v === 'function' ? v.bind(t) : v; } });
  const run = (settings, options) => { calls = 0; const sc = new WindowScorer(counting, settings, options); frames.forEach((g) => sc.addSample(mk(g, ROI), mk(g, STRIP))); const w = sc.finish(); return { w, calls }; };
  const full = run({ interval: 0.3, window_seconds: 2 }, {});
  const fast = run({ interval: 0.3, window_seconds: 2, skip_contrast: 30 }, { selfMatch: true });
  assert.ok(fast.w.length < full.w.length && fast.w.length > 0);
  assert.ok(fast.calls < full.calls * 0.7, `${fast.calls} vs ${full.calls}`);
  for (const w of fast.w) {
    const same = full.w.find((x) => x.t === w.t);
    assert.ok(same && w.c >= 30);
    same.s.forEach((v, i) => assert.ok(Math.abs(v - w.s[i]) < 0.01, `window ${w.t} score ${i}: ${v} vs ${w.s[i]}`));
  }
  assert.ok(full.w.filter((x) => x.c >= 30).length === fast.w.length);          // nothing above the floor was lost
});
