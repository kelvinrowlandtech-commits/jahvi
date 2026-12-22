import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><body><div id="clipCount"></div><div id="root"></div></body>', { pretendToBeVisual: true });
const { window } = dom;
globalThis.window = window; globalThis.document = window.document;
for (const k of ['Event', 'HTMLElement', 'Node', 'CustomEvent']) globalThis[k] = window[k];
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
window.URL.createObjectURL = (f) => `blob:test/${f.name}`; window.URL.revokeObjectURL = () => {};
globalThis.URL.createObjectURL = window.URL.createObjectURL; globalThis.URL.revokeObjectURL = () => {};
window.HTMLElement.prototype.scrollTo = function () {};
window.HTMLElement.prototype.setPointerCapture = function () { this._cap = true; };
window.HTMLElement.prototype.hasPointerCapture = function () { return !!this._cap; };
window.HTMLElement.prototype.releasePointerCapture = function () { this._cap = false; };
window.HTMLMediaElement.prototype.load = function () {};
window.HTMLMediaElement.prototype.pause = function () {};
Object.defineProperty(window.HTMLMediaElement.prototype, 'src', {
  set(v) { this._src = v; const d = v.includes('short') ? 20 : 95.5; Object.defineProperty(this, 'duration', { value: d, configurable: true }); setTimeout(() => this.onloadedmetadata && this.onloadedmetadata(), 1); },
  get() { return this._src; }, configurable: true });
let alerts = []; window.alert = (m) => alerts.push(m); window.confirm = () => true;

const { mountProject } = await import('../../../jahvi-web/project.js');
const file = (name, size = 1000) => new window.File([new Uint8Array(size)], name, { type: 'video/mp4', lastModified: 1 });
const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
let changes = 0; window.addEventListener('jahvi:timelinechange', () => { changes++; });
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const pointer = (el, type, clientX) => { const e = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX }); Object.defineProperty(e, 'pointerId', { value: 1 }); el.dispatchEvent(e); };

async function setup(names = ['match1.mp4', 'short2.mp4', 'match3.mp4']) {
  document.getElementById('root').innerHTML = '';
  const p = mountProject(document.getElementById('root'), { onFind: () => {} });
  const input = document.getElementById('pjInput');
  Object.defineProperty(input, 'files', { value: names.map((n, i) => file(n, 10 + i)), configurable: true });
  input.dispatchEvent(new window.Event('change'));
  await wait(60);
  return p;
}
const slide = (i) => $$('.pj-slide')[i];
const setTime = (i, t) => { const v = slide(i).querySelector('video'); Object.defineProperty(v, 'currentTime', { value: t, writable: true, configurable: true }); return v; };
const stamps = (i) => $$('.timeline-bar', slide(i)).length;

test('cards: several videos, one video element on screen, original preview card and timeline markup', async () => {
  const p = await setup();
  assert.equal(p.getVideos().length, 3);
  assert.equal($$('.pj-slide').length, 3);
  assert.equal(document.getElementById('clipCount').textContent, '3 / 10');
  assert.equal($$('video').length, 1);
  const s = slide(0);
  for (const sel of ['.video-preview-card', '.preview-action-btn.pj-replace', '.preview-action-danger.pj-delete', '.timeline-section', '.timeline-toolbar', '.timeline-time',
    '.timeline-add.js-detect', '.timeline-add.js-add-bar', '.timeline-track', '.timeline-empty', '.headshot-detection-status', 'ul.timestamp-list']) assert.ok(s.querySelector(sel), sel);
  assert.equal(s.querySelector('.js-detect').textContent, 'Find headshots');
});

test('Add bar: bars appear in order, with the original row (- time + step + delete), per video', async () => {
  const p = await setup();
  for (const t of [12.34, 30, 20]) { setTime(0, t); slide(0).querySelector('.js-add-bar').click(); }
  assert.deepEqual(p.getVideos()[0].stamps, [12.34, 20, 30]);
  assert.equal(stamps(0), 3);
  const rows = $$('.timestamp-item', slide(0));
  assert.equal(rows.length, 3);
  assert.equal(rows[1].querySelector('.timestamp-label').textContent, 'Bar 2');
  for (const sel of ['.timestamp-step-back', '.timestamp-jump', '.timestamp-input', '.timestamp-step-select', '.timestamp-step-forward', '.timestamp-delete']) assert.ok(rows[1].querySelector(sel), sel);
  assert.equal(rows[1].querySelector('.timestamp-step-select').value, '0.4');
  assert.deepEqual($$('.timestamp-step-select option', rows[1]).map((o) => o.value), ['0.5', '0.3', '0.2', '0.1', '0.4', '0.01', '0.02']);
  assert.equal(p.getVideos()[1].stamps.length, 0);                              // other videos are not touched
  assert.equal(stamps(1), 0);
  setTime(0, 20.01); slide(0).querySelector('.js-add-bar').click();            // closer than 0.05 s to an existing bar: ignored
  assert.equal(p.getVideos()[0].stamps.length, 3);
});

