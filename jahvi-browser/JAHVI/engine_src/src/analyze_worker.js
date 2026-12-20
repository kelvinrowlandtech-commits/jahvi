// analyze_worker.js - runs in a Web Worker (delivered by the server when the user picks a song).
// Reads the audio of an mp3/m4a/mp4 file, measures it, and returns three small curves. Nothing is decided here.
import Meyda from 'meyda';
import { ALL_FORMATS, AudioSampleSink, BlobSource, Input } from 'mediabunny';
import { FeatureExtractor, payloadFromCurves } from './features.js';

const MAX_SECONDS = 20 * 60;

function toMono(sample) {
  const n = sample.numberOfFrames, channels = sample.numberOfChannels;
  const mono = new Float32Array(n), plane = new Float32Array(n);
  for (let c = 0; c < channels; c++) {
    sample.copyTo(plane, { planeIndex: c, format: 'f32-planar' });
    for (let i = 0; i < n; i++) mono[i] += plane[i] / channels;
  }
  return mono;
}

self.onmessage = async (event) => {
  try {
    const input = new Input({ source: new BlobSource(event.data.file), formats: ALL_FORMATS });
    const track = await input.getPrimaryAudioTrack();
    if (!track) throw new Error('That file has no sound. Pick a song or a video with its sound.');
    if (!(await track.canDecode())) throw new Error('This device cannot read that audio format. Try an mp3 or mp4.');
    const duration = await input.computeDuration();
    if (duration > MAX_SECONDS) throw new Error('Please use a song shorter than 20 minutes.');

    const sink = new AudioSampleSink(track);
    let extractor = null, lastReport = 0;
    for await (const sample of sink.samples()) {
      if (!extractor) extractor = new FeatureExtractor(Meyda, sample.sampleRate);
      extractor.push(toMono(sample));
      const progress = Math.min(0.99, sample.timestamp / Math.max(duration, 1));
      sample.close();
      if (progress - lastReport > 0.02) { lastReport = progress; self.postMessage({ type: 'progress', progress }); }
    }
    if (!extractor) throw new Error('No sound could be read from that file.');
    const curves = extractor.finish();
    if (curves.n < 200) throw new Error('That clip is too short to find beats in.');
    self.postMessage({ type: 'result', payload: payloadFromCurves(curves) });
  } catch (err) {
    self.postMessage({ type: 'error', message: (err && err.message) || 'The song could not be analysed.' });
  }
};
