// beat_sync_lab.js - page options only. The song is measured in your browser; the server picks the beats.
import { initStudio } from './studio.js';
import { api } from './engine_client.js';

const $ = (id) => document.getElementById(id);
let audioFile = null, audioUrl = null;
const vol = { music: 1, video: 1 };

// side menu
const menu = $('menuBtn'), panel = $('sidePanel'), overlay = $('navOverlay');
menu?.addEventListener('click', () => { panel?.classList.add('open'); overlay?.classList.add('open'); });
overlay?.addEventListener('click', () => { panel?.classList.remove('open'); overlay?.classList.remove('open'); });

// song (an audio file, or a video we take the sound from)
const slot = $('audioSlot'), card = $('audioPreviewCard'), player = $('audioPreviewPlayer'), input = $('audioInput');
const picked = () => studio && studio.refreshButtons();
function setAudio(file) {
  audioFile = file;
  if (audioUrl) URL.revokeObjectURL(audioUrl);
  audioUrl = file ? URL.createObjectURL(file) : null;
  if (file) {
    $('audioFileName').textContent = file.name;
    player.src = audioUrl; player.load();
    slot.style.display = 'none'; card.style.display = 'block';
  } else {
    player.pause(); player.removeAttribute('src'); player.load(); input.value = '';
    card.style.display = 'none'; slot.style.display = 'block';
  }
  picked();
}
$('audioBox')?.addEventListener('click', () => input.click());
$('replaceAudioBtn')?.addEventListener('click', () => input.click());
$('deleteAudioBtn')?.addEventListener('click', () => setAudio(null));
input?.addEventListener('change', () => { if (input.files[0]) setAudio(input.files[0]); });

// volumes
const bind = (id, out, key, label) => $(id)?.addEventListener('input', (e) => { vol[key] = Number(e.target.value) / 100; $(out).textContent = `${e.target.value}%`; });
bind('musicVolume', 'musicVolumeValue', 'music');
bind('videoVolume', 'videoVolumeValue', 'video');

// song ideas: names only. The user finds and downloads the song himself.
api('/api/songs').then(({ songs }) => {
  const list = $('songIdeasList');
  if (!songs || !songs.length || !list) return;
  songs.forEach((s) => {
    const q = encodeURIComponent(`${s.title} ${s.artist}`.trim());
    const li = document.createElement('li');
    const name = document.createElement('div');
    name.className = 'song-name';
    name.textContent = s.artist ? `${s.title} — ${s.artist}` : s.title;
    if (s.note) { const n = document.createElement('small'); n.textContent = s.note; name.appendChild(n); }
    const link = document.createElement('a');
    link.href = `https://www.tiktok.com/search?q=${q}`; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = 'Search on TikTok';
    li.append(name, link);
    list.appendChild(li);
  });
  $('songIdeas').hidden = false;
}).catch(() => {});

// the little "analysis" log
const log = $('analysisLog'), wave = $('miniWaveform');
function addLog(text) {
  if (!log) return;
  wave?.classList.add('active');
  log.querySelector('.latest')?.classList.remove('latest');
  const line = document.createElement('div');
  line.className = 'log-line latest'; line.textContent = text;
  log.appendChild(line); log.scrollTop = log.scrollHeight;
}

const studio = initStudio({
  page: 'beatsync', effects: 'single', needsMusic: true, msgNoVideo: 'Add your videos', msgReady: 'Ready to sync',
  getMusicFile: () => audioFile,
  extraReason: () => (audioFile ? '' : 'Add a song or a video to take the music from'),
  collect: () => ({
    music_volume: vol.music, video_volume: vol.video,
    autotitle: $('autoTitleCheckbox')?.checked === true,
    title_seconds: Number($('titleSecondsInput')?.value || 3),
  }),
  onLog: addLog,
  onDone: () => wave?.classList.remove('active'),
  onResult: (plan) => {
    const stat = $('resultStat');
    if (stat) {
      stat.textContent = `${plan.beats_used ?? 0} headshots matched to beats • ${Math.round(plan.length)}s final video`;
      stat.style.display = 'block';
    }
  },
});
if (log) log.innerHTML = '';
$('autoTitleCheckbox')?.addEventListener('change', (e) => { const row = $('titleSecondsRow'); if (row) row.style.display = e.target.checked ? 'flex' : 'none'; });
