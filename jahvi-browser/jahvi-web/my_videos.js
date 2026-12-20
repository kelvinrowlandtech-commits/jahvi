// my_videos.js - the videos made on THIS device (kept in the browser's private file storage for 12 hours).
import { cleanupLocalExports, deleteLocalExport, expiryText, getLocalExport, listLocalExports, saveFile } from './engine_client.js';

const $ = (id) => document.getElementById(id);
const list = $('jobsList'), status = $('jobsStatus'), player = $('mvPlayer');
let playingUrl = null;

const mb = (bytes) => `${(bytes / 1048576).toFixed(bytes > 10485760 ? 0 : 1)} MB`;
const when = (ms) => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

async function refresh() {
  list.replaceChildren();
  if (!navigator.storage || !navigator.storage.getDirectory) {
    status.textContent = "This browser can't keep videos on the device. Download each video right after it is made.";
    return;
  }
  await cleanupLocalExports().catch(() => {});
  const rows = await listLocalExports().catch(() => []);
  status.textContent = rows.length ? `${rows.length} video${rows.length > 1 ? 's' : ''} on this device` : 'No videos on this device yet. Make one on the dashboard.';
  rows.forEach((row) => {
    const item = document.createElement('div');
    item.className = 'mv-item';
    const info = document.createElement('div');
    info.className = 'mv-info';
    const title = document.createElement('strong'); title.textContent = `Montage · ${when(row.modified)}`;
    const meta = document.createElement('small'); meta.textContent = `${mb(row.size)} · ${expiryText(row.expires)}`;
    info.append(title, meta);
    const actions = document.createElement('div');
    actions.className = 'mv-actions';
    const mk = (text, fn, danger) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'pj-btn' + (danger ? ' pj-danger' : ''); b.textContent = text; b.addEventListener('click', fn); return b; };
    actions.append(
      mk('Play', async () => {
        const file = await getLocalExport(row.name);
        if (playingUrl) URL.revokeObjectURL(playingUrl);
        playingUrl = URL.createObjectURL(file);
        player.src = playingUrl; player.hidden = false; player.play().catch(() => {});
        player.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }),
      mk('Download', async () => saveFile(await getLocalExport(row.name), 'jahvi-montage.mp4')),
      mk('Delete', async () => { if (window.confirm('Delete this video from this device?')) { await deleteLocalExport(row.name); refresh(); } }, true),
    );
    item.append(info, actions);
    list.appendChild(item);
  });
}

$('refreshJobsBtn')?.addEventListener('click', refresh);
window.JahviAuth.initialize().then((user) => {
  if (!user) { window.location.replace('login.html'); return; }
  refresh();
}).catch(() => refresh());
