// analyze_worker.js - runs in a Web Worker. Reads the song, measures it (loudness, bass, sudden hits)
// and returns numbers. Which beats are used is decided on the server.
import { ALL_FORMATS, AudioSampleSink, BlobSource, Input } from 'mediabunny';
import { Resampler, measure } from './features.js';

const MAX_SECONDS = 20 * 60;

self.onmessage = async (event) => {
  const { file } = event.data;
  try {
    const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
    const track = await input.getPrimaryAudioTrack();
    if (!track) throw new Error('That file has no sound. Pick a song or a video with its sound.');
    if (!(await track.canDecode())) throw new Error('This device cannot read that audio format. Try an mp3 or mp4.');
    const duration = await input.computeDuration();
    if (duration > MAX_SECONDS) throw new Error('Please use a song shorter than 20 minutes.');

    let resampler = null, lastReport = 0;
    for await (const sample of new AudioSampleSink(track).samples()) {
      if (!resampler) resampler = new Resampler(sample.sampleRate);
      const n = sample.numberOfFrames, channels = sample.numberOfChannels;
      const mono = new Float32Array(n), plane = new Float32Array(n);
      for (let c = 0; c < channels; c++) {
        sample.copyTo(plane, { planeIndex: c, format: 'f32-planar' });
        // FFmpeg (as beat.py calls it) mixes stereo to mono with 0.707 per side, not 0.5
        for (let i = 0; i < n; i++) mono[i] += channels === 2 ? plane[i] * Math.SQRT1_2 : plane[i] / channels;
      }
      resampler.push(mono);
      const progress = Math.min(0.5, (sample.timestamp / Math.max(duration, 1)) * 0.5);
      sample.close();
      if (progress - lastReport > 0.02) { lastReport = progress; self.postMessage({ type: 'progress', progress }); }
    }
    if (!resampler) throw new Error('No sound could be read from that file.');
    const y = resampler.finish();
    if (y.length < 22050) throw new Error('That clip is too short to find beats in.');
    const features = measure(y);

    const L = features.L, body = new Float32Array(3 * L);
    [features.rms, features.bass, features.onset].forEach((a, i) => body.set(a, i * L));
    self.postMessage({ type: 'result', samples: y.length, body: body.buffer }, [body.buffer]);
  } catch (err) {
    self.postMessage({ type: 'error', message: (err && err.message) || 'The song could not be analysed.' });
  }
};
