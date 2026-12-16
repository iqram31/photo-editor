import './style.css';
import { ADJUSTMENTS, defaultAdjustments, processImageData } from './pipeline.js';
import { PRESETS, getPreset } from './presets.js';
import { FONTS, newText, drawTexts } from './text.js';
import * as geo from './geometry.js';
import { createGLProcessor } from './gl.js';
import { MODELS, hasWebGPU, isModelCached, computeMask, applyMask, composeBackground } from './ai/bgremove.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

const PREVIEW_MAX = 1800; // sisi terpanjang preview (pixel)
const MAX_PIXELS = 40_000_000; // batas resolusi foto yang dibuka
const HISTORY_LIMIT = 40;

/* ============================== STATE ============================== */

const state = {
  base: null, // canvas full-res setelah operasi geometri (crop/rotate/flip)
  adj: defaultAdjustments(),
  preset: 'none',
  strength: 100,
  texts: [],
};
let original = null;
let fileBaseName = 'foto';
let history = [];
let hIndex = -1;

let activePanel = 'adjust';
let selectedId = null;
let comparing = false;
let crop = null; // { x, y, w, h, ratio } relatif 0..1 saat mode potong
let drag = null;

const canvas = $('#canvas');
const ctx = canvas.getContext('2d');
const view = { src: null, srcData: null, outData: null, forBase: null, dirty: true, boxes: new Map() };

// GPU kalau ada (real-time), CPU sebagai cadangan
let gpu = null;
try {
  gpu = createGLProcessor();
} catch (err) {
  console.warn('WebGL tidak tersedia, pakai CPU.', err);
}
const useGPU = () => !!gpu && gpu.ok();
let gpuHoldsPreview = false; // false setelah canvas GPU dipakai untuk export

/* ============================== HISTORY ============================== */

const snapshot = () => ({
  base: state.base,
  adj: { ...state.adj },
  preset: state.preset,
  strength: state.strength,
  texts: state.texts.map((t) => ({ ...t })),
});

const sameSnap = (a, b) =>
  a && b && a.base === b.base &&
  JSON.stringify([a.adj, a.preset, a.strength, a.texts]) ===
  JSON.stringify([b.adj, b.preset, b.strength, b.texts]);

function commit() {
  const snap = snapshot();
  if (sameSnap(history[hIndex], snap)) return;
  history = history.slice(0, hIndex + 1);
  history.push(snap);
  if (history.length > HISTORY_LIMIT) history.shift();
  hIndex = history.length - 1;
  updateButtons();
}

function restore(s) {
  state.base = s.base;
  state.adj = { ...s.adj };
  state.preset = s.preset;
  state.strength = s.strength;
  state.texts = s.texts.map((t) => ({ ...t }));
  if (!state.texts.some((t) => t.id === selectedId)) selectedId = null;
  if (crop) resetCropRect();
  syncUI();
  requestRender(true);
}

function undo() {
  if (hIndex <= 0) return;
  hIndex -= 1;
  restore(history[hIndex]);
  updateButtons();
}

function redo() {
  if (hIndex >= history.length - 1) return;
  hIndex += 1;
  restore(history[hIndex]);
  updateButtons();
}

function updateButtons() {
  const has = !!state.base;
  $('#btn-undo').disabled = hIndex <= 0;
  $('#btn-redo').disabled = hIndex >= history.length - 1;
  $('#btn-compare').disabled = !has;
  $('#btn-reset').disabled = !has;
  $('#btn-export').disabled = !has;
}

/* ============================== LOADING ============================== */

