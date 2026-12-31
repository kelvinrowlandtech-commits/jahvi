// engine_client.js - the ONLY engine code in the public site. It contains no measuring, cutting or deciding.
// It asks the server for a module when the user taps something, runs it, and passes small numbers back and forth.
//   song analysis  -> /api/engine/analyze (worker) + cached beat model -> /api/beats
//   Auto Detect    -> /api/detect/start, /api/engine/detect (worker), /api/detect/crops
//   Export         -> /api/plan, /api/engine/export (module), /api/export/<token>/done|failed
import { API_BASE_URL } from './url.js';

export class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

async function rawFetch(path, options) {
  const first = await fetch(`${API_BASE_URL}${path}`, { credentials: 'include', ...options });
  if (first.status !== 401) return first;
  const refresh = await fetch(`${API_BASE_URL}/auth/refresh`, { method: 'POST', credentials: 'include' }).catch(() => null);
  if (!refresh || !refresh.ok) return first;
  return fetch(`${API_BASE_URL}${path}`, { credentials: 'include', ...options });
}

export async function api(path, { method = 'GET', body, raw } = {}) {
  let response;
  try {
    response = await rawFetch(path, {
      method,
      headers: raw ? { 'Content-Type': 'application/octet-stream' } : body ? { 'Content-Type': 'application/json' } : undefined,
      body: raw || (body ? JSON.stringify(body) : undefined),
    });
  } catch (_) {
    throw new ApiError('Could not reach Jahvi. Check your connection and try again.', 0);
  }
  if (response.status === 401) { window.location.replace('login.html'); throw new ApiError('Please sign in again.', 401); }
  const text = await response.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { detail: text }; }
  if (!response.ok) {
    const detail = Array.isArray(data.detail) ? 'Something in that request was not valid.' : data.detail;
    throw new ApiError(detail || `Request failed (${response.status}).`, response.status);
  }
  return data;
}

// ------------------------------------------------------------------------------------------ modules on demand
const moduleUrls = new Map();            // kept in memory for this page visit only; never written to storage

async function moduleUrl(name) {
  if (moduleUrls.has(name)) return moduleUrls.get(name);
  let response;
  try { response = await rawFetch(`/api/engine/${name}`, { cache: 'no-store' }); }
  catch (_) { throw new ApiError('Could not load the tool. Check your connection and try again.', 0); }
  if (!response.ok) throw new ApiError(response.status === 503 ? 'This tool is not available right now. Please try again later.' : 'Could not load the tool. Please try again.', response.status);
  const url = URL.createObjectURL(new Blob([await response.text()], { type: 'text/javascript' }));
  moduleUrls.set(name, url);
  return url;
}

function runWorker(name, message, onProgress, { module = false, onBatch } = {}) {
  return new Promise(async (resolve, reject) => {
    let worker;
    try { worker = new Worker(await moduleUrl(name), module ? { type: 'module' } : undefined); } catch (err) { reject(err); return; }
    worker.onmessage = (event) => {
      const m = event.data;
      if (m.type === 'progress') { if (onProgress) onProgress(m.progress); return; }
      if (m.type === 'batch') {
        onBatch(m).then(() => worker.postMessage({ type: 'ack' }), (err) => { worker.terminate(); reject(err); });
        return;
      }
      worker.terminate();
      if (m.type === 'error') reject(new Error(m.message)); else resolve(m);
    };
    worker.onerror = () => { worker.terminate(); reject(new Error('This device could not run the tool.')); };
    worker.postMessage(message);
  });
}

// ------------------------------------------------------------------------------------------ device check
export function deviceCheck() {
  const problems = [];
  const need = ['VideoEncoder', 'VideoDecoder', 'AudioEncoder', 'AudioDecoder'];
  if (need.some((n) => typeof window[n] === 'undefined')) problems.push('This browser cannot edit video. Please use an up-to-date Chrome, Edge or Safari.');
  if (typeof Worker === 'undefined') problems.push('This browser cannot run the editing tools.');
  return { ok: problems.length === 0, problems };
}

// ------------------------------------------------------------------------------------------ song
// The beat model is downloaded once and kept in the browser's cache; a new version on the server replaces it.
async function cachedBinary(name, version) {
  const key = `${API_BASE_URL}/api/engine/binary/${name}?v=${version}`;
  const cache = await window.caches?.open('jahvi-models').catch(() => null);
  const hit = await cache?.match(key);
  if (hit) return hit.arrayBuffer();
  const response = await rawFetch(`/api/engine/binary/${name}`, { cache: 'no-store' });
  if (!response.ok) throw new ApiError('Could not load the beat tool. Please try again.', response.status);
  const data = await response.arrayBuffer();
  if (cache) {
    for (const old of await cache.keys()) if (old.url.includes(`/binary/${name}?`)) await cache.delete(old);
    await cache.put(key, new Response(data.slice(0))).catch(() => {});
  }
  return data;
}

