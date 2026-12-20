import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><body><div id="clipCount"></div><div id="root"></div></body>', { pretendToBeVisual: true });
const { window } = dom;
for (const k of ['window', 'document', 'Event', 'HTMLElement', 'Node']) globalThis[k] = k === 'window' ? window : window[k];
globalThis.window = window; globalThis.document = window.document;
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
window.URL.createObjectURL = (f) => `blob:test/${f.name}`; window.URL.revokeObjectURL = () => {};
globalThis.URL.createObjectURL = window.URL.createObjectURL; globalThis.URL.revokeObjectURL = () => {};
window.HTMLElement.prototype.scrollTo = function () {};
window.HTMLElement.prototype.setPointerCapture = function () {};
window.HTMLMediaElement.prototype.load = function () {};
window.HTMLMediaElement.prototype.pause = function () {};
Object.defineProperty(window.HTMLMediaElement.prototype, 'src', {
  set(v) { this._src = v; const d = v.includes('short') ? 20 : 95.5; Object.defineProperty(this, 'duration', { value: d, configurable: true }); setTimeout(() => this.onloadedmetadata && this.onloadedmetadata(), 1); },
  get() { return this._src; }, configurable: true });
window.confirm = () => true;

const { mountProject } = await import('../../../jahvi-web/project.js');
const file = (name, size = 1000) => new window.File([new Uint8Array(size)], name, { type: 'video/mp4', lastModified: 1 });
const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
let changes = 0;
window.addEventListener('jahvi:timelinechange', () => { changes++; });

test('several videos become cards; marks, replace and delete work', async () => {
  const p = mountProject(document.getElementById('root'), { onFind: () => {} });
  assert.equal(p.hasVideos(), false);
  const input = document.getElementById('pjInput');
  Object.defineProperty(input, 'files', { value: [file('match1.mp4', 10), file('short2.mp4', 20), file('match3.mp4', 30)], configurable: true });
  input.dispatchEvent(new window.Event('change'));
  await wait(60);
  assert.equal(p.getVideos().length, 3);
  assert.equal(document.querySelectorAll('.pj-slide').length, 3);
  assert.equal(document.getElementById('clipCount').textContent, '3 / 10');
  assert.equal(document.querySelectorAll('.pj-dot').length, 3);
  assert.equal(document.querySelectorAll('video').length, 1);                  // only the card on screen holds a video

  const [a, b] = p.getVideos();
  p.setStamps(a.id, [10.04, 30.0, 10.01]);                                      // rounding + duplicates
  assert.deepEqual(p.getVideos()[0].stamps, [10, 30]);
  assert.equal(p.hasStamps(), true);
  assert.ok(changes > 0);
  p.setStamps(b.id, [5, 999]);                                                  // outside the video: ignored
  assert.deepEqual(p.getVideos()[1].stamps, [5]);

  // Add bar button uses the current video time; the mark appears on the track and in the list
  document.querySelector('.pj-slide .pj-addbar').click();
  assert.equal(document.querySelector('.pj-slide').querySelectorAll('.pj-bar-mark').length, 3);
  document.querySelector('.pj-slide .pj-x').click();
  assert.equal(p.getVideos()[0].stamps.length, 2);

  // delete the middle card (it has a mark -> confirm)
  document.querySelectorAll('.pj-slide')[1].querySelector('.pj-delete').click();
  assert.equal(p.getVideos().length, 2);
  assert.deepEqual(p.getVideos().map((v) => v.file.name), ['match1.mp4', 'match3.mp4']);

  // the same file twice is not added again
  Object.defineProperty(input, 'files', { value: [file('match1.mp4', 10)], configurable: true });
  input.dispatchEvent(new window.Event('change')); await wait(40);
  assert.equal(p.getVideos().length, 2);

  // project id changes after an export
  const id1 = p.projectId; p.newProject(); assert.notEqual(p.projectId, id1);
  p.setLocked(true); assert.ok(document.querySelector('.pj').parentElement.classList.contains('pj-locked'));
  p.clear(); assert.equal(p.hasVideos(), false);
});

test('limit of ten videos', async () => {
  document.getElementById('root').innerHTML = '';
  const p = mountProject(document.getElementById('root'), { maxVideos: 3 });
  const input = document.getElementById('pjInput');
  Object.defineProperty(input, 'files', { value: [1, 2, 3, 4, 5].map((i) => file(`v${i}.mp4`, i)), configurable: true });
  input.dispatchEvent(new window.Event('change')); await wait(80);
  assert.equal(p.getVideos().length, 3);
});