async function decode(file) {
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

async function loadFile(file) {
  if (!file) return;
  if (file.type && !file.type.startsWith('image/')) {
    toast('File ini bukan gambar.');
    return;
  }
  let img;
  try {
    img = await decode(file);
  } catch {
    toast('Format ini tidak didukung browser kamu.');
    return;
  }
  let w = img.width;
  let h = img.height;
  if (w * h > MAX_PIXELS) {
    const s = Math.sqrt(MAX_PIXELS / (w * h));
    w = Math.round(w * s);
    h = Math.round(h * s);
    toast(`Foto diperkecil ke ${w}×${h} supaya tetap ringan.`);
  }
  const c = geo.makeCanvas(w, h);
  const cctx = c.getContext('2d');
  cctx.imageSmoothingQuality = 'high';
  cctx.drawImage(img, 0, 0, w, h);
  img.close?.();

  original = c;
  fileBaseName = (file.name || 'foto').replace(/\.[^.]+$/, '') || 'foto';
  state.base = c;
  state.adj = defaultAdjustments();
  state.preset = 'none';
  state.strength = 100;
  state.texts = [];
  selectedId = null;
  history = [];
  hIndex = -1;
  commit();

  $('#empty-state').hidden = true;
  canvas.hidden = false;
  if (crop) resetCropRect();
  syncUI();
  requestRender(true);
}

/* ============================== RENDER ============================== */

function ensurePreview() {
  if (view.forBase === state.base) return;
  const b = state.base;
  const s = Math.min(1, PREVIEW_MAX / Math.max(b.width, b.height));
  const w = Math.max(1, Math.round(b.width * s));
  const h = Math.max(1, Math.round(b.height * s));
  const tmp = geo.makeCanvas(w, h);
  const tctx = tmp.getContext('2d', { willReadFrequently: true });
  tctx.imageSmoothingQuality = 'high';
  tctx.drawImage(b, 0, 0, w, h);
  view.src = tmp;
  view.srcData = null; // diisi hanya kalau jalur CPU dipakai
  view.outData = null;
  canvas.width = w;
  canvas.height = h;
  view.forBase = b;
  view.dirty = true;
  if (activePanel === 'filters') buildThumbs();
}

let rafId = 0;
function requestRender(reprocess = false) {
  if (reprocess) view.dirty = true;
  if (!rafId) rafId = requestAnimationFrame(render);
}

// faktor pixel-canvas per pixel-layar, supaya garis overlay tetap tipis
const pxRatio = () => canvas.width / (canvas.getBoundingClientRect().width || canvas.width);

function render() {
  rafId = 0;
  if (!state.base) return;
  ensurePreview();
  const W = canvas.width;
  const H = canvas.height;

  ctx.clearRect(0, 0, W, H);
  if (comparing) {
    ctx.drawImage(view.src, 0, 0);
    return;
  }
  const preset = getPreset(state.preset);
  if (useGPU()) {
    // hasil GPU tetap tersimpan di canvas WebGL, jadi cukup proses ulang kalau ada perubahan
    if (view.dirty || !gpuHoldsPreview) {
      gpu.setSource(view.src);
      gpu.render(W, H, state.adj, preset, state.strength / 100);
      gpuHoldsPreview = true;
      view.dirty = false;
    }
    ctx.drawImage(gpu.canvas, 0, 0);
  } else {
    if (!view.srcData) {
      view.srcData = view.src.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H);
      view.outData = new ImageData(W, H);
      view.dirty = true;
    }
    if (view.dirty) {
      processImageData(view.srcData, view.outData, state.adj, preset, state.strength / 100);
      view.dirty = false;
    }
    ctx.putImageData(view.outData, 0, 0);
  }

  if (crop) {
    drawCropOverlay(W, H);
    return;
  }
  view.boxes = drawTexts(ctx, state.texts, W, H);
  const box = selectedId && view.boxes.get(selectedId);
  if (box) {
    const k = pxRatio();
    ctx.save();
    ctx.lineWidth = 1.5 * k;
    ctx.setLineDash([6 * k, 4 * k]);
    ctx.strokeStyle = '#fff';
    ctx.strokeRect(box.x, box.y, box.w, box.h);
    ctx.lineDashOffset = 6 * k;
    ctx.strokeStyle = '#ff7a45';
    ctx.strokeRect(box.x, box.y, box.w, box.h);
    ctx.restore();
  }
}

function drawCropOverlay(W, H) {
  const k = pxRatio();
  const x = crop.x * W;
  const y = crop.y * H;
  const w = crop.w * W;
  const h = crop.h * H;
  ctx.save();
  ctx.fillStyle = 'rgba(0,0,0,0.55)';
  ctx.beginPath();
  ctx.rect(0, 0, W, H);
  ctx.rect(x, y, w, h);
  ctx.fill('evenodd');

  ctx.strokeStyle = 'rgba(255,255,255,0.35)';
  ctx.lineWidth = k;
  ctx.beginPath();
  for (let i = 1; i < 3; i++) {
    ctx.moveTo(x + (w * i) / 3, y);
    ctx.lineTo(x + (w * i) / 3, y + h);
    ctx.moveTo(x, y + (h * i) / 3);
    ctx.lineTo(x + w, y + (h * i) / 3);
  }
  ctx.stroke();

  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 1.5 * k;
  ctx.strokeRect(x, y, w, h);

  // gagang sudut berbentuk L, digeser ke dalam supaya tidak terpotong di tepi gambar
  const L = 18 * k;
  const inset = 2 * k;
  ctx.lineWidth = 4 * k;
  ctx.lineCap = 'square';
  ctx.beginPath();
  for (const [cx, cy, sx, sy] of [
    [x + inset, y + inset, 1, 1],
    [x + w - inset, y + inset, -1, 1],
    [x + inset, y + h - inset, 1, -1],
    [x + w - inset, y + h - inset, -1, -1],
  ]) {
    ctx.moveTo(cx + sx * L, cy);
    ctx.lineTo(cx, cy);
    ctx.lineTo(cx, cy + sy * L);
  }
  ctx.stroke();
  ctx.restore();
}

