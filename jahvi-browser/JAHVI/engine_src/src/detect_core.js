// detect_core.js - the browser only MEASURES. It crops the marker area, matches it, and reports raw numbers
// (contrast + match scores per window). Whether a window "counts" as a headshot is decided on the server.
// The region, strip and timing numbers arrive from the server when Auto Detect starts (never hardcoded here).

// Python's round(): halves go to the even number
export function pyRound(x) {
  const f = Math.floor(x), diff = x - f;
  if (diff < 0.5) return f;
  if (diff > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}

export function scaleRegion([x1, x2, y1, y2], ref, width, height) {
  return [Math.trunc((x1 * width) / ref[0]), Math.trunc((x2 * width) / ref[0]),
          Math.trunc((y1 * height) / ref[1]), Math.trunc((y2 * height) / ref[1])];
}

// Which moments of the video to look at: first at 0.5 s, then every ~0.3 s (counted in frames)
export function sampleTimes(duration, fps, interval) {
  const total = Math.floor(duration * fps);
  const first = Math.trunc(0.5 * fps);
  const every = Math.max(1, pyRound(fps * interval));
  const times = [];
  for (let f = first; f < total; f += every) times.push(f / fps);
  return times;
}

export class WindowScorer {
  /**
   * cv = OpenCV.js; settings come from the server: {interval, window_seconds, skip_contrast}
   * options.selfMatch: true when the marker box lies inside the search strip. Then the first picture of a window
   * always matches its own template perfectly (exactly 100), so that comparison is not computed.
   */
  constructor(cv, settings, options = {}) {
    this.cv = cv;
    this.skipBelow = Number(settings.skip_contrast) > 0 ? Number(settings.skip_contrast) : 0;
    this.selfMatch = !!options.selfMatch;
    this.samplesPerWindow = Math.trunc(settings.window_seconds / settings.interval) + 1;
    this.interval = settings.interval;
    this.ring = [];          // [{roi: Mat, strip: Mat}]
    this.count = 0;          // samples added so far
    this.windows = [];
    this.result = new cv.Mat();
    this.mean = new cv.Mat();
    this.std = new cv.Mat();
  }

  /** roi and strip are CV_8UC1 Mats; the scorer owns them from here on */
  addSample(roi, strip) {
    this.ring.push({ roi, strip });
    this.count += 1;
    if (this.ring.length > this.samplesPerWindow) {
      const old = this.ring.shift();
      old.roi.delete(); old.strip.delete();
    }
    if (this.ring.length === this.samplesPerWindow) this._score(this.ring, this.count - this.samplesPerWindow);
  }

  /** the windows at the end of the video have fewer frames (3 or more) */
  finish() {
    const n = this.count;
    const lastFull = n - this.samplesPerWindow;
    const tailStart = n - this.ring.length;
    for (let i = Math.max(0, lastFull + 1); i < n - 2; i++) this._score(this.ring.slice(i - tailStart), i);
    this.ring.forEach((s) => { s.roi.delete(); s.strip.delete(); });
    this.ring = [];
    this.result.delete(); this.mean.delete(); this.std.delete();
    return this.windows;
  }

  _score(frames, startIndex) {
    if (frames.length < 3) return;
    const cv = this.cv;
    const template = frames[0].roi;
    if (template.rows === 0 || template.cols === 0 || frames[0].strip.rows < template.rows || frames[0].strip.cols < template.cols) {
      throw new Error('This video is too small for headshot detection.');
    }
    cv.meanStdDev(template, this.mean, this.std);
    const contrast = this.std.data64F[0];
    if (contrast < this.skipBelow) return;               // a flat picture can never count: skip all its comparisons
    const scores = [];
    for (let k = 0; k < frames.length; k++) {
      if (k === 0 && this.selfMatch) { scores.push(100); continue; }
      cv.matchTemplate(frames[k].strip, template, this.result, cv.TM_CCOEFF_NORMED);
      scores.push(cv.minMaxLoc(this.result).maxVal * 100);
    }
    if (!Number.isFinite(contrast) || !scores.every(Number.isFinite)) return;     // such a window can never count
    this.windows.push({ t: Math.round((0.5 + startIndex * this.interval) * 10) / 10, c: contrast, s: scores });
  }
}

// RGBA pixels (from a canvas) -> a grey Mat
export function grayFromRgba(cv, rgba, width, height) {
  const src = cv.matFromArray(height, width, cv.CV_8UC4, rgba);
  const gray = new cv.Mat();
  cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
  src.delete();
  return gray;
}

// OpenCV.js's module object has a .then(), so it must NEVER be awaited or returned from a promise (that hangs).
// This resolves to { cv } instead; use:  const { cv } = await loadOpenCV(module)
export function loadOpenCV(module) {
  return new Promise((resolve) => {
    if (module.Mat) return resolve({ cv: module });
    module.onRuntimeInitialized = () => resolve({ cv: module });
  });
}
