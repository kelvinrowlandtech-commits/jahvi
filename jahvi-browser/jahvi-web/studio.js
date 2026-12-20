// studio.js - the controller shared by the Dashboard, Beat Sync Lab and Extraction Lab.
// It wires the page together (cards, effects, ratio, Generate) and talks to the server for every decision.
import { mountProject } from './project.js';
import {
  analyzeSong, api, cleanupLocalExports, detectVideo, deviceCheck, makePlan, runExport, saveFile, startDetection,
} from './engine_client.js';

const $ = (id) => document.getElementById(id);
const fmtClock = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

export function initStudio(cfg) {
  const state = { effectIds: [], ratio: '9:16', busy: false, holdClock: null };
  const generateButtons = [$('generateBtn'), $('generateBtnDesktop')].filter(Boolean);
  const statusLabels = [$('ctaStatus'), $('ctaStatusDesktop')].filter(Boolean);
  const say = (msg) => statusLabels.forEach((l) => { l.textContent = msg; });
  const check = deviceCheck();
  const buttonLabel = generateButtons[0] ? generateButtons[0].textContent.trim() : 'Generate montage';

  // ---------------------------------------------------------------- the cards
  const project = mountProject($('projectRoot'), { onFind: findHeadshots });
  const note = document.createElement('p');
  note.className = 'pj-note';
  note.textContent = 'Find headshots holds 2 credits for 30 minutes. They are applied to your export, or kept if you don\'t export in time.';
  $('projectRoot').after(note);

  // ---------------------------------------------------------------- credits + the 30-minute hold chip
  const chip = document.createElement('div');
  chip.id = 'holdChip'; chip.className = 'hold-chip'; chip.hidden = true;
  const anchor = document.querySelector('.top-row') || document.querySelector('.topbar');
  if (anchor) anchor.after(chip);

  function showHold(hold) {
    clearInterval(state.holdClock);
    if (!hold) { chip.hidden = true; return; }
    const skew = Date.parse(hold.server_now) - Date.now();          // the server's clock decides the deadline
    const deadline = Date.parse(hold.expires_at);
    const tick = () => {
      const left = deadline - (Date.now() + skew);
      if (left <= 0) {
        clearInterval(state.holdClock);
        chip.className = 'hold-chip expired'; chip.hidden = false;
        chip.textContent = 'Your held credits were used for detection. Your marks are still here, and exporting now costs 2 credits.';
        setTimeout(() => { chip.hidden = true; }, 15000);
        return;
      }
      chip.hidden = false;
      chip.className = 'hold-chip' + (left <= 300000 ? ' urgent' : left <= 600000 ? ' warn' : '');
      chip.textContent = `${hold.credits} credits held · export within ${fmtClock(left)}` + (left <= 600000 ? ' — export now to use them' : '');
    };
    tick();
    state.holdClock = setInterval(tick, 1000);
  }
  const refreshAccount = async () => {
    const user = await window.JahviAuth.loadUserAndCredits().catch(() => null);
    if (user) showHold(user.hold);
    return user;
  };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshAccount(); });

  // ---------------------------------------------------------------- effects
  async function loadEffects() {
    const rowEl = $('effectClassRow');
    if (cfg.effects === 'none' || !rowEl) return;
    const status = $('effectLoadStatus');
    const setStatus = (m, err = false) => { if (status) { status.textContent = m; status.classList.toggle('error', err); } };
    setStatus('Loading effects…');
    try {
      const { classes } = await api('/api/effects');
      window.JahviEffectPicker.render(rowEl, $('effectFavoritesRow'), $('effectSearchInput'), $('effectRefreshBtn'), classes,
        () => state.effectIds,
        (classId, box) => {
          if (cfg.effects === 'single') {
            state.effectIds = [classId];
            document.querySelectorAll('.effect-class').forEach((b) => b.classList.toggle('selected', b.dataset.classId === String(classId)));
          } else {
            const i = state.effectIds.indexOf(classId);
            if (i >= 0) state.effectIds.splice(i, 1); else state.effectIds.push(classId);
            if (box) box.classList.toggle('selected', i < 0);
          }
          refreshButtons();
        });
      setStatus('Effects loaded.');
    } catch (err) { setStatus(err.message || 'Could not load effects.', true); }
  }
  $('reloadEffectsBtn')?.addEventListener('click', loadEffects);

  // ---------------------------------------------------------------- ratio
  const ratioButtons = [...document.querySelectorAll('.ratio-btn')];
  const pickRatio = (value) => { state.ratio = value; ratioButtons.forEach((b) => b.classList.toggle('active', b.dataset.ratio === value)); };
  ratioButtons.forEach((b) => b.addEventListener('click', () => pickRatio(b.dataset.ratio)));
  pickRatio('9:16');

  // ---------------------------------------------------------------- what the Generate button says
  function reason() {
    if (!check.ok) return check.problems[0];
    if (!project.hasVideos()) return cfg.msgNoVideo || 'Add your videos';
    if (!project.hasStamps()) return 'Add at least one timeline bar';
    if (cfg.effects !== 'none' && !state.effectIds.length) return 'Choose an effect';
    return (cfg.extraReason && cfg.extraReason()) || '';
  }
  function refreshButtons() {
    const why = reason();
    generateButtons.forEach((b) => { b.disabled = state.busy || !!why; });
    if (!state.busy) say(why || cfg.msgReady || 'Ready to generate');
  }
  window.addEventListener('jahvi:timelinechange', refreshButtons);

  // ---------------------------------------------------------------- Auto Detect
  async function findHeadshots(video) {
    if (state.busy) return;
    if (!check.ok) { project.setStatus(video.id, check.problems[0], true); return; }
    project.setBusy(video.id, true);
    project.setStatus(video.id, 'Getting ready…');
    try {
      const start = await startDetection(project.projectId, [video]);
      showHold(start.hold);
      refreshAccount();
      project.setStatus(video.id, 'Loading the detection tool…');
      const result = await detectVideo(project.projectId, video, start.settings,
        (p) => project.setStatus(video.id, `Looking for headshots… ${Math.round(p * 100)}%`));
      project.setStamps(video.id, result.timestamps);
      project.setStatus(video.id, result.count ? `Found ${result.count} headshot${result.count > 1 ? 's' : ''}. Check the bars, then export.` : 'No headshots were found. You can add bars by hand.');
      if (result.expires_at) showHold({ credits: 2, expires_at: result.expires_at, server_now: result.server_now });
    } catch (err) {
      project.setStatus(video.id, err.message || 'Detection failed.', true);
    } finally {
      project.setBusy(video.id, false);
    }
  }

  // ---------------------------------------------------------------- preview / progress panel
  const ui = {
    idle: $('previewIdle'), processing: $('previewProcessing'), video: $('previewVideo'), error: $('previewError'),
    circle: $('circleFill'), label: $('circleLabel'), sub: $('processingSub'), actions: $('resultActions'),
  };
  const progress = (pct) => {
    const p = Math.max(0, Math.min(100, pct));
    ui.circle?.style.setProperty('--progress-percent', p);
    if (ui.label) ui.label.textContent = `${Math.round(p)}%`;
  };
  const panel = (which) => {
    ['idle', 'processing', 'video', 'error'].forEach((k) => { if (ui[k]) ui[k].style.display = 'none'; });
    if (ui.actions) ui.actions.style.display = 'none';
    if (which === 'processing') ui.processing.style.display = 'flex';
    if (which === 'video') ui.video.style.display = 'block';
    if (which === 'error') { ui.idle.style.display = 'flex'; ui.error.style.display = 'block'; }
    if (which === 'idle') ui.idle.style.display = 'flex';
  };
  const stage = (text) => { if (ui.sub) ui.sub.textContent = text; say(text); cfg.onLog && cfg.onLog(text); };
  let previewUrl = null;

  // ---------------------------------------------------------------- Generate
  async function generate() {
    if (state.busy || reason()) return;
    state.busy = true;
    generateButtons.forEach((b) => { b.disabled = true; b.textContent = 'Working…'; });
    project.setLocked(true);
    panel('processing'); progress(0);
    try {
      const videos = project.getVideos();
      const music = cfg.getMusicFile ? cfg.getMusicFile() : null;
      let beatId = null;
      if (cfg.needsMusic) {
        stage('Listening to your song…');
        const beats = await analyzeSong(music, (p) => progress(p * 18));
        beatId = beats.beat_id;
        cfg.onLog && cfg.onLog(`${beats.count} strong beats found`);
      }
      stage('Planning your edit…');
      progress(20);
      const plan = await makePlan({
        page: cfg.page, project_id: project.projectId, ratio: state.ratio,
        videos: videos.map((v) => ({ id: v.id, duration: v.duration, fps: 0, stamps: v.stamps })),
        effect_class_ids: cfg.effects === 'none' ? [] : state.effectIds,
        beat_id: beatId, ...(cfg.collect ? cfg.collect() : {}),
      });
      refreshAccount();
      stage('Making your video on this device…');
      const result = await runExport({
        plan, files: project.getFiles(), music,
        onProgress: ({ done, total }) => progress(22 + (done / total) * 76),
      });
      progress(100);
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = URL.createObjectURL(result.file);
      ui.video.src = previewUrl; ui.video.load();
      panel('video');
      if (ui.actions) {
        ui.actions.style.display = 'block';
        const expiry = $('expiryNote'); if (expiry) expiry.textContent = 'Saved on this device for 12 hours (see My videos).';
        const button = $('downloadBtn');
        if (button) button.onclick = () => saveFile(result.file, 'jahvi-montage.mp4');
      }
      const extra = [...(plan.warnings || []), ...(result.warnings || [])];
      cfg.onResult && cfg.onResult(plan, result);
      project.newProject();                                   // the next montage is a new project (and a new detection hold)
      say(extra.length ? `Done — ${extra[0]}` : 'Done — generate again anytime');
    } catch (err) {
      panel('error');
      ui.error.textContent = (err.message || 'Something went wrong.') + (err.refunded ? ' Your 2 credits were returned.' : '');
      say('Something went wrong');
      refreshAccount();
    } finally {
      state.busy = false;
      project.setLocked(false);
      generateButtons.forEach((b) => { b.textContent = cfg.buttonText || buttonLabel; });
      if (cfg.onDone) cfg.onDone();
      refreshButtons();
    }
  }
  generateButtons.forEach((b) => b.addEventListener('click', generate));

  // ---------------------------------------------------------------- start
  panel('idle');
  refreshButtons();
  cleanupLocalExports().catch(() => {});
  window.JahviAuth.initialize().then(async (user) => {
    if (!user) { window.location.replace('login.html'); return; }
    showHold(user.hold);
    await loadEffects();
    refreshButtons();
  }).catch((err) => console.error('Could not start:', err));

  return { project, state, refreshButtons, say };
}