/* ============================== CROP ============================== */

function imgAspect() {
  return state.base.width / state.base.height;
}

function resetCropRect() {
  const ratio = crop?.ratio ?? null;
  crop = { x: 0, y: 0, w: 1, h: 1, ratio: null };
  setCropRatio(ratio);
}

function setCropRatio(r) {
  crop.ratio = r;
  if (r) {
    // kotak terbesar dengan rasio r, di tengah
    let w = 1;
    let h = imgAspect() / r;
    if (h > 1) {
      h = 1;
      w = r / imgAspect();
    }
    Object.assign(crop, { x: (1 - w) / 2, y: (1 - h) / 2, w, h });
  }
  requestRender();
}

function resizeFromAnchor(a, p) {
  const A = imgAspect();
  const px = clamp(p.x, 0, 1);
  const py = clamp(p.y, 0, 1);
  const right = px >= a.x;
  const down = py >= a.y;
  const maxW = right ? 1 - a.x : a.x;
  const maxH = down ? 1 - a.y : a.y;
  let w = Math.abs(px - a.x);
  let h = Math.abs(py - a.y);
  const r = crop.ratio;
  if (r) {
    // rasio dalam pixel: (w*W)/(h*H) = r  ->  h = w*A/r
    if (w * A > h * r) h = (w * A) / r;
    else w = (h * r) / A;
    if (w > maxW) { w = maxW; h = (w * A) / r; }
    if (h > maxH) { h = maxH; w = (h * r) / A; }
  }
  w = Math.max(w, 0.02);
  h = Math.max(h, 0.02);
  crop.x = right ? a.x : a.x - w;
  crop.y = down ? a.y : a.y - h;
  crop.w = w;
  crop.h = h;
}

function cropHit(p) {
  const tx = 18 / p.rw;
  const ty = 18 / p.rh;
  const { x, y, w, h } = crop;
  const corners = [
    [x, y, x + w, y + h],
    [x + w, y, x, y + h],
    [x, y + h, x + w, y],
    [x + w, y + h, x, y],
  ];
  for (const [cx, cy, ax, ay] of corners) {
    if (Math.abs(p.x - cx) < tx && Math.abs(p.y - cy) < ty) return { type: 'corner', anchor: { x: ax, y: ay } };
  }
  if (p.x > x && p.x < x + w && p.y > y && p.y < y + h) return { type: 'move', ox: p.x - x, oy: p.y - y };
  return null;
}

function applyCrop() {
  if (!crop || !state.base) return;
  if (crop.w > 0.999 && crop.h > 0.999) {
    toast('Atur area potong dulu.');
    return;
  }
  const r = { ...crop };
  state.base = geo.cropCanvas(state.base, r);
  state.texts = geo.cropTexts(state.texts, r);
  commit();
  resetCropRect();
  requestRender(true);
}

function rotate(dir) {
  if (!state.base) return;
  const oldW = state.base.width;
  state.base = geo.rotateCanvas(state.base, dir);
  state.texts = geo.rotateTexts(state.texts, dir, oldW, state.base.width);
  commit();
  if (crop) resetCropRect();
  requestRender(true);
}

function flip(axis) {
  if (!state.base) return;
  state.base = geo.flipCanvas(state.base, axis);
  state.texts = geo.flipTexts(state.texts, axis);
  commit();
  requestRender(true);
}

/* ============================== POINTER ============================== */

function toImg(e) {
  const r = canvas.getBoundingClientRect();
  return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height, rw: r.width, rh: r.height };
}

function hitText(p) {
  const px = p.x * canvas.width;
  const py = p.y * canvas.height;
  for (let i = state.texts.length - 1; i >= 0; i--) {
    const b = view.boxes.get(state.texts[i].id);
    if (b && px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h) return state.texts[i];
  }
  return null;
}

canvas.addEventListener('pointerdown', (e) => {
  if (!state.base || e.button > 0) return;
  const p = toImg(e);
  if (crop) {
    drag = cropHit(p) || { type: 'corner', anchor: { x: clamp(p.x, 0, 1), y: clamp(p.y, 0, 1) } };
  } else {
    const t = hitText(p);
    selectedId = t ? t.id : null;
    if (t) {
      drag = { type: 'text', id: t.id, ox: p.x - t.x, oy: p.y - t.y, moved: false };
      if (activePanel !== 'text') showPanel('text');
    }
    syncTextPanel();
    requestRender();
  }
  if (drag) canvas.setPointerCapture(e.pointerId);
});

