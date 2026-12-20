// project.js - one upload field for several videos. Every video becomes its own card (swipe left/right)
// with its own timeline for the headshot marks. Nothing is uploaded anywhere: the files stay on the device.
const MAX_DEFAULT = 10;
const rid = (prefix) => prefix + (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '').slice(0, 14) : Math.random().toString(36).slice(2, 16));
const round1 = (x) => Math.round(x * 10) / 10;
const fmt = (s) => { s = Math.max(0, s || 0); const m = Math.floor(s / 60); return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`; };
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

export function mountProject(root, options = {}) {
  const max = options.maxVideos || MAX_DEFAULT;
  const videos = [];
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
        videos.push({ id: rid('v'), file, url, duration, stamps: [], status: '', error: false, busy: false });
      } catch (_) {
        URL.revokeObjectURL(url);
        say(`"${file.name}" can't be read by this browser, so it was not added.`);
      }
    }
    if (skipped) say(`${skipped} video${skipped > 1 ? 's were' : ' was'} already added.`);
    build();
    if (videos.length) go(videos.length > firstNew ? firstNew : current);
    changed();
  }

  async function replaceFile(video, file) {
    if (!file) return;
    const url = URL.createObjectURL(file);
    let duration;
    try { duration = await readDuration(url); } catch (_) { URL.revokeObjectURL(url); say("That video can't be read by this browser."); return; }
    let keep = video.stamps.length > 0 && Math.abs(duration - video.duration) <= 1;
    if (keep) keep = window.confirm('Keep your timeline marks for the new video?');
    URL.revokeObjectURL(video.url);
    Object.assign(video, { file, url, duration, stamps: keep ? video.stamps.filter((t) => t <= duration) : [], status: '', error: false });
    build(); go(videos.indexOf(video)); changed();
  }

  function removeVideo(video) {
    if (video.stamps.length && !window.confirm(`Remove this video and its ${video.stamps.length} mark${video.stamps.length > 1 ? 's' : ''}?`)) return;
    URL.revokeObjectURL(video.url);
    videos.splice(videos.indexOf(video), 1);
    current = Math.min(current, Math.max(0, videos.length - 1));
    build(); go(current); changed();
  }

  // ------------------------------------------------------------------ building the cards
  function build() {
    stage.hidden = videos.length === 0;
    $('pjDrop').hidden = videos.length > 0;
    slides.innerHTML = '';
    dots.innerHTML = '';
    videos.forEach((video, i) => {
      const s = document.createElement('section');
      s.className = 'pj-slide'; s.dataset.id = video.id;
      s.innerHTML = `
        <header class="pj-head">
          <div class="pj-title"><div class="pj-name">${esc(video.file.name)}</div><div class="pj-meta"></div></div>
          <div class="pj-actions"><button type="button" class="pj-btn pj-replace">Replace</button><button type="button" class="pj-btn pj-danger pj-delete">Delete</button></div>
        </header>
        <div class="pj-video"></div>
        <div class="pj-toolbar"><strong>Headshot timeline</strong><span class="pj-time">0.0s</span>
          <button type="button" class="pj-btn pj-find">Find headshots</button><button type="button" class="pj-btn pj-addbar">Add bar</button></div>
        <div class="pj-track"><span class="pj-empty">Add bars at headshot moments</span><i class="pj-playhead"></i></div>
        <p class="pj-status" role="status"></p>
        <ul class="pj-list"></ul>`;
      slides.appendChild(s);
      const dot = document.createElement('button');
      dot.type = 'button'; dot.className = 'pj-dot'; dot.setAttribute('aria-label', `Video ${i + 1}`);
      dot.addEventListener('click', () => go(i));
      dots.appendChild(dot);
      wire(s, video);
    });
    refreshMeta();
  }

  function wire(slide, video) {
    const track = slide.querySelector('.pj-track');
    const time = slide.querySelector('.pj-time');
    const playhead = slide.querySelector('.pj-playhead');
    const el = () => slide.querySelector('video');
    const pos = (t) => `${Math.min(100, Math.max(0, (t / video.duration) * 100))}%`;
    const seek = (t) => { const v = el(); if (v) v.currentTime = Math.max(0, Math.min(video.duration, t)); playhead.style.left = pos(t); time.textContent = `${round1(t)}s`; };
    const tAt = (event) => { const r = track.getBoundingClientRect(); return round1(((event.clientX - r.left) / r.width) * video.duration); };

    slide.querySelector('.pj-replace').addEventListener('click', () => { if (!locked) { replaceTarget = video; replaceInput.value = ''; replaceInput.click(); } });
    slide.querySelector('.pj-delete').addEventListener('click', () => { if (!locked) removeVideo(video); });
    slide.querySelector('.pj-addbar').addEventListener('click', () => {
      const v = el(); const t = round1(v ? v.currentTime : 0);
      if (!video.stamps.some((s) => Math.abs(s - t) < 0.2)) { video.stamps.push(t); video.stamps.sort((a, b) => a - b); }
      draw(); changed();
    });
    slide.querySelector('.pj-find').addEventListener('click', () => { if (!locked && !video.busy && options.onFind) options.onFind(video); });

    // dragging on the empty track scrubs the video; dragging a bar moves that bar. The track keeps its own touches,
    // so scrubbing never swipes the carousel.
    let drag = null;
    track.addEventListener('pointerdown', (event) => {
      if (locked) return;
      const bar = event.target.closest('.pj-bar-mark');
      track.setPointerCapture(event.pointerId);
      drag = { bar: bar ? Number(bar.dataset.i) : -1, moved: false, startX: event.clientX };
      if (!bar) seek(tAt(event));
    });
    track.addEventListener('pointermove', (event) => {
      if (!drag) return;
      if (Math.abs(event.clientX - drag.startX) > 3) drag.moved = true;
      const t = tAt(event);
      if (drag.bar >= 0 && drag.moved) { video.stamps[drag.bar] = Math.max(0, Math.min(video.duration, t)); draw(true); seek(video.stamps[drag.bar]); }
      else if (drag.bar < 0) seek(t);
    });
    const finish = () => {
      if (!drag) return;
      if (drag.bar >= 0) {
        if (drag.moved) { video.stamps = [...new Set(video.stamps.map(round1))].sort((a, b) => a - b); draw(); changed(); }
        else seek(video.stamps[drag.bar]);
      }
      drag = null;
    };
    track.addEventListener('pointerup', finish);
    track.addEventListener('pointercancel', finish);

    slide._seek = seek;
    slide._draw = draw;
    slide._attach = () => {
      if (slide.querySelector('video')) return;
      const v = document.createElement('video');
      v.controls = true; v.playsInline = true; v.preload = 'metadata'; v.src = video.url;
      v.addEventListener('timeupdate', () => { playhead.style.left = pos(v.currentTime); time.textContent = `${round1(v.currentTime)}s`; });
      slide.querySelector('.pj-video').appendChild(v);
    };
    slide._detach = () => { const v = el(); if (v) { v.pause(); v.removeAttribute('src'); v.load(); v.remove(); } };

    function draw(live) {
      track.querySelectorAll('.pj-bar-mark').forEach((b) => b.remove());
      slide.querySelector('.pj-empty').style.display = video.stamps.length ? 'none' : 'grid';
      video.stamps.forEach((t, i) => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'pj-bar-mark'; b.dataset.i = i; b.style.left = pos(t); b.setAttribute('aria-label', `Mark at ${t} seconds`);
        track.appendChild(b);
      });
      const list = slide.querySelector('.pj-list');
      list.innerHTML = '';
      if (!live) video.stamps.forEach((t, i) => {
        const li = document.createElement('li');
        li.innerHTML = `<button type="button" class="pj-go">${t.toFixed(1)}s</button><button type="button" class="pj-x" aria-label="Delete mark">✕</button>`;
        li.querySelector('.pj-go').addEventListener('click', () => seek(t));
        li.querySelector('.pj-x').addEventListener('click', () => { if (locked) return; video.stamps.splice(i, 1); draw(); changed(); });
        list.appendChild(li);
      });
    }
    draw();
  }

  // ------------------------------------------------------------------ moving between cards
  function go(index) {
    if (!videos.length) return;
    current = Math.max(0, Math.min(videos.length - 1, index));
    const target = slides.children[current];
    if (target) slides.scrollTo({ left: target.offsetLeft - slides.offsetLeft, behavior: 'smooth' });
    activate();
  }

  function activate() {
    [...slides.children].forEach((s, i) => (i === current ? s._attach && s._attach() : s._detach && s._detach()));   // only the card on screen holds a video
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
      const slide = slides.children[i];
      if (!slide) return;
      const ready = video.stamps.length > 0;
      slide.querySelector('.pj-meta').textContent = `${fmt(video.duration)} · ${ready ? video.stamps.length + ' mark' + (video.stamps.length > 1 ? 's' : '') : 'needs marks'}`;
      slide.classList.toggle('pj-ready', ready);
      const status = slide.querySelector('.pj-status');
      status.textContent = video.status || '';
      status.classList.toggle('error', !!video.error);
      slide.querySelector('.pj-find').disabled = locked || video.busy;
      slide.querySelector('.pj-find').textContent = video.busy ? 'Finding…' : 'Find headshots';
      slide.querySelector('.pj-addbar').disabled = locked;
      slide._draw && slide._draw();
      dots.children[i] && dots.children[i].classList.toggle('done', ready);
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
    getVideos: () => videos.map((v) => ({ id: v.id, file: v.file, name: v.file.name, duration: v.duration, stamps: [...v.stamps] })),
    getFiles: () => new Map(videos.map((v) => [v.id, v.file])),
    hasVideos: () => videos.length > 0,
    hasStamps: () => videos.some((v) => v.stamps.length > 0),
    setStamps(id, stamps) { const v = byId(id); if (!v) return; v.stamps = [...new Set([...v.stamps, ...stamps.map(round1)])].filter((t) => t >= 0 && t <= v.duration).sort((a, b) => a - b); changed(); },
    setStatus(id, text, isError = false) { const v = byId(id); if (v) { v.status = text; v.error = isError; refreshMeta(); } },
    setBusy(id, busy) { const v = byId(id); if (v) { v.busy = busy; refreshMeta(); } },
    setLocked(value) { locked = value; root.classList.toggle('pj-locked', value); refreshMeta(); },
    clear() { videos.forEach((v) => URL.revokeObjectURL(v.url)); videos.length = 0; current = 0; build(); changed(); },
  };
}
