// dashboard.js - page options only. All cutting / planning decisions come from the server.
import { initStudio } from './studio.js';

const $ = (id) => document.getElementById(id);
const gap = { mode: 'normal', value: 3 };

$('bslCard')?.querySelector('.bsl-icon')?.insertAdjacentHTML('beforeend',
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h3l2-7 4 14 3-11 2 4h4"/></svg>');
$('bslCard')?.addEventListener('click', () => { window.location.href = 'beat_sync_lab.html'; });

const modeButtons = [...document.querySelectorAll('.mode-btn')];
const customRow = $('gapCustomRow');
function pickMode(mode) {
  gap.mode = mode;
  if (customRow) customRow.style.display = mode === 'maximum' || mode === 'exact' ? 'flex' : 'none';
  modeButtons.forEach((b) => b.classList.toggle('active', b.dataset.gapMode === mode));
}
modeButtons.forEach((b) => b.addEventListener('click', () => pickMode(b.dataset.gapMode)));
$('customGapInput')?.addEventListener('input', (e) => { const v = Number(e.target.value); if (Number.isFinite(v) && v > 0) gap.value = v; });
pickMode('normal');

$('autoTitleCheckbox')?.addEventListener('change', (e) => { const row = $('titleSecondsRow'); if (row) row.style.display = e.target.checked ? 'flex' : 'none'; });

initStudio({
  page: 'dashboard', effects: 'single', msgNoVideo: 'Add your videos', msgReady: 'Ready to generate',
  collect: () => ({
    gap_mode: gap.mode, gap_value: gap.value,
    autotitle: $('autoTitleCheckbox')?.checked === true,
    title_seconds: Number($('titleSecondsInput')?.value || 3),
  }),
});