canvas.addEventListener('pointermove', (e) => {
  if (!state.base) return;
  const p = toImg(e);
  if (!drag) {
    // kursor hover
    if (crop) {
      const h = cropHit(p);
      canvas.style.cursor = !h ? 'crosshair' : h.type === 'move' ? 'move' : 'nwse-resize';
      if (h?.type === 'corner' && (h.anchor.x - p.x) * (h.anchor.y - p.y) < 0) canvas.style.cursor = 'nesw-resize';
    } else {
      canvas.style.cursor = hitText(p) ? 'move' : 'default';
    }
    return;
  }
  if (drag.type === 'corner') {
    resizeFromAnchor(drag.anchor, p);
  } else if (drag.type === 'move') {
    crop.x = clamp(p.x - drag.ox, 0, 1 - crop.w);
    crop.y = clamp(p.y - drag.oy, 0, 1 - crop.h);
  } else if (drag.type === 'text') {
    const t = state.texts.find((x) => x.id === drag.id);
    if (t) {
      t.x = clamp(p.x - drag.ox, 0, 1);
      t.y = clamp(p.y - drag.oy, 0, 1);
      drag.moved = true;
    }
  }
  requestRender();
});

function endDrag() {
  if (drag?.type === 'text' && drag.moved) commit();
  drag = null;
}
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);

/* ============================== PANELS ============================== */

function showPanel(name) {
  if (crop && name !== 'crop') crop = null;
  activePanel = name;
  $$('.tool').forEach((b) => b.classList.toggle('active', b.dataset.panel === name));
  $$('.panel-body').forEach((s) => s.classList.toggle('active', s.dataset.panel === name));
  if (name === 'crop' && state.base) {
    selectedId = null;
    crop = { x: 0, y: 0, w: 1, h: 1, ratio: null };
    $$('#ratio-chips .chip').forEach((c) => c.classList.toggle('active', c.dataset.ratio === 'free'));
  }
  canvas.classList.toggle('crop-mode', !!crop);
  if (name === 'filters') buildThumbs();
  if (name === 'ai') initAIPanel();
  requestRender();
}

$$('.tool').forEach((b) => b.addEventListener('click', () => showPanel(b.dataset.panel)));

/* ---------- slider helper ---------- */

function paintSlider(input) {
  const min = +input.min;
  const max = +input.max;
  const pct = ((+input.value - min) / (max - min)) * 100;
  const zero = min < 0 ? ((0 - min) / (max - min)) * 100 : 0;
  input.style.setProperty('--a', `${Math.min(pct, zero)}%`);
  input.style.setProperty('--b', `${Math.max(pct, zero)}%`);
}

/* ---------- Atur ---------- */

const adjInputs = {};
for (const a of ADJUSTMENTS) {
  const row = document.createElement('div');
  row.className = 'slider-row';
  row.innerHTML = `
    <div class="slider-head" title="Klik dua kali untuk reset">
      <label for="adj-${a.key}">${a.label}</label><output>0</output>
    </div>
    <input type="range" id="adj-${a.key}" min="${a.min}" max="${a.max}" step="1" value="0" />`;
  const input = $('input', row);
  const out = $('output', row);
  adjInputs[a.key] = { input, out, row };
  input.addEventListener('input', () => {
    state.adj[a.key] = +input.value;
    syncAdjRow(a.key);
    requestRender(true);
  });
  input.addEventListener('change', commit);
  $('.slider-head', row).addEventListener('dblclick', () => {
    state.adj[a.key] = 0;
    syncAdjRow(a.key);
    requestRender(true);
    commit();
  });
  $('#adjust-list').append(row);
}

function syncAdjRow(key) {
  const { input, out, row } = adjInputs[key];
  const v = state.adj[key];
  input.value = v;
  out.textContent = v > 0 && +input.min < 0 ? `+${v}` : v;
  row.classList.toggle('changed', v !== 0);
  paintSlider(input);
}

$('#btn-reset-adj').addEventListener('click', () => {
  state.adj = defaultAdjustments();
  ADJUSTMENTS.forEach((a) => syncAdjRow(a.key));
  requestRender(true);
  commit();
});

/* ---------- Filter ---------- */

