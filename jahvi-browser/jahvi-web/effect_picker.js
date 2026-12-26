/*
 * effect_picker.js - shared by Dashboard and Beat Sync Lab.
 * One swipeable row of preview cards, category tabs, search, favorites (this device) and Hot labels.
 * Exactly one effect can be selected.
 *   window.JahviEffectPicker.render(rowEl, searchInputEl, effects, manifest, selectedId, onPick)
 */
(() => {
  const KEY = 'jahvi_favorite_effects';
  const favorites = () => { try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; } };
  const toggleFavorite = (slug) => {
    const f = favorites(), i = f.indexOf(slug);
    if (i >= 0) f.splice(i, 1); else f.push(slug);
    try { localStorage.setItem(KEY, JSON.stringify(f)); } catch { /* private mode */ }
  };
  const el = (tag, cls, text) => { const n = document.createElement(tag); n.className = cls; if (text) n.textContent = text; return n; };
  let views = new WeakMap();

  function render(row, search, effects, manifest, selectedId, onPick) {
    views.get(row)?.();
    let tab = 'All';
    const tabs = el('div', 'effect-tabs');
    row.before(tabs);

    function card(e) {
      const box = el('div', 'effect-class');
      box.tabIndex = 0;
      box.setAttribute('role', 'button');
      box.dataset.id = e.id;
      box.setAttribute('aria-pressed', String(selectedId() === e.id));
      box.classList.toggle('selected', selectedId() === e.id);
      const shot = el('div', 'effect-shot');
      const info = manifest[e.slug];
      if (info) {
        const img = el('img', '');
        img.loading = 'lazy'; img.alt = `${e.name} preview`; img.src = `effect-previews/${e.slug}.jpg?v=${info.v}`;
        img.onerror = () => img.remove();
        shot.appendChild(img);
      }
      if (e.hot) shot.appendChild(el('span', 'effect-hot', '🔥 Hot'));
      const star = el('button', 'effect-favorite-star', favorites().includes(e.slug) ? '★' : '☆');
      star.type = 'button';
      star.setAttribute('aria-label', 'Toggle favorite');
      star.addEventListener('click', (ev) => { ev.stopPropagation(); toggleFavorite(e.slug); draw(); });
      box.append(shot, star, el('span', 'effect-class-name', e.name), el('span', 'effect-category', e.category));
      const pick = () => {
        onPick(e.id);
        row.querySelectorAll('.effect-class').forEach((b) => {
          const on = Number(b.dataset.id) === e.id;
          b.classList.toggle('selected', on); b.setAttribute('aria-pressed', String(on));
        });
      };
      box.addEventListener('click', pick);
      box.addEventListener('keydown', (ev) => { if (ev.target === box && (ev.key === 'Enter' || ev.key === ' ')) { ev.preventDefault(); pick(); } });
      return box;
    }

    function draw() {
      const names = ['All', ...(favorites().length ? ['★ Saved'] : []), ...new Set(effects.map((e) => e.category))];
      if (!names.includes(tab)) tab = 'All';
      tabs.replaceChildren(...names.map((n) => {
        const b = el('button', n === tab ? 'effect-tab active' : 'effect-tab', n);
        b.type = 'button';
        b.addEventListener('click', () => { tab = n; draw(); row.scrollLeft = 0; });
        return b;
      }));
      const q = (search?.value || '').trim().toLowerCase();
      const list = effects.filter((e) => (q ? e.name.toLowerCase().includes(q)
        : tab === 'All' || (tab === '★ Saved' ? favorites().includes(e.slug) : e.category === tab)));
      const left = row.scrollLeft;
      row.replaceChildren(...list.map(card));
      row.scrollLeft = left;
    }

    search?.addEventListener('input', draw);
    views.set(row, () => { tabs.remove(); search?.removeEventListener('input', draw); });
    draw();
  }

  window.JahviEffectPicker = { render };
})();
