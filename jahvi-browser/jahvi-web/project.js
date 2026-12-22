// project.js - one upload field for several videos. Every video becomes its own swipeable card.
// Each card holds the ORIGINAL Jahvi preview (Replace / Delete under the video) and the ORIGINAL timeline:
// draggable bars that stop at their neighbours, wheel / arrow-key nudging, and the list with  -  +  step size,
// time box and delete. Nothing is uploaded: the files stay on the device.
const MAX_DEFAULT = 10;
const rid = (prefix) => prefix + (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '').slice(0, 14) : Math.random().toString(36).slice(2, 16));
const fmtLen = (s) => { s = Math.max(0, s || 0); const m = Math.floor(s / 60); return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`; };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function readDuration(url) {
  return new Promise((resolve, reject) => {
    const v = document.createElement('video');
    v.preload = 'metadata'; v.muted = true;
    const done = (fn, arg) => { v.removeAttribute('src'); v.load(); fn(arg); };
    v.onloadedmetadata = () => (Number.isFinite(v.duration) && v.duration > 0 ? done(resolve, v.duration) : done(reject, new Error('no duration')));
    v.onerror = () => done(reject, new Error('unreadable'));
    v.src = url;
  });
}

// ====================================================================================================
// The original timeline (from timeline.js), made so that every card has its own copy.
// ====================================================================================================
function createTimeline(card, duration, onChange) {
  const state = { timestamps: [], stepSizes: [], duration, activeIndex: -1, dragging: false };
  const track = card.querySelector('.timeline-track');
  const emptyLabel = card.querySelector('.timeline-empty');
  const addButton = card.querySelector('.js-add-bar');
  const currentTimeLabel = card.querySelector('.timeline-time');
  const list = card.querySelector('.timestamp-list');
  let video = null;                       // the card's <video>, only present while the card is on screen
  let videoListeners = [];
  let pendingVideoSeek = null;

  const emitChange = () => onChange();
  const clampTime = (value) => Math.max(0, Math.min(state.duration || 0, value));
  const formatTime = (value) => {
    const minutes = Math.floor(value / 60);
    const seconds = value - minutes * 60;
    return `${String(minutes).padStart(2, '0')}:${seconds.toFixed(2).padStart(5, '0')}`;
  };

  function applyPendingVideoSeek() {
    if (!video || pendingVideoSeek === null || video.seeking) return;
    const target = pendingVideoSeek;
    pendingVideoSeek = null;
    if (Math.abs(video.currentTime - target) > 0.001) video.currentTime = target;
  }
  function requestVideoSeek(timestamp) {
    pendingVideoSeek = clampTime(timestamp);
    applyPendingVideoSeek();
  }
  const getNeighborBoundaries = (index) => ({ previous: state.timestamps[index - 1], next: state.timestamps[index + 1] });

  function setTimestampAtIndex(index, nextValue, { seek = true, rerender = true } = {}) {
    const parsedValue = Number(nextValue);
    if (!Number.isFinite(parsedValue)) return false;
    const candidate = clampTime(parsedValue);
    const { previous, next } = getNeighborBoundaries(index);
    if ((previous !== undefined && candidate <= previous) || (next !== undefined && candidate >= next)) {
      window.alert('This timestamp cannot pass the neighboring bar.');
      return false;
    }
    state.timestamps[index] = candidate;
    state.activeIndex = index;
    if (rerender) render();
    if (seek) seekTo(candidate);
    emitChange();
    return true;
  }

  function selectMarker(index) {
    state.activeIndex = index;
    track.querySelectorAll('.timeline-bar').forEach((bar, barIndex) => bar.classList.toggle('active', barIndex === index));
    list.querySelectorAll('.timestamp-item').forEach((item, itemIndex) => item.classList.toggle('active', itemIndex === index));
  }

  function updateMarkerDisplay(index) {
    const timestamp = state.timestamps[index];
    const bar = track.querySelectorAll('.timeline-bar')[index];
    const item = list.children[index];
    if (bar) {
      bar.style.left = `${state.duration ? (timestamp / state.duration) * 100 : 0}%`;
      bar.title = `${timestamp.toFixed(2)}s | scroll to adjust`;
      bar.setAttribute('aria-label', `Headshot at ${timestamp.toFixed(2)} seconds`);
    }
    if (item) {
      item.querySelector('.timestamp-jump').textContent = formatTime(timestamp);
      item.querySelector('.timestamp-input').value = timestamp.toFixed(2);
      item.querySelector('.timestamp-delete').setAttribute('aria-label', `Delete headshot at ${formatTime(timestamp)}`);
    }
    selectMarker(index);
  }

  function render() {
    track.querySelectorAll('.timeline-bar').forEach((bar) => bar.remove());
    if (emptyLabel) emptyLabel.style.display = state.timestamps.length ? 'none' : 'block';

    state.timestamps.forEach((timestamp, index) => {
      const bar = document.createElement('button');
      bar.type = 'button';
      bar.className = `timeline-bar${index === state.activeIndex ? ' active' : ''}`;
      bar.style.left = `${state.duration ? (timestamp / state.duration) * 100 : 0}%`;
      bar.title = `${timestamp.toFixed(2)}s | scroll to adjust`;
      bar.setAttribute('aria-label', `Headshot at ${timestamp.toFixed(2)} seconds. Use the mouse wheel to adjust.`);
      bar.addEventListener('pointerdown', (event) => beginDrag(event, index));
      bar.addEventListener('click', () => selectMarker(index));
      bar.addEventListener('wheel', (event) => {
        event.preventDefault();
        const step = Number(list.children[index]?.querySelector('.timestamp-step-select')?.value || state.stepSizes[index] || 0.4);
        adjustTimestamp(index, (event.deltaY < 0 ? -1 : 1) * step);
      }, { passive: false });
      bar.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        const step = Number(list.children[index]?.querySelector('.timestamp-step-select')?.value || state.stepSizes[index] || 0.4);
        adjustTimestamp(index, (event.key === 'ArrowLeft' ? -1 : 1) * step);
      });
      track.appendChild(bar);
    });

    list.replaceChildren();
    state.timestamps.forEach((timestamp, index) => {
      const item = document.createElement('li');
      item.className = `timestamp-item${index === state.activeIndex ? ' active' : ''}`;
      item.innerHTML = `<span class="timestamp-label">Bar ${index + 1}</span><button type="button" class="timestamp-step timestamp-step-back" aria-label="Move headshot backward">-</button><button type="button" class="timestamp-jump">${formatTime(timestamp)}</button><label class="timestamp-field"><span>Time (s)</span><input type="number" class="timestamp-input" min="0" step="0.01" value="${timestamp.toFixed(2)}" aria-label="Headshot time in seconds" /></label><select class="timestamp-step-select" aria-label="Timestamp adjustment"><option value="0.5">0.5s</option><option value="0.3">0.3s</option><option value="0.2">0.2s</option><option value="0.1">0.1s</option><option value="0.4">0.4s</option><option value="0.01">0.01s</option><option value="0.02">0.02s</option></select><button type="button" class="timestamp-step timestamp-step-forward" aria-label="Move headshot forward">+</button><button type="button" class="timestamp-delete" aria-label="Delete headshot at ${formatTime(timestamp)}">×</button>`;
      const stepSelect = item.querySelector('.timestamp-step-select');
      const timestampInput = item.querySelector('.timestamp-input');
      stepSelect.value = state.stepSizes[index] || '0.4';
      stepSelect.addEventListener('change', () => { state.stepSizes[index] = stepSelect.value; });
      item.querySelector('.timestamp-jump').addEventListener('click', () => seekTo(timestamp));
      timestampInput.addEventListener('change', (event) => {
        const nextValue = Number(event.target.value);
        if (!Number.isFinite(nextValue)) { event.target.value = timestamp.toFixed(2); return; }
        setTimestampAtIndex(index, nextValue, { seek: false, rerender: true });
      });
      item.querySelector('.timestamp-step-back').addEventListener('click', (event) => {
        event.stopPropagation();
        adjustTimestamp(index, -Number(item.querySelector('.timestamp-step-select').value), { seek: true });
      });
      item.querySelector('.timestamp-step-forward').addEventListener('click', (event) => {
        event.stopPropagation();
        adjustTimestamp(index, Number(item.querySelector('.timestamp-step-select').value), { seek: true });
      });
      item.querySelector('.timestamp-delete').addEventListener('click', () => {
        state.timestamps.splice(index, 1);
        state.stepSizes.splice(index, 1);
        state.activeIndex = -1;
        render();
        emitChange();
      });
      list.appendChild(item);
    });
  }

  function seekTo(timestamp) {
    if (!video) return;
    video.pause();
    requestVideoSeek(timestamp);
    if (pendingVideoSeek === null && !video.seeking) updateActive(video.currentTime);
  }

  function adjustTimestamp(index, delta, { seek = false } = {}) {
    if (setTimestampAtIndex(index, state.timestamps[index] + delta, { seek, rerender: false })) updateMarkerDisplay(index);
  }

  function beginDrag(event, index) {
    event.preventDefault();
    const bar = event.currentTarget;
    const pointerId = event.pointerId;
    let changed = false;
    state.dragging = true;
    selectMarker(index);
    bar.setPointerCapture(pointerId);

    const updateAtClientX = (clientX) => {
      const rect = track.getBoundingClientRect();
      if (!rect.width) return;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const candidate = Number((ratio * state.duration).toFixed(3));
      const { previous, next } = getNeighborBoundaries(index);
      if ((previous !== undefined && candidate <= previous) || (next !== undefined && candidate >= next)
        || Math.abs(candidate - state.timestamps[index]) < 0.001) return false;
      if (video) video.pause();
      state.timestamps[index] = candidate;
      updateMarkerDisplay(index);
      requestVideoSeek(candidate);
      changed = true;
      return true;
    };
    const move = (moveEvent) => updateAtClientX(moveEvent.clientX);
    const end = (endEvent) => {
      if (endEvent.type === 'pointerup') updateAtClientX(endEvent.clientX);
      bar.removeEventListener('pointermove', move);
      bar.removeEventListener('pointerup', end);
      bar.removeEventListener('pointercancel', end);
      if (bar.hasPointerCapture(pointerId)) bar.releasePointerCapture(pointerId);
      state.dragging = false;
      if (changed) { render(); applyPendingVideoSeek(); emitChange(); }
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', end);
    bar.addEventListener('pointercancel', end);
  }

  function updateActive(currentTime) {
    currentTimeLabel.textContent = `${currentTime.toFixed(2)}s`;
    if (state.dragging) return;
    let nextIndex = -1;
    let nearestDistance = 0.2;
    state.timestamps.forEach((timestamp, index) => {
      const distance = Math.abs(timestamp - currentTime);
      if (distance <= nearestDistance) { nearestDistance = distance; nextIndex = index; }
    });
    if (nextIndex !== state.activeIndex) { state.activeIndex = nextIndex; render(); }
  }

  addButton.addEventListener('click', () => {
    if (!state.duration || !video) return;
    const timestamp = Number(video.currentTime.toFixed(2));
    if (state.timestamps.some((existing) => Math.abs(existing - timestamp) < 0.05)) return;
    const insertIndex = state.timestamps.findIndex((existing) => existing > timestamp);
    const targetIndex = insertIndex === -1 ? state.timestamps.length : insertIndex;
    state.timestamps.splice(targetIndex, 0, timestamp);
    state.stepSizes.splice(targetIndex, 0, '0.4');
    state.activeIndex = targetIndex;
    render();
    emitChange();
  });

  const listen = (type, fn) => { video.addEventListener(type, fn); videoListeners.push([type, fn]); };
  render();

  return {
    bindVideo(el) {
      this.unbindVideo();
      video = el;
      listen('timeupdate', () => updateActive(video.currentTime));
      listen('seeking', () => updateActive(video.currentTime));
      listen('seeked', () => { applyPendingVideoSeek(); if (pendingVideoSeek === null && !video.seeking) updateActive(video.currentTime); });
    },
    unbindVideo() {
      if (video) videoListeners.forEach(([type, fn]) => video.removeEventListener(type, fn));
      videoListeners = []; video = null; pendingVideoSeek = null;
    },
    hasTimestamps: () => state.timestamps.length > 0,
    getTimestamps: () => [...state.timestamps],
    setDuration(next) { state.duration = next; addButton.disabled = !next; },
    setTimestamps(timestamps) {
      if (!Array.isArray(timestamps)) return false;
      state.timestamps = [...new Set(timestamps.map(Number).filter(Number.isFinite).map(clampTime).map((t) => Number(t.toFixed(3))))].sort((a, b) => a - b);
      state.stepSizes = state.timestamps.map(() => '0.4');
      state.activeIndex = -1;
      render();
      emitChange();
      return true;
    },
    clear() { state.timestamps = []; state.stepSizes = []; state.activeIndex = -1; render(); emitChange(); },
  };
}

// ====================================================================================================
// The project: one upload field, one swipeable card per video
// ====================================================================================================
export function mountProject(root, options = {}) {
  const max = options.maxVideos || MAX_DEFAULT;
  const videos = [];                    // { id, file, url, duration, slide, timeline, status, error, busy }
  let projectId = rid('p');
  let current = 0;
  let locked = false;
  let replaceTarget = null;

  root.innerHTML = `
    <div class="pj">
      <label class="pj-drop" id="pjDrop">
        <input type="file" accept="video/*" multiple hidden id="pjInput">
        <strong>Add your videos</strong>
        <span>Tap to choose one or more, or drop them here (up to ${max}). They stay on your device.</span>
      </label>
      <input type="file" accept="video/*" hidden id="pjReplaceInput">
      <div class="pj-stage" id="pjStage" hidden>
        <div class="pj-bar">
          <span class="pj-count" id="pjCount"></span>
          <span class="pj-hint">Swipe to move between videos</span>
          <span class="pj-nav"><button type="button" class="pj-arrow" id="pjPrev" aria-label="Previous video">‹</button><button type="button" class="pj-arrow" id="pjNext" aria-label="Next video">›</button></span>
        </div>
        <div class="pj-slides" id="pjSlides"></div>
        <div class="pj-dots" id="pjDots"></div>
        <button type="button" class="pj-more" id="pjMore">+ Add more videos</button>
        <p class="pj-note" id="pjNote" role="status"></p>
      </div>
    </div>`;
  const $ = (id) => root.querySelector('#' + id);
  const input = $('pjInput'), replaceInput = $('pjReplaceInput'), stage = $('pjStage'), slides = $('pjSlides'), dots = $('pjDots'), note = $('pjNote');
  const count = document.getElementById('clipCount');

  const changed = () => { refreshMeta(); window.dispatchEvent(new Event('jahvi:timelinechange')); };
  const say = (text) => { note.textContent = text || ''; };
  const byId = (id) => videos.find((v) => v.id === id);

  // ------------------------------------------------------------------ adding / replacing / deleting
  async function addFiles(fileList) {
    const files = [...fileList].filter((f) => f.type.startsWith('video/') || /\.(mp4|mov|m4v|webm|mkv)$/i.test(f.name));
    if (!files.length) { say('Please choose video files.'); return; }
    let skipped = 0;
    const firstNew = videos.length;
    for (const file of files) {
      if (videos.length >= max) { say(`You can add up to ${max} videos in one montage.`); break; }
      if (videos.some((v) => v.file.name === file.name && v.file.size === file.size && v.file.lastModified === file.lastModified)) { skipped += 1; continue; }
      const url = URL.createObjectURL(file);
      try {
        const duration = await readDuration(url);
        const video = { id: rid('v'), file, url, duration, status: '', error: false, busy: false };
        buildCard(video);
        videos.push(video);
      } catch (_) {
        URL.revokeObjectURL(url);
        say(`"${file.name}" can't be read by this browser, so it was not added.`);
      }
    }
    if (skipped) say(`${skipped} video${skipped > 1 ? 's were' : ' was'} already added.`);
    layout();
    if (videos.length) go(videos.length > firstNew ? firstNew : current);
    changed();
  }

  async function replaceFile(video, file) {
    if (!file) return;
    const url = URL.createObjectURL(file);
    let duration;
    try { duration = await readDuration(url); } catch (_) { URL.revokeObjectURL(url); say("That video can't be read by this browser."); return; }
    const old = video.timeline.getTimestamps();
    let keep = old.length > 0 && Math.abs(duration - video.duration) <= 1;
    if (keep) keep = window.confirm('Keep your timeline marks for the new video?');
    URL.revokeObjectURL(video.url);
    Object.assign(video, { file, url, duration, status: '', error: false });
    video.slide.querySelector('.pj-name').textContent = file.name;
    video.timeline.setDuration(duration);
    video.timeline.setTimestamps(keep ? old.filter((t) => t <= duration) : []);
    const player = video.slide.querySelector('video');
    if (player) player.src = url;
    go(videos.indexOf(video)); changed();
  }

  function removeVideo(video) {
    const marks = video.timeline.getTimestamps().length;
    if (marks && !window.confirm(`Remove this video and its ${marks} mark${marks > 1 ? 's' : ''}?`)) return;
    video.timeline.unbindVideo();
    URL.revokeObjectURL(video.url);
    video.slide.remove();
    videos.splice(videos.indexOf(video), 1);
    current = Math.min(current, Math.max(0, videos.length - 1));
    layout(); go(current); changed();
  }

  // ------------------------------------------------------------------ one card
  function buildCard(video) {
    const s = document.createElement('section');
    s.className = 'pj-slide'; s.dataset.id = video.id;
    s.innerHTML = `
      <header class="pj-head"><div class="pj-title"><div class="pj-name">${esc(video.file.name)}</div><div class="pj-meta"></div></div></header>
      <div class="video-preview-card">
        <div class="video-preview-actions">
          <button type="button" class="preview-action-btn pj-replace">Replace</button>
          <button type="button" class="preview-action-btn preview-action-danger pj-delete">Delete</button>
        </div>
      </div>
      <div class="timeline-section">
        <div class="timeline-toolbar">
          <strong>Headshot timeline</strong>
          <span class="timeline-time">0.00s</span>
          <button class="timeline-add js-detect" type="button">Find headshots</button>
          <button class="timeline-add js-add-bar" type="button">Add bar</button>
        </div>
        <div class="timeline-track"><span class="timeline-empty">Add bars at headshot moments</span></div>
        <p class="headshot-detection-status" role="status" aria-live="polite"></p>
        <ul class="timestamp-list" aria-label="Headshot timestamps"></ul>
      </div>`;
    slides.appendChild(s);
    video.slide = s;
    video.timeline = createTimeline(s, video.duration, changed);
    s.querySelector('.pj-replace').addEventListener('click', () => { if (!locked) { replaceTarget = video; replaceInput.value = ''; replaceInput.click(); } });
    s.querySelector('.pj-delete').addEventListener('click', () => { if (!locked) removeVideo(video); });
    s.querySelector('.js-detect').addEventListener('click', () => { if (!locked && !video.busy && options.onFind) options.onFind(video); });
  }

  // dots + counters, after cards were added or removed
  function layout() {
    stage.hidden = videos.length === 0;
    $('pjDrop').hidden = videos.length > 0;
    dots.innerHTML = '';
    videos.forEach((video, i) => {
      const dot = document.createElement('button');
      dot.type = 'button'; dot.className = 'pj-dot'; dot.setAttribute('aria-label', `Video ${i + 1}`);
      dot.addEventListener('click', () => go(i));
      dots.appendChild(dot);
    });
    refreshMeta();
  }

  // ------------------------------------------------------------------ moving between cards
  function go(index) {
    if (!videos.length) return;
    current = Math.max(0, Math.min(videos.length - 1, index));
    const target = videos[current].slide;
    slides.scrollTo({ left: target.offsetLeft - slides.offsetLeft, behavior: 'smooth' });
    activate();
  }

  function activate() {
    videos.forEach((video, i) => {
      const card = video.slide.querySelector('.video-preview-card');
      const existing = card.querySelector('video');
      if (i === current) {
        if (existing) return;
        const v = document.createElement('video');                     // only the card on screen holds a video
        v.className = 'video-preview-player'; v.controls = true; v.playsInline = true; v.preload = 'metadata'; v.src = video.url;
        card.insertBefore(v, card.firstChild);
        video.timeline.bindVideo(v);
      } else if (existing) {
        video.timeline.unbindVideo();
        existing.pause(); existing.removeAttribute('src'); existing.load(); existing.remove();
      }
    });
    [...dots.children].forEach((d, i) => d.classList.toggle('on', i === current));
    $('pjPrev').disabled = current <= 0;
    $('pjNext').disabled = current >= videos.length - 1;
    refreshMeta();
  }

  let settle = 0;
  slides.addEventListener('scroll', () => {
    clearTimeout(settle);
    settle = setTimeout(() => {
      const width = slides.clientWidth || 1;
      const i = Math.round(slides.scrollLeft / width);
      if (i !== current && i >= 0 && i < videos.length) { current = i; activate(); }
    }, 90);
  });
  $('pjPrev').addEventListener('click', () => go(current - 1));
  $('pjNext').addEventListener('click', () => go(current + 1));

  function refreshMeta() {
    if (count) count.textContent = `${videos.length} / ${max}`;
    $('pjCount').textContent = videos.length ? `Video ${current + 1} of ${videos.length}` : '';
    videos.forEach((video, i) => {
      const slide = video.slide;
      const marks = video.timeline.getTimestamps().length;
      slide.querySelector('.pj-meta').textContent = `${fmtLen(video.duration)} · ${marks ? marks + ' mark' + (marks > 1 ? 's' : '') : 'needs marks'}`;
      slide.classList.toggle('pj-ready', marks > 0);
      const status = slide.querySelector('.headshot-detection-status');
      status.textContent = video.status || '';
      status.classList.toggle('error', !!video.error);
      const detect = slide.querySelector('.js-detect');
      detect.disabled = locked || video.busy || !video.duration;
      detect.textContent = video.busy ? 'Detecting…' : 'Find headshots';
      slide.querySelector('.js-add-bar').disabled = locked || !video.duration;
      if (dots.children[i]) dots.children[i].classList.toggle('done', marks > 0);
    });
  }

  // ------------------------------------------------------------------ wiring the upload field
  input.addEventListener('change', () => { addFiles(input.files); input.value = ''; });
  replaceInput.addEventListener('change', () => { const f = replaceInput.files[0]; if (f && replaceTarget) replaceFile(replaceTarget, f); });
  $('pjMore').addEventListener('click', () => { if (!locked) input.click(); });
  const drop = $('pjDrop');
  ['dragenter', 'dragover'].forEach((e) => drop.addEventListener(e, (ev) => { ev.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((e) => drop.addEventListener(e, (ev) => { ev.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (ev) => addFiles(ev.dataTransfer.files));

  return {
    get projectId() { return projectId; },
    newProject() { projectId = rid('p'); },
    getVideos: () => videos.map((v) => ({ id: v.id, file: v.file, name: v.file.name, duration: v.duration, stamps: v.timeline.getTimestamps() })),
    getFiles: () => new Map(videos.map((v) => [v.id, v.file])),
    hasVideos: () => videos.length > 0,
    hasStamps: () => videos.some((v) => v.timeline.hasTimestamps()),
    setStamps(id, stamps) { const v = byId(id); if (v) v.timeline.setTimestamps(stamps); },        // like the original: detection replaces the bars
    setStatus(id, text, isError = false) { const v = byId(id); if (v) { v.status = text; v.error = isError; refreshMeta(); } },
    setBusy(id, busy) { const v = byId(id); if (v) { v.busy = busy; refreshMeta(); } },
    setLocked(value) { locked = value; root.classList.toggle('pj-locked', value); refreshMeta(); },
    clear() { videos.forEach((v) => { v.timeline.unbindVideo(); URL.revokeObjectURL(v.url); }); videos.length = 0; slides.innerHTML = ''; current = 0; layout(); changed(); },
  };
}