const THUMB = 120;
let thumbsFor = null;
const presetButtons = PRESETS.map((p) => {
  const btn = document.createElement('button');
  btn.className = 'preset';
  btn.dataset.id = p.id;
  const c = geo.makeCanvas(THUMB, THUMB);
  const label = document.createElement('span');
  label.textContent = p.name;
  btn.append(c, label);
  btn.addEventListener('click', () => {
    if (!state.base) return;
    state.preset = p.id;
    state.strength = 100;
    syncPresetUI();
    requestRender(true);
    commit();
  });
  $('#preset-grid').append(btn);
  return { btn, canvas: c, preset: p };
});

function buildThumbs() {
  if (!state.base || thumbsFor === state.base) return;
  thumbsFor = state.base;
  const b = state.base;
  const side = Math.min(b.width, b.height);
  const tmp = geo.makeCanvas(THUMB, THUMB);
  const tctx = tmp.getContext('2d', { willReadFrequently: true });
  tctx.imageSmoothingQuality = 'high';
  tctx.drawImage(b, (b.width - side) / 2, (b.height - side) / 2, side, side, 0, 0, THUMB, THUMB);
  const src = tctx.getImageData(0, 0, THUMB, THUMB);
  const zero = defaultAdjustments();
  for (const { canvas: c, preset } of presetButtons) {
    const out = new ImageData(THUMB, THUMB);
    processImageData(src, out, zero, preset, 1);
    c.getContext('2d').putImageData(out, 0, 0);
  }
}

const strengthInput = $('#preset-strength');
strengthInput.addEventListener('input', () => {
  state.strength = +strengthInput.value;
  $('#strength-out').textContent = state.strength;
  paintSlider(strengthInput);
  requestRender(true);
});
strengthInput.addEventListener('change', commit);

function syncPresetUI() {
  presetButtons.forEach(({ btn, preset }) => btn.classList.toggle('active', preset.id === state.preset));
  $('#strength-row').hidden = state.preset === 'none';
  strengthInput.value = state.strength;
  $('#strength-out').textContent = state.strength;
  paintSlider(strengthInput);
}

/* ---------- Potong ---------- */

$$('#ratio-chips .chip').forEach((chip) =>
  chip.addEventListener('click', () => {
    if (!crop) return;
    $$('#ratio-chips .chip').forEach((c) => c.classList.toggle('active', c === chip));
    const v = chip.dataset.ratio;
    setCropRatio(v === 'free' ? null : v === 'orig' ? original.width / original.height : +v);
  })
);
$('#btn-crop-apply').addEventListener('click', applyCrop);
$('#btn-crop-cancel').addEventListener('click', () => crop && resetCropRect());
$('#btn-rot-l').addEventListener('click', () => rotate(-1));
$('#btn-rot-r').addEventListener('click', () => rotate(1));
$('#btn-flip-h').addEventListener('click', () => flip('h'));
$('#btn-flip-v').addEventListener('click', () => flip('v'));

/* ---------- Teks ---------- */

const tf = {
  content: $('#t-content'),
  font: $('#t-font'),
  size: $('#t-size'),
  sizeOut: $('#t-size-out'),
  color: $('#t-color'),
  bold: $('#t-bold'),
  shadow: $('#t-shadow'),
  strokeW: $('#t-stroke-w'),
  strokeOut: $('#t-stroke-out'),
  stroke: $('#t-stroke'),
};
FONTS.forEach((f) => tf.font.append(new Option(f.name, f.value)));

const selectedText = () => state.texts.find((t) => t.id === selectedId);

function syncTextPanel() {
  const t = selectedText();
  $('#text-editor').hidden = !t;
  $('#text-hint').hidden = !!t;
  if (!t) return;
  if (document.activeElement !== tf.content) tf.content.value = t.text;
  tf.font.value = t.font;
  tf.size.value = +(t.size * 100).toFixed(1);
  tf.sizeOut.textContent = tf.size.value;
  tf.color.value = t.color;
  tf.bold.checked = t.bold;
  tf.shadow.checked = t.shadow;
  tf.strokeW.value = t.strokeWidth;
  tf.strokeOut.textContent = t.strokeWidth;
  tf.stroke.value = t.stroke;
  paintSlider(tf.size);
  paintSlider(tf.strokeW);
}

function bindText(el, apply, evt = 'input') {
  el.addEventListener(evt, () => {
    const t = selectedText();
    if (!t) return;
    apply(t);
    syncTextPanel();
    requestRender();
  });
  el.addEventListener('change', commit);
}
bindText(tf.content, (t) => (t.text = tf.content.value));
bindText(tf.font, (t) => (t.font = tf.font.value), 'change');
bindText(tf.size, (t) => (t.size = +tf.size.value / 100));
bindText(tf.color, (t) => (t.color = tf.color.value));
bindText(tf.bold, (t) => (t.bold = tf.bold.checked), 'change');
bindText(tf.shadow, (t) => (t.shadow = tf.shadow.checked), 'change');
bindText(tf.strokeW, (t) => (t.strokeWidth = +tf.strokeW.value));
bindText(tf.stroke, (t) => (t.stroke = tf.stroke.value));

