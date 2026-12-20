// export.js - the EXPORT ENGINE (runs in the user's browser, delivered by the server only when an export starts).
// It only EXECUTES the plan the server sent: it never decides what to cut, which beat to use or what an effect is.
//   decode (Mediabunny) -> crop to the ratio (Mediabunny "cover") -> effect + title + watermark (WebGL) -> encode
//   the soundtrack is mixed clip by clip -> everything streams into a file on the device (OPFS, chunked)
import {
  ALL_FORMATS, AudioBufferSink, AudioBufferSource, BlobSource, BufferTarget, CanvasSink, CanvasSource, Input,
  Mp4OutputFormat, Output, StreamTarget, getFirstEncodableAudioCodec, getFirstEncodableVideoCodec,
} from 'mediabunny';
import { boundaries, inWindow, sourceTime, titleAlpha } from './timeline.js';
import { mixClip } from './audiomix.js';

const AUDIO_RATE = 48000;
const NEUTRAL = { contrast: 1, brightness: 0, saturation: 1, hue: 0, shadow: [0, 0, 0], vignette: 0 };

// ---------------------------------------------------------------------------------------------- writing to disk
const OPFS_WORKER = `
let handle = null;
self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.cmd === 'open') {
      const root = await navigator.storage.getDirectory();
      const fh = await root.getFileHandle(m.name, { create: true });
      handle = await fh.createSyncAccessHandle();
      handle.truncate(0);
    } else if (m.cmd === 'write') {
      handle.write(new Uint8Array(m.buf), { at: m.position });
    } else if (m.cmd === 'close') {
      if (handle) { handle.flush(); handle.close(); handle = null; }
    } else if (m.cmd === 'discard') {
      if (handle) { try { handle.close(); } catch (_) {} handle = null; }
      try { const root = await navigator.storage.getDirectory(); await root.removeEntry(m.name); } catch (_) {}
    }
    self.postMessage({ id: m.id, ok: true });
  } catch (err) {
    self.postMessage({ id: m.id, ok: false, error: String((err && err.message) || err) });
  }
};`;

// A small worker owns the file (works in every browser that has OPFS, including Safari).
async function openOpfsWriter(name) {
  if (!navigator.storage || !navigator.storage.getDirectory || typeof Worker === 'undefined') return null;
  let worker, url;
  try {
    url = URL.createObjectURL(new Blob([OPFS_WORKER], { type: 'text/javascript' }));
    worker = new Worker(url);
  } catch (_) { return null; }
  let seq = 0;
  const waiting = new Map();
  worker.onmessage = (e) => {
    const w = waiting.get(e.data.id);
    if (!w) return;
    waiting.delete(e.data.id);
    if (e.data.ok) w.resolve(); else w.reject(new Error(e.data.error));
  };
  worker.onerror = () => { for (const w of waiting.values()) w.reject(new Error('Could not write the file.')); waiting.clear(); };
  const call = (msg, transfer) => new Promise((resolve, reject) => {
    const id = ++seq;
    waiting.set(id, { resolve, reject });
    worker.postMessage({ ...msg, id }, transfer || []);
  });
  try { await call({ cmd: 'open', name }); } catch (_) { worker.terminate(); URL.revokeObjectURL(url); return null; }
  URL.revokeObjectURL(url);
  const writable = new WritableStream({
    write(chunk) {
      const d = chunk.data;
      const buf = d.byteOffset === 0 && d.byteLength === d.buffer.byteLength ? d.buffer : d.slice().buffer;
      return call({ cmd: 'write', buf, position: chunk.position }, [buf]);
    },
    async close() { await call({ cmd: 'close' }); worker.terminate(); },
  });
  return {
    writable,
    async discard() { try { await call({ cmd: 'discard', name }); } catch (_) {} worker.terminate(); },
  };
}

async function readOpfsFile(name) {
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle(name);
  return handle.getFile();
}

// ---------------------------------------------------------------------------------------------- drawing
const VS = 'attribute vec2 a_pos; varying vec2 v_uv; void main(){ v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }';
const FS_PASS = 'precision mediump float; varying vec2 v_uv; uniform sampler2D u_frame; void main(){ gl_FragColor = vec4(texture2D(u_frame, v_uv).rgb, 1.0); }';
const VS_OVERLAY = 'attribute vec2 a_pos; varying vec2 v_uv; uniform vec4 u_rect; void main(){ v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(u_rect.xy + v_uv * u_rect.zw, 0.0, 1.0); }';
const FS_OVERLAY = 'precision mediump float; varying vec2 v_uv; uniform sampler2D u_tex; uniform float u_alpha; void main(){ gl_FragColor = texture2D(u_tex, vec2(v_uv.x, 1.0 - v_uv.y)) * u_alpha; }';