test('- and + move a bar by the chosen step, and bars cannot pass their neighbours', async () => {
  const p = await setup();
  for (const t of [10, 20, 30]) { setTime(0, t); slide(0).querySelector('.js-add-bar').click(); }
  let row = () => $$('.timestamp-item', slide(0))[1];
  row().querySelector('.timestamp-step-forward').click();                       // default step 0.4
  assert.ok(Math.abs(p.getVideos()[0].stamps[1] - 20.4) < 1e-9);
  const sel = row().querySelector('.timestamp-step-select'); sel.value = '0.5'; sel.dispatchEvent(new window.Event('change'));
  row().querySelector('.timestamp-step-back').click();
  assert.ok(Math.abs(p.getVideos()[0].stamps[1] - 19.9) < 1e-9);
  assert.equal(row().querySelector('.timestamp-step-select').value, '0.5');     // the step choice is remembered per bar
  alerts = [];
  const input = row().querySelector('.timestamp-input'); input.value = '31'; input.dispatchEvent(new window.Event('change'));
  assert.equal(alerts[0], 'This timestamp cannot pass the neighboring bar.');
  assert.ok(Math.abs(p.getVideos()[0].stamps[1] - 19.9) < 1e-9);
  const input2 = row().querySelector('.timestamp-input'); input2.value = '25.5'; input2.dispatchEvent(new window.Event('change'));
  assert.equal(p.getVideos()[0].stamps[1], 25.5);
  // mouse wheel nudges by the step, arrow keys too
  const bar = () => $$('.timeline-bar', slide(0))[1];
  bar().dispatchEvent(new window.WheelEvent('wheel', { deltaY: 1, bubbles: true, cancelable: true }));
  assert.ok(Math.abs(p.getVideos()[0].stamps[1] - 26) < 1e-9);
  bar().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
  assert.ok(Math.abs(p.getVideos()[0].stamps[1] - 25.5) < 1e-9);
});

test('dragging a bar moves it and stops at its neighbours', async () => {
  const p = await setup();
  for (const t of [10, 20, 30]) { setTime(0, t); slide(0).querySelector('.js-add-bar').click(); }
  const track = slide(0).querySelector('.timeline-track');
  track.getBoundingClientRect = () => ({ left: 0, width: 1000, top: 0, height: 34 });
  let bar = $$('.timeline-bar', slide(0))[1];
  pointer(bar, 'pointerdown', 200); pointer(bar, 'pointermove', 250); pointer(bar, 'pointerup', 250);   // 25% of 95.5 s
  assert.ok(Math.abs(p.getVideos()[0].stamps[1] - 23.875) < 1e-6);
  bar = $$('.timeline-bar', slide(0))[1];
  pointer(bar, 'pointerdown', 250); pointer(bar, 'pointermove', 400); pointer(bar, 'pointerup', 400);   // 38% = past the next bar (30 s): refused
  assert.ok(Math.abs(p.getVideos()[0].stamps[1] - 23.875) < 1e-6);
  assert.equal(stamps(0), 3);
});

test('delete, detection replaces the bars, status line, busy and locked states', async () => {
  const p = await setup();
  const id = p.getVideos()[0].id;
  for (const t of [10, 20]) { setTime(0, t); slide(0).querySelector('.js-add-bar').click(); }
  $$('.timestamp-delete', slide(0))[0].click();
  assert.deepEqual(p.getVideos()[0].stamps, [20]);
  p.setStamps(id, [5, 9, 9.0, 400]);                                            // detection result replaces the bars (and stays inside the video)
  assert.deepEqual(p.getVideos()[0].stamps, [5, 9, 95.5]);
  p.setStatus(id, 'Found 3 headshots.'); assert.equal(slide(0).querySelector('.headshot-detection-status').textContent, 'Found 3 headshots.');
  p.setStatus(id, 'Oops', true); assert.ok(slide(0).querySelector('.headshot-detection-status').classList.contains('error'));
  p.setBusy(id, true); assert.equal(slide(0).querySelector('.js-detect').textContent, 'Detecting…'); assert.ok(slide(0).querySelector('.js-detect').disabled);
  p.setBusy(id, false); assert.equal(slide(0).querySelector('.js-detect').textContent, 'Find headshots');
  p.setLocked(true); assert.ok(slide(0).querySelector('.js-add-bar').disabled); assert.ok(document.querySelector('.pj').parentElement.classList.contains('pj-locked'));
  p.setLocked(false);
  assert.ok(changes > 0 && p.hasStamps());
});

test('replace keeps/clears marks, delete removes a card, duplicates and limits, new project id', async () => {
  const p = await setup();
  setTime(0, 15); slide(0).querySelector('.js-add-bar').click();
  slide(1).querySelector('.pj-delete').click();
  assert.deepEqual(p.getVideos().map((v) => v.file.name), ['match1.mp4', 'match3.mp4']);
  const input = document.getElementById('pjInput');
  Object.defineProperty(input, 'files', { value: [file('match1.mp4', 10)], configurable: true });
  input.dispatchEvent(new window.Event('change')); await wait(40);
  assert.equal(p.getVideos().length, 2);
  const id1 = p.projectId; p.newProject(); assert.notEqual(p.projectId, id1);
  p.clear(); assert.equal(p.hasVideos(), false);
  const q = await setup(['v1.mp4', 'v2.mp4', 'v3.mp4', 'v4.mp4']);
  assert.equal(q.getVideos().length, 4);
});