$('#btn-add-text').addEventListener('click', () => {
  if (!state.base) return toast('Buka foto dulu.');
  const t = newText();
  // geser sedikit kalau sudah ada teks, biar tidak menumpuk persis
  t.y = clamp(0.5 + (state.texts.length % 5) * 0.08, 0.1, 0.9);
  state.texts.push(t);
  selectedId = t.id;
  syncTextPanel();
  requestRender();
  commit();
  tf.content.focus();
  tf.content.select();
});

$('#btn-dup-text').addEventListener('click', () => {
  const t = selectedText();
  if (!t) return;
  const copy = { ...t, id: newText().id, x: clamp(t.x + 0.04, 0, 1), y: clamp(t.y + 0.04, 0, 1) };
  state.texts.push(copy);
  selectedId = copy.id;
  syncTextPanel();
  requestRender();
  commit();
});

function deleteSelectedText() {
  if (!selectedId) return;
  state.texts = state.texts.filter((t) => t.id !== selectedId);
  selectedId = null;
  syncTextPanel();
  requestRender();
  commit();
}
$('#btn-del-text').addEventListener('click', deleteSelectedText);

/* ---------- AI: hapus latar ---------- */

// canvas hasil hapus-latar -> { src: foto sebelum dihapus, cut: potongan transparan, bg }
const cutInfo = new WeakMap();
let aiBusy = false;
let aiReady = false;
let bgChoice = { type: 'transparent', color: '#4f7cff', blur: 50 };

const aiModelInputs = $$('input[name="ai-model"]');
const selectedModel = () => aiModelInputs.find((i) => i.checked)?.value || 'fast';

async function initAIPanel() {
  if (aiReady) return;
  aiReady = true;
  const gpuOk = await hasWebGPU();
  const q = aiModelInputs.find((i) => i.value === 'quality');
  const f = aiModelInputs.find((i) => i.value === 'fast');
  if (!gpuOk) {
    q.disabled = true;
    $('#mq-note').textContent = 'Browser ini belum mendukung WebGPU, jadi model ini terlalu lambat';
  }
  (gpuOk ? q : f).checked = true;
  for (const id of Object.keys(MODELS)) {
    if (await isModelCached(id)) $(id === 'quality' ? '#mq-size' : '#mf-size').textContent = 'sudah diunduh ✓';
  }
}

function setAIStatus(text, progress) {
  $('#ai-progress').hidden = !text;
  $('#ai-status').textContent = text || '';
  const bar = $('#ai-bar');
  const wrap = bar.parentElement;
  wrap.classList.toggle('indeterminate', progress == null);
  bar.style.width = progress == null ? '' : `${Math.round(progress * 100)}%`;
}

async function removeBackground() {
  if (!state.base || aiBusy) return;
  aiBusy = true;
  const btn = $('#btn-rmbg');
  btn.disabled = true;
  const id = selectedModel();
  const t0 = performance.now();
  try {
    // kalau foto ini sudah hasil hapus latar, proses ulang dari foto aslinya
    const prev = cutInfo.get(state.base);
    const source = prev ? prev.src : state.base;
    const mask = await computeMask(source, id, (s) => {
      if (s.phase === 'engine') setAIStatus('Memuat mesin AI…');
      else if (s.phase === 'download') setAIStatus(`Mengunduh model… ${s.loadedMB.toFixed(1)} / ${s.totalMB} MB`, s.progress);
      else if (s.phase === 'init') setAIStatus('Menyiapkan model (pertama kali agak lama)…');
      else if (s.phase === 'run') setAIStatus('Memisahkan objek dari latar…');
    });
    const cut = applyMask(source, mask);
    const info = { src: source, cut };
    bgChoice = { ...bgChoice, type: 'transparent' };
    const result = composeBackground(info, bgChoice);
    cutInfo.set(result, { ...info, bg: { ...bgChoice } });
    state.base = result;
    commit();
    syncUI();
    requestRender(true);
    $(id === 'quality' ? '#mq-size' : '#mf-size').textContent = 'sudah diunduh ✓';
    toast(`Latar dihapus dalam ${((performance.now() - t0) / 1000).toFixed(1)} detik.`);
  } catch (err) {
    console.error(err);
    toast(navigator.onLine ? 'Gagal menghapus latar. Coba model "Cepat".' : 'Butuh internet untuk mengunduh model pertama kali.');
  } finally {
    setAIStatus('');
    aiBusy = false;
    btn.disabled = false;
  }
}
$('#btn-rmbg').addEventListener('click', removeBackground);