function loadImage(b64) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('An overlay image could not be read.'));
    img.src = 'data:image/png;base64,' + b64;
  });
}

function makeProgram(gl, vs, fs) {
  const compile = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { const log = gl.getShaderInfoLog(s); gl.deleteShader(s); throw new Error(log || 'shader error'); }
    return s;
  };
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
  gl.bindAttribLocation(p, 0, 'a_pos');
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || 'link error');
  return p;
}

async function createRenderer(W, H, plan, warnings) {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const overlays = [];
  const title = plan.title && (await loadImage(plan.title.png));
  const mark = plan.watermark && (await loadImage(plan.watermark.png));

  const gl = canvas.getContext('webgl', { alpha: false, antialias: false, preserveDrawingBuffer: true });
  if (!gl) {                                                   // very old device: plain drawing, no effects
    warnings.push('This device could not apply effects.');
    const ctx = canvas.getContext('2d');
    return {
      canvas,
      draw(src, t) {
        ctx.drawImage(src, 0, 0, W, H);
        const a = titleAlpha(t, plan.title);
        if (title && a > 0) { const r = fitTitle(title, W, H, plan.title); ctx.globalAlpha = a; ctx.drawImage(title, r.x, r.y, r.w, r.h); ctx.globalAlpha = 1; }
        if (mark) { const r = markRect(mark, W, plan.watermark, H); ctx.drawImage(mark, r.x, r.y, r.w, r.h); }
      },
    };
  }

  const quad = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  let effectProg = null, globalParams = null, headParams = null;
  if (plan.effect && plan.effect.src) {
    try {
      effectProg = makeProgram(gl, VS, plan.effect.src);
      globalParams = { ...NEUTRAL, ...(plan.effect.global || {}) };
      headParams = { ...globalParams, ...(plan.effect.headshot || {}) };
    } catch (err) {
      warnings.push('One effect could not run on this device and was skipped.');
    }
  }
  const pass = makeProgram(gl, VS, FS_PASS);
  const overlay = makeProgram(gl, VS_OVERLAY, FS_OVERLAY);
  const uniforms = new Map();
  const loc = (prog, name) => { const key = prog; if (!uniforms.has(key)) uniforms.set(key, {}); const c = uniforms.get(key); if (!(name in c)) c[name] = gl.getUniformLocation(prog, name); return c[name]; };

  const makeTexture = () => {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  };
  const frameTex = makeTexture();
  const imageTexture = (img) => {
    const t = makeTexture();
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    return t;
  };
  const titleTex = title ? imageTexture(title) : null;
  const markTex = mark ? imageTexture(mark) : null;

  let state = null;                       // which parameter set is currently loaded: 'g' or 'h'
  const setParams = (prog, params) => {
    gl.useProgram(prog);
    for (const [key, value] of Object.entries(params)) {
      const l = loc(prog, 'u_' + key);
      if (l === null || l === undefined) continue;
      if (Array.isArray(value)) gl.uniform3f(l, value[0], value[1], value[2]); else gl.uniform1f(l, value);
    }
  };
  const drawOverlay = (tex, rect, alpha) => {
    gl.useProgram(overlay);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(loc(overlay, 'u_tex'), 0);
    gl.uniform4f(loc(overlay, 'u_rect'), rect[0], rect[1], rect[2], rect[3]);
    gl.uniform1f(loc(overlay, 'u_alpha'), alpha);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };
  const ndc = (r) => [(r.x / W) * 2 - 1, 1 - ((r.y + r.h) / H) * 2, (r.w / W) * 2, (r.h / H) * 2];
  const titleRect = title ? ndc(fitTitle(title, W, H, plan.title)) : null;
  const markNdc = mark ? ndc(markRect(mark, W, plan.watermark, H)) : null;

  return {
    canvas,
    draw(src, t, headshot) {
      gl.viewport(0, 0, W, H);
      gl.disable(gl.BLEND);
      gl.bindTexture(gl.TEXTURE_2D, frameTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      const prog = effectProg || pass;
      gl.useProgram(prog);
      if (effectProg) {
        const want = headshot ? 'h' : 'g';
        if (state !== want) { setParams(effectProg, headshot ? headParams : globalParams); state = want; }
      }
      gl.uniform1i(loc(prog, 'u_frame'), 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      const a = titleAlpha(t, plan.title);
      if (titleTex && a > 0) drawOverlay(titleTex, titleRect, a);
      if (markTex) drawOverlay(markTex, markNdc, 1);
    },
  };
}

function fitTitle(img, W, H, title) {
  const boxW = title.box_w * W, boxH = title.box_h * H;
  const s = Math.min(boxW / img.width, boxH / img.height);
  const w = img.width * s, h = img.height * s;
  return { x: (W - w) / 2, y: title.top * H, w, h };
}
function markRect(img, W, wm, H) {
  const w = wm.width * W, h = (img.height / img.width) * w, margin = wm.margin * W;
  return { x: W - w - margin, y: H - h - margin, w, h };
}

// ---------------------------------------------------------------------------------------------- the export
export function supportReport() {
  const r = {
    decoder: typeof VideoDecoder !== 'undefined', encoder: typeof VideoEncoder !== 'undefined',
    audioDecoder: typeof AudioDecoder !== 'undefined', audioEncoder: typeof AudioEncoder !== 'undefined',
    storage: !!(navigator.storage && navigator.storage.getDirectory),
  };
  r.ok = r.decoder && r.encoder && r.audioDecoder && r.audioEncoder;
  return r;
}

export async function runExport({ plan, files, music, onProgress, signal }) {
  const warnings = [...(plan.warnings || [])];
  const [W, H] = plan.size;
  const check = () => { if (signal && signal.aborted) throw new Error('Export cancelled.'); };
  if (!supportReport().ok) throw new Error('This browser cannot create videos. Please update Chrome or Safari and try again.');

  // ---- inputs
  const inputs = [];
  for (const id of plan.videos) {
    const file = files.get(id);
    if (!file) throw new Error('A video is missing. Please add it again.');
    const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error('One of the files has no video.');
    if (!(await track.canDecode())) throw new Error('This device cannot read one of your videos. Try a different video format.');
    const audioTrack = await input.getPrimaryAudioTrack();
    let firstCanvas = null;
    const sink = new CanvasSink(track, { width: W, height: H, fit: 'cover', poolSize: 2 });
    inputs.push({
      track,
      sink,
      audio: audioTrack && (await audioTrack.canDecode()) ? new AudioBufferSink(audioTrack) : null,
      async fallback() {                                       // frame to show if a time is before the first frame
        if (!firstCanvas) {
          const first = await sink.getCanvas(await track.getFirstTimestamp());
          firstCanvas = document.createElement('canvas'); firstCanvas.width = W; firstCanvas.height = H;
          firstCanvas.getContext('2d').drawImage(first.canvas, 0, 0, W, H);
        }
        return firstCanvas;
      },
    });
  }
  // frame rate: the plan's, or (when the page sent 0) the first video's own, kept between 24 and 60
  let fps = plan.fps;
  if (!fps) {
    const stats = await inputs[0].track.computePacketStats(200);
    const measured = stats && stats.averagePacketRate > 1 ? Math.round(stats.averagePacketRate) : 30;
    fps = Math.min(60, Math.max(24, measured));
  }

  const bitrate = Math.round(Math.min(14e6, Math.max(4e6, W * H * fps * 0.1)));
  const videoCodec = await getFirstEncodableVideoCodec(['avc'], { width: W, height: H, bitrate });
  const audioCodec = await getFirstEncodableAudioCodec(['aac'], { numberOfChannels: 2, sampleRate: AUDIO_RATE, bitrate: 192000 });
  if (!videoCodec || !audioCodec) throw new Error('This device cannot create MP4 video. Try an up-to-date Chrome or Safari.');

  // enough room on the device?
  if (navigator.storage && navigator.storage.estimate) {
    const { quota, usage } = await navigator.storage.estimate();
    const need = (plan.length * (bitrate + 192000)) / 8 * 1.3;
    if (quota && usage !== undefined && quota - usage < need) {
      throw new Error('There is not enough free storage on this device for this video. Free some space and try again.');
    }
  }

  let musicSink = null;
  if (plan.music && music) {
    const mInput = new Input({ source: new BlobSource(music), formats: ALL_FORMATS });
    const mTrack = await mInput.getPrimaryAudioTrack();
    if (!mTrack || !(await mTrack.canDecode())) throw new Error('Your song file could not be read. Try another file.');
    musicSink = new AudioBufferSink(mTrack);
  } else if (plan.music) {
    throw new Error('Your song is missing. Please add it again.');
  }

  // ---- output (to a file on the device, in 8 MB pieces)
  const name = `jahvi_${plan.token}.mp4`;
  const opfs = await openOpfsWriter(name);
  const bufferTarget = opfs ? null : new BufferTarget();
  if (!opfs) warnings.push('Your browser keeps this video in memory while it is made.');
  const target = opfs ? new StreamTarget(opfs.writable, { chunked: true, chunkSize: 8 * 1024 * 1024 }) : bufferTarget;
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target });
  const renderer = await createRenderer(W, H, plan, warnings);
  const videoSource = new CanvasSource(renderer.canvas, { codec: videoCodec, bitrate });
  const audioSource = new AudioBufferSource({ codec: audioCodec, bitrate: 192000 });
  output.addVideoTrack(videoSource, { frameRate: fps });
  output.addAudioTrack(audioSource);

  try {
    await output.start();
    const F = boundaries(plan, fps), S = boundaries(plan, AUDIO_RATE);   // frames at the output fps, samples at 48 kHz
    const totalFrames = F[F.length - 1] || 1;
    let doneFrames = 0;

    const pumpVideo = async () => {
      for (let k = 0; k < plan.clips.length; k++) {
        const clip = plan.clips[k];
        if (F[k + 1] <= F[k]) continue;
        const times = [];
        for (let f = F[k]; f < F[k + 1]; f++) times.push(sourceTime(clip, f, fps));
        const input = inputs[clip.v];
        let f = F[k];
        for await (const wrapped of input.sink.canvasesAtTimestamps(times)) {
          check();
          const t = f / fps;
          const frame = wrapped ? wrapped.canvas : await input.fallback();
          renderer.draw(frame, t, inWindow(clip, t - clip.out));
          await videoSource.add(t, 1 / fps, { keyFrame: f % Math.max(1, Math.round(fps * 2)) === 0 });
          f += 1; doneFrames += 1;
          if (onProgress && doneFrames % 5 === 0) onProgress({ done: doneFrames, total: totalFrames });
        }
      }
      videoSource.close();
    };

    const toPlain = (item) => {
      const b = item.buffer, ch = [];
      for (let c = 0; c < Math.min(2, b.numberOfChannels); c++) ch.push(b.getChannelData(c));
      return { timestamp: item.timestamp, sampleRate: b.sampleRate, channels: ch };
    };
    const collect = async (sink, from, to) => {
      const out = [];
      if (!sink) return out;
      for await (const item of sink.buffers(from, to)) out.push(toPlain(item));
      return out;
    };

    const pumpAudio = async () => {
      const music = plan.music;
      for (let k = 0; k < plan.clips.length; k++) {
        const n = S[k + 1] - S[k];
        if (n <= 0) continue;
        check();
        const clip = plan.clips[k];
        const outStart = S[k] / AUDIO_RATE;
        const clipSrc = clip.src + (outStart - clip.out);
        const span = n / AUDIO_RATE + 0.05;
        const videoBuffers = await collect(inputs[clip.v].audio, clipSrc, clipSrc + span);
        const musicTime0 = music ? music.offset + outStart : 0;
        const musicBuffers = music ? await collect(musicSink, musicTime0, musicTime0 + span) : [];
        const [L, R] = mixClip({
          n, sr: AUDIO_RATE, clipSrc, clipOut: outStart, videoBuffers,
          videoGain: music ? music.video_volume : 1,
          fade: plan.audio_fade,
          musicBuffers, musicTime0, musicGain: music ? music.volume : 0,
          musicFadeOut: music ? { start: plan.length - music.fade_out, len: music.fade_out } : null,
        });
        const buffer = new AudioBuffer({ length: n, numberOfChannels: 2, sampleRate: AUDIO_RATE });
        buffer.copyToChannel(L, 0);
        buffer.copyToChannel(R, 1);
        await audioSource.add(buffer);
      }
      audioSource.close();
    };

    await Promise.all([pumpVideo(), pumpAudio()]);
    await output.finalize();
  } catch (err) {
    try { await output.cancel(); } catch (_) { /* already closed */ }
    if (opfs) await opfs.discard();
    throw err;
  }

  const file = opfs ? await readOpfsFile(name) : new File([bufferTarget.buffer], name, { type: 'video/mp4' });
  if (onProgress) onProgress({ done: 1, total: 1 });
  return { file, name, bytes: file.size, savedOnDisk: !!opfs, warnings };
}
