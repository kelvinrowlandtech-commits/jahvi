// detect_worker.js - runs in a Web Worker. Cuts the small top-centre box out of sampled frames and hands the
// pictures over in small batches. Recognising them happens on the server. The next batch is prepared while the last
// one is still being uploaded and checked, with only one upload in flight (the server needs them in order).
import { ALL_FORMATS, BlobSource, Input, VideoSampleSink } from 'mediabunny';

let resume = null;

// one batch: repeated [float32 seconds][uint32 length][image bytes]
// Returns a promise that resolves when the server has answered.
async function send(items, first, final, onAnswer) {
  const parts = [];
  for (const { t, blob } of items) {
    const head = new DataView(new ArrayBuffer(8));
    head.setFloat32(0, t, true); head.setUint32(4, blob.size, true);
    parts.push(head.buffer, blob);
  }
  const buffer = await new Blob(parts).arrayBuffer();
  const answered = new Promise((resolve) => { resume = resolve; }).then(() => onAnswer(items.length));
  self.postMessage({ type: 'batch', first, final, buffer }, [buffer]);
  return { answered };                    // wrapped, so awaiting send() does not wait for the server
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

    const width = x2 - x1, height = y2 - y1;
    const box = new OffscreenCanvas(width, height), ctx = box.getContext('2d');
    const sink = new VideoSampleSink(track);

    // half of the percentage is preparing pictures, half is the server checking them
    let prepared = 0, checked = 0;
    const report = () => self.postMessage({ type: 'progress', progress: 0.99 * (prepared + checked) / (2 * times.length) });
    const onAnswer = (count) => { checked += count; report(); };

    // milliseconds on this phone: reading video, making pictures, standing still until the server answered
    const timing = { decode: 0, jpeg: 0, wait: 0 };
    const waitFor = async (upload) => {
      const from = performance.now();
      if (upload) await upload.answered;  // never more than one batch waiting, so pictures don't pile up in memory
      timing.wait += performance.now() - from;
    };

    let items = [], first = 0, index = 0, skipped = 0, upload = null;
    let mark = performance.now();
    for await (const sample of sink.samplesAtTimestamps(times)) {
      const t = times[index++];
      prepared = index;
      timing.decode += performance.now() - mark;
      if (sample) {
        const from = performance.now();
        sample.draw(ctx, x1, y1, width, height, 0, 0, width, height);   // only the box, not the whole frame
        sample.close();
        items.push({ t, blob: await box.convertToBlob({ type: 'image/jpeg', quality: settings.quality }) });
        timing.jpeg += performance.now() - from;
      } else {
        skipped += 1;
      }
      if (items.length === settings.batch) {
        await waitFor(upload);
        upload = await send(items, first, false, onAnswer);
        first += items.length; items = [];
      }
      if (index % 5 === 0) report();
      mark = performance.now();
    }
    if (skipped > times.length * 0.05) throw new Error('Some of that video could not be read.');
    await waitFor(upload);
    upload = await send(items, first, true, onAnswer);
    await waitFor(upload);
    self.postMessage({ type: 'result', timing });
  } catch (err) {
    self.postMessage({ type: 'error', message: (err && err.message) || 'Detection failed.' });
  }
};
