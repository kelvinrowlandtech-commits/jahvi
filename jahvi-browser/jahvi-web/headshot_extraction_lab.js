// headshot_extraction_lab.js - page options only. All cutting / planning decisions come from the server.
import { initStudio } from './studio.js';

const $ = (id) => document.getElementById(id);
const opts = { maxGap: 5, patch: false };

// side menu
const menu = $('menuBtn'), panel = $('sidePanel'), overlay = $('navOverlay');
menu?.addEventListener('click', () => { panel?.classList.add('open'); overlay?.classList.add('open'); });
overlay?.addEventListener('click', () => { panel?.classList.remove('open'); overlay?.classList.remove('open'); });

// max gap chips + custom value
const gapButtons = [...document.querySelectorAll('.gap-btn')];
const custom = $('customGapInput');
const markGap = (value) => gapButtons.forEach((b) => b.classList.toggle('active', Number(b.dataset.gap) === value));
gapButtons.forEach((b) => b.addEventListener('click', () => { opts.maxGap = Number(b.dataset.gap); if (custom) custom.value = ''; markGap(opts.maxGap); }));
custom?.addEventListener('input', () => { const v = Number(custom.value); if (Number.isFinite(v) && v > 0) { opts.maxGap = v; markGap(-1); } });
markGap(5);

// gap behaviour: maximum gap (cuts) or exact gap (patched)
const patchButtons = [...document.querySelectorAll('[data-patch]')];
patchButtons.forEach((b) => b.addEventListener('click', () => {
  opts.patch = b.dataset.patch === 'true';
  patchButtons.forEach((x) => x.classList.toggle('active', x === b));
}));

initStudio({
  page: 'extraction', effects: 'none', msgNoVideo: 'Add your videos', msgReady: 'Ready to extract',
  collect: () => ({ max_gap: opts.maxGap, patch: opts.patch }),
  onResult: (plan) => {
    const stat = $('resultStat');
    if (stat) { stat.textContent = `${Math.round(plan.length)}s final video`; stat.style.display = 'block'; }
  },
});