function applyBackground(commitNow = true) {
  const info = cutInfo.get(state.base);
  if (!info) return;
  const result = composeBackground(info, bgChoice);
  cutInfo.set(result, { src: info.src, cut: info.cut, bg: { ...bgChoice } });
  state.base = result;
  requestRender(true);
  if (commitNow) commit();
}

function syncAIPanel() {
  const info = state.base && cutInfo.get(state.base);
  $('#bg-options').hidden = !info;
  $('#btn-rmbg').textContent = info ? 'Hapus latar lagi (pakai model terpilih)' : 'Hapus latar';
  if (!info) return;
  bgChoice = { ...bgChoice, ...info.bg };
  const chipVal = bgChoice.type === 'color' && bgChoice.color === '#ffffff' ? 'white' : bgChoice.type;
  $$('#bg-chips .chip').forEach((c) => c.classList.toggle('active', c.dataset.bg === chipVal));
  $('#bg-color-row').hidden = chipVal !== 'color';
  $('#bg-blur-row').hidden = chipVal !== 'blur';
  if (chipVal === 'color') $('#bg-color').value = bgChoice.color;
  $('#bg-blur').value = bgChoice.blur;
  $('#bg-blur-out').textContent = bgChoice.blur;
  paintSlider($('#bg-blur'));
}

$$('#bg-chips .chip').forEach((chip) =>
  chip.addEventListener('click', () => {
    const v = chip.dataset.bg;
    if (v === 'white') bgChoice = { ...bgChoice, type: 'color', color: '#ffffff' };
    else if (v === 'color') bgChoice = { ...bgChoice, type: 'color', color: $('#bg-color').value === '#ffffff' ? '#4f7cff' : $('#bg-color').value };
    else bgChoice = { ...bgChoice, type: v };
    applyBackground();
    syncAIPanel();
  })
);
$('#bg-color').addEventListener('input', () => {
  bgChoice = { ...bgChoice, type: 'color', color: $('#bg-color').value };
  applyBackground(false);
});
$('#bg-color').addEventListener('change', commit);
$('#bg-blur').addEventListener('input', () => {
  bgChoice = { ...bgChoice, type: 'blur', blur: +$('#bg-blur').value };
  $('#bg-blur-out').textContent = bgChoice.blur;
  paintSlider($('#bg-blur'));
  applyBackground(false);
});
$('#bg-blur').addEventListener('change', commit);

function syncUI() {
  ADJUSTMENTS.forEach((a) => syncAdjRow(a.key));
  syncPresetUI();
  syncTextPanel();
  syncAIPanel();
  if (activePanel === 'filters') buildThumbs();
  updateButtons();
}

/* ============================== TOPBAR ============================== */

const fileInput = $('#file-input');
$('#btn-open').addEventListener('click', () => fileInput.click());
$('#empty-state').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  loadFile(fileInput.files[0]);
  fileInput.value = '';
});
$('#btn-undo').addEventListener('click', undo);
$('#btn-redo').addEventListener('click', redo);

$('#btn-reset').addEventListener('click', () => {
  if (!original) return;
  state.base = original;
  state.adj = defaultAdjustments();
  state.preset = 'none';
  state.strength = 100;
  state.texts = [];
  selectedId = null;
  if (crop) resetCropRect();
  syncUI();
  requestRender(true);
  commit();
  toast('Dikembalikan ke foto asli. Bisa di-undo.');
});

