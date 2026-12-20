// audiomix.js - builds the soundtrack of one clip: the game sound (with a tiny fade at both cuts) plus the song.
// Same rule as the old FFmpeg mix:  out = game * video_volume + song * music_volume, and the song fades out at
// the very end. Pure maths on plain arrays, so it can be tested without a browser.
//
// A "buffer" is { timestamp, sampleRate, channels: [Float32Array, ...] }  (like an AudioBuffer plus its start time)

// Catmull-Rom interpolation (smooth, so 44.1 kHz <-> 48 kHz doesn't sound harsh)
export function cubic(a, p) {
  const i = Math.floor(p), f = p - i, last = a.length - 1;
  const g = (k) => a[k < 0 ? 0 : k > last ? last : k];
  const y0 = g(i - 1), y1 = g(i), y2 = g(i + 1), y3 = g(i + 2);
  return y1 + 0.5 * f * (y2 - y0 + f * (2 * y0 - 5 * y1 + 4 * y2 - y3 + f * (3 * (y1 - y2) + y3 - y0)));
}

// Decoders hand over many small buffers. Join them into one continuous signal first, so the resampler can
// look across the joins (otherwise every join gets a tiny glitch). Gaps are filled with silence.
export function stitch(buffers) {
  if (buffers.length <= 1) return buffers;
  const rate = buffers[0].sampleRate;
  if (buffers.some((b) => b.sampleRate !== rate)) return buffers;
  const chans = Math.min(2, buffers[0].channels.length);
  const t0 = buffers[0].timestamp;
  const last = buffers[buffers.length - 1];
  const total = Math.max(1, Math.round((last.timestamp - t0) * rate) + last.channels[0].length);
  const channels = Array.from({ length: chans }, () => new Float32Array(total));
  for (const b of buffers) {
    const at = Math.round((b.timestamp - t0) * rate);
    for (let c = 0; c < chans; c++) channels[c].set(b.channels[Math.min(c, b.channels.length - 1)].subarray(0, Math.max(0, Math.min(b.channels[0].length, total - at))), at);
  }
  return [{ timestamp: t0, sampleRate: rate, channels }];
}

function addBuffers(out, buffers, sr, t0, gainAt) {
  buffers = stitch(buffers);
  // t0 = the source time that output sample 0 should play. Each output sample is taken from exactly one buffer.
  for (const b of buffers) {
    const len = b.channels[0].length;
    const L = b.channels[0], R = b.channels.length > 1 ? b.channels[1] : b.channels[0];
    const first = Math.max(0, Math.ceil(((b.timestamp - t0) * sr) - 1e-9));
    for (let i = first; i < out[0].length; i++) {
      const p = (t0 + i / sr - b.timestamp) * b.sampleRate;
      if (p >= len) break;
      if (p < 0) continue;
      const g = gainAt(i);
      out[0][i] += cubic(L, p) * g;
      out[1][i] += cubic(R, p) * g;
    }
  }
}

export function mixClip({ n, sr, clipSrc, clipOut, videoBuffers, videoGain, fade, musicBuffers, musicTime0, musicGain, musicFadeOut }) {
  const out = [new Float32Array(n), new Float32Array(n)];
  const fadeSamples = Math.min(Math.round(fade * sr), Math.floor(n / 2));
  const videoEnv = (i) => {
    if (fadeSamples <= 0) return videoGain;
    return videoGain * Math.min(1, i / fadeSamples, (n - i) / fadeSamples);
  };
  if (videoBuffers && videoBuffers.length && videoGain > 0) addBuffers(out, videoBuffers, sr, clipSrc, videoEnv);

  if (musicBuffers && musicBuffers.length && musicGain > 0) {
    const musicEnv = (i) => {
      if (!musicFadeOut) return musicGain;
      const t = clipOut + i / sr;
      if (t <= musicFadeOut.start) return musicGain;
      return musicGain * Math.max(0, 1 - (t - musicFadeOut.start) / musicFadeOut.len);
    };
    addBuffers(out, musicBuffers, sr, musicTime0, musicEnv);
  }
  for (const ch of out) for (let i = 0; i < n; i++) ch[i] = ch[i] > 1 ? 1 : ch[i] < -1 ? -1 : ch[i];
  return out;
}
