// Pipeline pemrosesan pixel. Semua jalan di CPU lewat ImageData,
// jadi hasil preview dan export identik di semua browser.

export const ADJUSTMENTS = [
  { key: 'exposure', label: 'Eksposur', min: -100, max: 100 },
  { key: 'brightness', label: 'Kecerahan', min: -100, max: 100 },
  { key: 'contrast', label: 'Kontras', min: -100, max: 100 },
  { key: 'highlights', label: 'Highlight', min: -100, max: 100 },
  { key: 'shadows', label: 'Bayangan', min: -100, max: 100 },
  { key: 'saturation', label: 'Saturasi', min: -100, max: 100 },
  { key: 'vibrance', label: 'Vibrance', min: -100, max: 100 },
  { key: 'temperature', label: 'Suhu', min: -100, max: 100 },
  { key: 'tint', label: 'Tint', min: -100, max: 100 },
  { key: 'fade', label: 'Fade', min: 0, max: 100 },
  { key: 'vignette', label: 'Vignette', min: 0, max: 100 },
  { key: 'grain', label: 'Grain', min: 0, max: 100 },
];

export const defaultAdjustments = () =>
  Object.fromEntries(ADJUSTMENTS.map((a) => [a.key, 0]));

const smoothstep = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/**
 * Ubah nilai slider + preset jadi parameter numerik pipeline.
 * Dipakai bersama oleh jalur CPU (di bawah) dan GPU (gl.js) supaya hasilnya identik.
 */
export function computeParams(adj, preset, strength = 1) {
  const s = preset && preset.id !== 'none' ? strength : 0;
  const pa = (preset && preset.adj) || {};
  const e = {};
  for (const a of ADJUSTMENTS) e[a.key] = (adj[a.key] || 0) + (pa[a.key] || 0) * s;
  const c = e.contrast;
  const split = preset && preset.split;
  return {
    expMul: Math.pow(2, e.exposure / 50), // ±2 stop
    bri: e.brightness * 0.6,
    contrast: c,
    cf: (259 * (c + 255)) / (255 * (259 - c)),
    hi: e.highlights / 100,
    sh: e.shadows / 100,
    sat: 1 + e.saturation / 100,
    vib: e.vibrance / 100,
    temp: e.temperature * 0.35,
    tint: e.tint * 0.3,
    fade: e.fade * 0.6,
    vig: e.vignette / 100,
    grain: e.grain * 0.45,
    mono: preset && preset.mono ? s : 0,
    sepia: preset && preset.sepia ? s : 0,
    splitAmt: split ? (split.amount ?? 1) * s : 0,
    splitShadow: split ? split.shadow : [0, 0, 0],
    splitHighlight: split ? split.highlight : [0, 0, 0],
  };
}

/**
 * Jalur CPU: proses `src` ke `out` (boleh objek yang sama untuk proses in-place).
 * Dipakai untuk thumbnail filter dan sebagai fallback kalau WebGL tidak tersedia.
 * @param {ImageData} src
 * @param {ImageData} out
 * @param {Record<string, number>} adj   nilai slider user
 * @param {object} preset                 preset filter (lihat presets.js)
 * @param {number} strength               kekuatan preset 0..1
 */
export function processImageData(src, out, adj, preset, strength = 1) {
  const P = computeParams(adj, preset, strength);
  const d = src.data;
  const o = out.data;
  const w = src.width;
  const h = src.height;

  const { expMul, bri, cf, hi, sh, sat, vib, temp, tint, fade, vig, grain, mono, sepia, splitAmt } = P;
  const c = P.contrast;
  const fadeMul = 1 - fade / 255;
  const split = { shadow: P.splitShadow, highlight: P.splitHighlight };

  const cx = w / 2;
  const cy = h / 2;
  const invR = 1 / Math.sqrt(cx * cx + cy * cy);

  for (let y = 0; y < h; y++) {
    const dy = (y - cy) * (y - cy);
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      let r = d[i];
      let g = d[i + 1];
      let b = d[i + 2];
      const a = d[i + 3];

      // eksposur & kecerahan
      if (expMul !== 1) { r *= expMul; g *= expMul; b *= expMul; }
      if (bri) { r += bri; g += bri; b += bri; }

      // white balance
      if (temp) { r += temp; b -= temp; }
      if (tint) { g -= tint; r += tint * 0.5; b += tint * 0.5; }

      // highlight / bayangan
      if (hi || sh) {
        let L = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
        L = L < 0 ? 0 : L > 1 ? 1 : L;
        const delta = sh * (1 - L) * (1 - L) * 80 + hi * L * L * 80;
        r += delta; g += delta; b += delta;
      }

      // kontras
      if (c) {
        r = cf * (r - 128) + 128;
        g = cf * (g - 128) + 128;
        b = cf * (b - 128) + 128;
      }

      // saturasi & vibrance
      if (sat !== 1 || vib) {
        const L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        let k = sat;
        if (vib) {
          const mx = Math.max(r, g, b);
          const mn = Math.min(r, g, b);
          const cur = Math.min(1, Math.max(0, (mx - mn) / 255));
          k *= 1 + vib * (1 - cur);
        }
        r = L + (r - L) * k;
        g = L + (g - L) * k;
        b = L + (b - L) * k;
      }

      // hitam-putih
      if (mono) {
        const L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r += (L - r) * mono; g += (L - g) * mono; b += (L - b) * mono;
      }

      // sepia
      if (sepia) {
        const sr = 0.393 * r + 0.769 * g + 0.189 * b;
        const sg = 0.349 * r + 0.686 * g + 0.168 * b;
        const sb = 0.272 * r + 0.534 * g + 0.131 * b;
        r += (sr - r) * sepia; g += (sg - g) * sepia; b += (sb - b) * sepia;
      }

      // split toning (warna beda di bayangan & highlight)
      if (splitAmt) {
        let L = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
        L = L < 0 ? 0 : L > 1 ? 1 : L;
        const ws = (1 - L) * splitAmt;
        const wh = L * splitAmt;
        r += split.shadow[0] * ws + split.highlight[0] * wh;
        g += split.shadow[1] * ws + split.highlight[1] * wh;
        b += split.shadow[2] * ws + split.highlight[2] * wh;
      }

      // fade (angkat titik hitam)
      if (fade) {
        r = fade + r * fadeMul; g = fade + g * fadeMul; b = fade + b * fadeMul;
      }

      // vignette
      if (vig) {
        const dist = Math.sqrt((x - cx) * (x - cx) + dy) * invR;
        const m = 1 - vig * 0.85 * smoothstep(0.35, 1.05, dist);
        r *= m; g *= m; b *= m;
      }

      // grain (deterministik supaya tidak berkedip saat geser slider)
      if (grain) {
        const n = (((Math.imul(i + 1, 2654435761) >>> 0) & 1023) / 1023 - 0.5) * grain;
        r += n; g += n; b += n;
      }

      // Uint8ClampedArray otomatis membulatkan & membatasi 0..255
      o[i] = r;
      o[i + 1] = g;
      o[i + 2] = b;
      o[i + 3] = a;
    }
  }
  return out;
}