export async function analyzeSong(file, onProgress) {
  const versions = await api('/api/engine/versions');
  const model = await cachedBinary('beat-model', versions['beat-model']);
  const wasm = await cachedBinary('ort-wasm', versions['ort-wasm']);
  const glue = await cachedBinary('ort-glue', versions['ort-glue']);
  const result = await runWorker('analyze', { file, model, wasm, glue }, onProgress, { module: true });
  return api(`/api/beats?samples=${result.samples}`, { method: 'POST', raw: result.body });   // -> { beat_id, count, song_seconds }
}

// ------------------------------------------------------------------------------------------ Auto Detect
export async function startDetection(projectId, videos) {
  return api('/api/detect/start', { method: 'POST', body: { project_id: projectId, videos: videos.map((v) => ({ id: v.id, duration: v.duration })) } });
}

export async function detectVideo(projectId, video, settings, onProgress) {
  let last = null, uploadMs = 0, serverMs = 0;
  const started = performance.now();
  const { timing } = await runWorker('detect', { file: video.file, settings }, onProgress, {
    onBatch: async (m) => {
      const q = new URLSearchParams({ project_id: projectId, video_id: video.id, first: m.first, final: m.final });
      const from = performance.now();
      last = await api(`/api/detect/crops?${q}`, { method: 'POST', raw: m.buffer });
      uploadMs += performance.now() - from;
      serverMs += last.server_ms;
    },
  });
  // only for the backend terminal; detection never fails because of it
  api('/api/detect/timing', { method: 'POST', body: {
    video_id: video.id, total_ms: performance.now() - started, decode_ms: timing.decode, jpeg_ms: timing.jpeg,
    wait_ms: timing.wait, upload_ms: uploadMs, server_ms: serverMs,
  } }).catch(() => {});
  return last;
}

// ------------------------------------------------------------------------------------------ export
export async function makePlan(body) {
  return api('/api/plan', { method: 'POST', body });
}

export async function runExport({ plan, files, music, onProgress }) {
  const url = await moduleUrl('export');
  const engine = await import(/* @vite-ignore */ url);
  try {
    const result = await engine.runExport({ plan, files, music, onProgress });
    api(`/api/export/${plan.token}/done`, { method: 'POST' }).catch(() => {});
    return result;
  } catch (err) {
    // a real failure on this device: ask the server to give the 2 credits back
    let refund = null;
    try { refund = await api(`/api/export/${plan.token}/failed`, { method: 'POST', body: { reason: String(err.message || err).slice(0, 80) } }); } catch (_) { /* keep the original error */ }
    err.refunded = !!(refund && refund.refunded);
    throw err;
  }
}

// ------------------------------------------------------------------------------------------ files kept on this device
const EXPORT_HOURS = 12;

async function exportsDir() {
  if (!navigator.storage || !navigator.storage.getDirectory) return null;
  return navigator.storage.getDirectory();
}

export async function listLocalExports() {
  const dir = await exportsDir();
  if (!dir) return [];
  const rows = [];
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind !== 'file' || !/^jahvi_[A-Za-z0-9-]+\.mp4$/.test(name)) continue;
    const file = await handle.getFile();
    rows.push({ name, size: file.size, modified: file.lastModified, expires: file.lastModified + EXPORT_HOURS * 3600 * 1000 });
  }
  return rows.sort((a, b) => b.modified - a.modified);
}

export async function cleanupLocalExports() {
  const now = Date.now();
  for (const row of await listLocalExports()) if (row.expires < now) await deleteLocalExport(row.name);
}

export async function deleteLocalExport(name) {
  const dir = await exportsDir();
  if (dir) await dir.removeEntry(name).catch(() => {});
}

export async function getLocalExport(name) {
  const dir = await exportsDir();
  return (await dir.getFileHandle(name)).getFile();
}

export function saveFile(file, downloadName) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url; a.download = downloadName || file.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export function expiryText(expires) {
  const left = expires - Date.now();
  if (left <= 0) return 'Expired';
  const h = Math.floor(left / 3600000), m = Math.floor((left % 3600000) / 60000);
  return h > 0 ? `Kept on this device for ${h}h ${m}m more` : `Kept on this device for ${m}m more`;
}