function setCompare(on) {
  if (!state.base || comparing === on) return;
  comparing = on;
  $('#compare-badge').hidden = !on;
  $('#btn-compare').classList.toggle('active', on);
  requestRender();
}
const cmp = $('#btn-compare');
cmp.addEventListener('pointerdown', () => setCompare(true));
['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => cmp.addEventListener(ev, () => setCompare(false)));

/* ============================== EXPORT ============================== */

const dlg = $('#export-dialog');
const exFormat = $('#ex-format');
const exQuality = $('#ex-quality');
const exScale = $('#ex-scale');

function updateExportInfo() {
  const s = +exScale.value;
  $('#ex-quality-row').hidden = exFormat.value === 'image/png';
  $('#ex-quality-out').textContent = exQuality.value;
  paintSlider(exQuality);
  if (state.base) {
    $('#ex-info').textContent = `${Math.round(state.base.width * s)} × ${Math.round(state.base.height * s)} px`;
  }
}
[exFormat, exQuality, exScale].forEach((el) => el.addEventListener('input', updateExportInfo));

function openExport() {
  if (!state.base) return;
  // foto dengan latar transparan: default-kan ke PNG supaya transparansinya tidak hilang
  if (cutInfo.get(state.base)?.bg.type === 'transparent' && exFormat.value === 'image/jpeg') exFormat.value = 'image/png';
  updateExportInfo();
  dlg.showModal();
}
$('#btn-export').addEventListener('click', openExport);

$('#ex-go').addEventListener('click', async (e) => {
  e.preventDefault();
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = 'Memproses…';
  await new Promise((r) => setTimeout(r, 30)); // biar label sempat ter-render
  try {
    await exportImage(exFormat.value, +exQuality.value / 100, +exScale.value);
    dlg.close();
  } catch (err) {
    console.error(err);
    toast('Gagal export. Coba ukuran yang lebih kecil.');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Download';
  }
});

async function exportImage(type, quality, scale) {
  const b = state.base;
  const w = Math.max(1, Math.round(b.width * scale));
  const h = Math.max(1, Math.round(b.height * scale));
  const c = geo.makeCanvas(w, h);
  const cctx = c.getContext('2d', { willReadFrequently: true });
  if (type === 'image/jpeg') {
    cctx.fillStyle = '#fff'; // JPEG tidak punya transparansi
    cctx.fillRect(0, 0, w, h);
  }
  cctx.imageSmoothingQuality = 'high';
  cctx.drawImage(b, 0, 0, w, h);
  const preset = getPreset(state.preset);
  if (useGPU() && w <= gpu.maxSize && h <= gpu.maxSize) {
    gpu.setSource(c);
    gpu.render(w, h, state.adj, preset, state.strength / 100);
    gpuHoldsPreview = false;
    cctx.clearRect(0, 0, w, h);
    cctx.drawImage(gpu.canvas, 0, 0);
    requestRender();
  } else {
    // fallback CPU (WebGL tidak ada, atau foto melebihi batas tekstur GPU)
    const data = cctx.getImageData(0, 0, w, h);
    processImageData(data, data, state.adj, preset, state.strength / 100);
    cctx.putImageData(data, 0, 0);
  }
  drawTexts(cctx, state.texts, w, h);

  const blob = await new Promise((res) => c.toBlob(res, type, quality));
  if (!blob) throw new Error('toBlob gagal');
  if (blob.type !== type) toast('Browser ini tidak mendukung format itu, disimpan sebagai PNG.');
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[blob.type] || 'png';
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${fileBaseName}-olah.${ext}`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  toast(`Tersimpan: ${a.download} (${(blob.size / 1024 / 1024).toFixed(2)} MB)`);
}

/* ============================== GLOBAL INPUT ============================== */

// drag & drop
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
  e.preventDefault();
  dragDepth += 1;
  document.body.classList.add('dragging');
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) document.body.classList.remove('dragging');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  const file = [...(e.dataTransfer?.files || [])].find((f) => f.type.startsWith('image/'));
  if (file) loadFile(file);
});

// paste
window.addEventListener('paste', (e) => {
  const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
  if (item) {
    e.preventDefault();
    loadFile(item.getAsFile());
  }
});

// keyboard
const isTyping = (el) => el && (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || (el.tagName === 'INPUT' && !['range', 'checkbox', 'color'].includes(el.type)));

window.addEventListener('keydown', (e) => {
  if (dlg.open) return;
  const mod = e.ctrlKey || e.metaKey;
  const typing = isTyping(document.activeElement);
  const key = e.key.toLowerCase();
  if (mod && key === 'o') { e.preventDefault(); fileInput.click(); return; }
  if (mod && key === 's') { e.preventDefault(); openExport(); return; }
  if (typing) return;
  if (mod && key === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
  else if (mod && (key === 'y' || (key === 'z' && e.shiftKey))) { e.preventDefault(); redo(); }
  else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId) { e.preventDefault(); deleteSelectedText(); }
  else if (e.key === '\\') setCompare(true);
  else if (e.key === 'Enter' && crop) applyCrop();
  else if (e.key === 'Escape') {
    if (crop) resetCropRect();
    else if (selectedId) { selectedId = null; syncTextPanel(); requestRender(); }
  }
});
window.addEventListener('keyup', (e) => {
  if (e.key === '\\') setCompare(false);
});

window.addEventListener('beforeunload', (e) => {
  if (hIndex > 0) e.preventDefault();
});

window.addEventListener('resize', () => requestRender());

/* ============================== TOAST ============================== */

let toastTimer = 0;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
}

syncUI();
