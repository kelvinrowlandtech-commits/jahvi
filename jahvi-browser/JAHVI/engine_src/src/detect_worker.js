// detect_worker.js - runs in a Web Worker (delivered by the server when the user taps Auto Detect).
// Looks at small areas of sampled frames with OpenCV and returns raw numbers. The server decides what is a headshot.
import cvModule from '@techstark/opencv-js';
import { ALL_FORMATS, BlobSource, CanvasSink, Input } from 'mediabunny';
import { WindowScorer, grayFromRgba, loadOpenCV, sampleTimes, scaleRegion } from './detect_core.js';

let opencv = null;

self.onmessage = async (event) => {
  const { file, settings } = event.data;
  try {
    if (!opencv) opencv = loadOpenCV(cvModule);
    const { cv } = await opencv;

    const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error('That file has no video.');
    if (!(await track.canDecode())) throw new Error('This device cannot read that video format.');
    const width = await track.getDisplayWidth(), height = await track.getDisplayHeight();
    const duration = await input.computeDuration();
    const stats = await track.computePacketStats(200);
    const fps = stats.averagePacketRate > 1 ? stats.averagePacketRate : 30;

    const roi = scaleRegion(settings.roi, settings.ref, width, height);
    const strip = scaleRegion(settings.strip, settings.ref, width, height);
    const [rx1, rx2, ry1, ry2] = roi, [sx1, sx2, sy1, sy2] = strip;
    if (rx2 <= rx1 || ry2 <= ry1 || sx2 <= sx1 || sy2 <= sy1 || sx2 > width || sy2 > height) {
      throw new Error('This video is too small for headshot detection.');
    }

    const times = sampleTimes(duration, fps, settings.interval);
    if (times.length > settings.max_windows + 10) throw new Error('That video is too long to analyse in one go.');
    const selfMatch = rx1 >= sx1 && rx2 <= sx2 && ry1 >= sy1 && ry2 <= sy2;     // the marker box lies inside the strip
    const scorer = new WindowScorer(cv, settings, { selfMatch });
    const sink = new CanvasSink(track, { poolSize: 2 });
    let index = 0, skipped = 0;
    for await (const wrapped of sink.canvasesAtTimestamps(times)) {
      index += 1;
      if (!wrapped) { skipped += 1; continue; }
      const ctx = wrapped.canvas.getContext('2d');
      const roiPixels = ctx.getImageData(rx1, ry1, rx2 - rx1, ry2 - ry1);
      const stripPixels = ctx.getImageData(sx1, sy1, sx2 - sx1, sy2 - sy1);
      scorer.addSample(grayFromRgba(cv, roiPixels.data, rx2 - rx1, ry2 - ry1), grayFromRgba(cv, stripPixels.data, sx2 - sx1, sy2 - sy1));
      if (index % 8 === 0) self.postMessage({ type: 'progress', progress: Math.min(0.99, index / times.length) });
    }
    if (skipped > times.length * 0.05) throw new Error('Some of that video could not be read.');
    self.postMessage({ type: 'result', windows: scorer.finish(), duration });
  } catch (err) {
    self.postMessage({ type: 'error', message: (err && err.message) || 'Detection failed.' });
  }
};
