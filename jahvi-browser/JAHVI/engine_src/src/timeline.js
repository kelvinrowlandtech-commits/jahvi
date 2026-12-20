// timeline.js - turns the server's plan into exact frame and sample boundaries.
// Every clip starts where the previous one ended, so audio and video never drift and no frame is skipped or doubled.
// (Frame k of the montage sits at k / fps. The server decided each clip's start on the OUTPUT timeline, which is
//  what keeps every headshot on its beat.)

export function boundaries(plan, rate) {
  const n = plan.clips.length;
  const b = new Array(n + 1);
  for (let k = 0; k < n; k++) b[k] = Math.round(plan.clips[k].out * rate);
  b[n] = Math.round(plan.length * rate);
  for (let k = 1; k <= n; k++) if (b[k] < b[k - 1]) b[k] = b[k - 1];
  return b;                                  // clip k covers [b[k], b[k+1])
}

// the source time to show for output frame k of a clip
export function sourceTime(clip, frame, fps) {
  return clip.src + Math.max(0, frame / fps - clip.out);
}

// is the headshot effect on at this moment of the clip?
export function inWindow(clip, rel) {
  for (const w of clip.windows) if (rel >= w[0] && rel < w[1]) return true;
  return false;
}

export function titleAlpha(t, title) {
  if (!title || t < 0 || t >= title.seconds) return 0;
  let a = 1;
  if (title.fade_in > 0 && t < title.fade_in) a = Math.min(a, t / title.fade_in);
  const left = title.seconds - t;
  if (title.fade_out > 0 && left < title.fade_out) a = Math.min(a, left / title.fade_out);
  return Math.max(0, Math.min(1, a));
}
