// Operasi geometri: semuanya menghasilkan canvas baru (immutable),
// jadi undo cukup menyimpan referensi canvas lama.

export function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

/** r = {x, y, w, h} dalam koordinat relatif 0..1 */
export function cropCanvas(src, r) {
  const sx = Math.round(r.x * src.width);
  const sy = Math.round(r.y * src.height);
  const sw = Math.max(1, Math.min(src.width - sx, Math.round(r.w * src.width)));
  const sh = Math.max(1, Math.min(src.height - sy, Math.round(r.h * src.height)));
  const c = makeCanvas(sw, sh);
  c.getContext('2d').drawImage(src, sx, sy, sw, sh, 0, 0, sw, sh);
  return c;
}

export const cropTexts = (texts, r) =>
  texts.map((t) => ({ ...t, x: (t.x - r.x) / r.w, y: (t.y - r.y) / r.h, size: t.size / r.w }));

/** dir: 1 = searah jarum jam, -1 = berlawanan */
export function rotateCanvas(src, dir) {
  const c = makeCanvas(src.height, src.width);
  const ctx = c.getContext('2d');
  if (dir > 0) {
    ctx.translate(c.width, 0);
    ctx.rotate(Math.PI / 2);
  } else {
    ctx.translate(0, c.height);
    ctx.rotate(-Math.PI / 2);
  }
  ctx.drawImage(src, 0, 0);
  return c;
}

export const rotateTexts = (texts, dir, oldW, newW) =>
  texts.map((t) => ({
    ...t,
    x: dir > 0 ? 1 - t.y : t.y,
    y: dir > 0 ? t.x : 1 - t.x,
    size: (t.size * oldW) / newW,
  }));

/** axis: 'h' = cermin horizontal, 'v' = vertikal */
export function flipCanvas(src, axis) {
  const c = makeCanvas(src.width, src.height);
  const ctx = c.getContext('2d');
  if (axis === 'h') {
    ctx.translate(c.width, 0);
    ctx.scale(-1, 1);
  } else {
    ctx.translate(0, c.height);
    ctx.scale(1, -1);
  }
  ctx.drawImage(src, 0, 0);
  return c;
}

export const flipTexts = (texts, axis) =>
  texts.map((t) => (axis === 'h' ? { ...t, x: 1 - t.x } : { ...t, y: 1 - t.y }));
