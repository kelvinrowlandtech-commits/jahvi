// detect_worker.js - runs in a Web Worker. Cuts the small top-centre box out of sampled frames and hands the
// pictures over in small batches. Recognising them happens on the server.
import { ALL_FORMATS, BlobSource, CanvasSink, Input } from 'mediabunny';

let resume = null;

// one batch: repeated [float32 seconds][uint32 length][image bytes]
async function send(items, first, final) {
  const parts = [];
  for (const { t, blob } of items) {
    const head = new DataView(new ArrayBuffer(8));
    head.setFloat32(0, t, true); head.setUint32(4, blob.size, true);
    parts.push(head.buffer, blob);
  }
  const buffer = await new Blob(parts).arrayBuffer();
  const answered = new Promise((resolve) => { resume = resolve; });
  self.postMessage({ type: 'batch', first, final, buffer }, [buffer]);
  await answered;                       // decoding waits for the upload, so crops never pile up in memory
}

self.onmessage = async (event) => {
  if (event.data.type === 'ack') { resume(); return; }
  const { file, settings } = event.data;
  try {
    const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error('That file has no video.');
    if (!(await track.canDecode())) throw new Error('This device cannot read that video format.');
    const w = await track.getDisplayWidth(), h = await track.getDisplayHeight();
    const duration = await input.computeDuration();
    const stats = await track.computePacketStats(200);
    const fps = stats.averagePacketRate > 1 ? stats.averagePacketRate : 30;

    // the same box as test.py
    const s = h / settings.ref_h;
    const x1 = Math.trunc(w / 2 - settings.half_w * s), x2 = Math.trunc(w / 2 + settings.half_w * s);
    const y1 = Math.trunc(settings.y1 * s), y2 = Math.trunc(settings.y2 * s);
    if (x1 < 0 || x2 > w || y2 > h || x2 - x1 < 8 || y2 - y1 < 8) throw new Error('This video is too small for headshot detection.');

    const step = Math.max(1, Math.round(fps / settings.fps));
    const times = [];
    for (let f = 0; f < Math.floor(duration * fps); f += step) times.push(f / fps);

    const box = new OffscreenCanvas(x2 - x1, y2 - y1), ctx = box.getContext('2d');
    const sink = new CanvasSink(track, { poolSize: 2 });
    let items = [], first = 0, index = 0, skipped = 0;
    for await (const wrapped of sink.canvasesAtTimestamps(times)) {
      const t = times[index++];
      if (!wrapped) { skipped += 1; continue; }
      ctx.drawImage(wrapped.canvas, x1, y1, x2 - x1, y2 - y1, 0, 0, x2 - x1, y2 - y1);
      items.push({ t, blob: await box.convertToBlob({ type: 'image/jpeg', quality: settings.quality }) });
      if (items.length === settings.batch) {
        await send(items, first, false);
        first += items.length; items = [];
        self.postMessage({ type: 'progress', progress: Math.min(0.99, index / times.length) });
      }
    }
    if (skipped > times.length * 0.05) throw new Error('Some of that video could not be read.');
    await send(items, first, true);
    self.postMessage({ type: 'result' });
  } catch (err) {
    self.postMessage({ type: 'error', message: (err && err.message) || 'Detection failed.' });
  }
};
