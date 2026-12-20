// Hapus latar belakang dengan model AI yang jalan di browser (onnxruntime-web).
// Mesin AI dan model baru diunduh saat fitur ini pertama kali dipakai,
// lalu model disimpan di Cache Storage supaya kunjungan berikutnya tidak unduh ulang.

const ORT_VERSION = '1.31.1';
const ORT_BASE = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`;
const CACHE_NAME = 'olah-ai-models-v1';

export const MODELS = {
  quality: {
    id: 'quality',
    name: 'Akurat',
    model: 'ISNet',
    license: 'MIT',
    // di-pin ke commit tertentu supaya model tidak berubah diam-diam
    url: 'https://huggingface.co/imgly/isnet-general-onnx/resolve/440dea96dd4a3b06bbbf5abec3e26569dd7ec49f/onnx/model_fp16.onnx',
    mb: 88,
    size: 1024,
    mean: [128, 128, 128],
    std: [256, 256, 256],
    needsWebGPU: true, // di CPU butuh ~1 menit, tidak layak
  },
  fast: {
    id: 'fast',
    name: 'Cepat',
    model: 'U²-Netp',
    license: 'Apache-2.0',
    url: 'https://huggingface.co/BritishWerewolf/U-2-Netp/resolve/7112208dbac3a3642496c8d54e2f0f9bb3dc1dc8/onnx/model.onnx',
    mb: 4.6,
    size: 320,
    mean: [0.485 * 255, 0.456 * 255, 0.406 * 255],
    std: [0.229 * 255, 0.224 * 255, 0.225 * 255],
    needsWebGPU: false,
  },
};

let ortPromise = null;
let webgpuPromise = null;
const sessions = new Map();

export function hasWebGPU() {
  webgpuPromise ??= (async () => {
    try {
      return !!(navigator.gpu && (await navigator.gpu.requestAdapter()));
    } catch {
      return false;
    }
  })();
  return webgpuPromise;
}

function loadOrt() {
  ortPromise ??= import(/* @vite-ignore */ `${ORT_BASE}ort.webgpu.min.mjs`)
    .then((ort) => {
      ort.env.wasm.wasmPaths = ORT_BASE;
      ort.env.logLevel = 'error';
      return ort;
    })
    .catch((err) => {
      ortPromise = null; // izinkan coba lagi
      throw err;
    });
  return ortPromise;
}

async function fetchWithProgress(url, onProgress) {
  let cache = null;
  try {
    cache = await caches.open(CACHE_NAME);
    const hit = await cache.match(url);
    if (hit) return new Uint8Array(await hit.arrayBuffer());
  } catch {
    cache = null; // Cache Storage tidak tersedia (mis. mode privat): unduh biasa
  }

  const res = await fetch(url);
  if (!res.ok) throw new Error(`Gagal mengunduh model (HTTP ${res.status})`);
  const total = +res.headers.get('content-length') || 0;
  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress?.(total ? loaded / total : 0, loaded);
  }
  const bytes = new Uint8Array(loaded);
  let off = 0;
  for (const c of chunks) {
    bytes.set(c, off);
    off += c.length;
  }
  try {
    await cache?.put(url, new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } }));
  } catch {
    /* kuota penuh: tidak apa-apa, cuma tidak tersimpan */
  }
  return bytes;
}

export async function isModelCached(id) {
  try {
    const cache = await caches.open(CACHE_NAME);
    return !!(await cache.match(MODELS[id].url));
  } catch {
    return false;
  }
}

async function getSession(id, onStatus) {
  if (sessions.has(id)) return sessions.get(id);
  const cfg = MODELS[id];
  onStatus?.({ phase: 'engine' });
  const [ort, gpu] = await Promise.all([loadOrt(), hasWebGPU()]);
  const bytes = await fetchWithProgress(cfg.url, (p, loaded) =>
    onStatus?.({ phase: 'download', progress: p, loadedMB: loaded / 1e6, totalMB: cfg.mb })
  );
  onStatus?.({ phase: 'init' });
  const session = await ort.InferenceSession.create(bytes, {
    executionProviders: gpu ? ['webgpu', 'wasm'] : ['wasm'],
    graphOptimizationLevel: 'all',
  });
  const entry = { ort, session, cfg };
  sessions.set(id, entry);
  return entry;
}

const nextFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

/**
 * Buat mask latar depan untuk `source`.
 * @param {HTMLCanvasElement} source
 * @param {'quality'|'fast'} id
 * @param {(s: object) => void} onStatus
 * @returns {Promise<HTMLCanvasElement>} canvas mask (alpha = latar depan), ukuran = input model
 */
export async function computeMask(source, id, onStatus) {
  const { ort, session, cfg } = await getSession(id, onStatus);
  onStatus?.({ phase: 'run' });
  await nextFrame(); // biar status sempat tampil sebelum proses berat

  const S = cfg.size;
  const tmp = document.createElement('canvas');
  tmp.width = S;
  tmp.height = S;
  const tctx = tmp.getContext('2d', { willReadFrequently: true });
  tctx.imageSmoothingQuality = 'high';
  tctx.drawImage(source, 0, 0, S, S);
  const px = tctx.getImageData(0, 0, S, S).data;

  // RGBA (HWC) -> float32 CHW, dinormalisasi
  const n = S * S;
  const input = new Float32Array(3 * n);
  const [mr, mg, mb] = cfg.mean;
  const [sr, sg, sb] = cfg.std;
  for (let i = 0; i < n; i++) {
    input[i] = (px[i * 4] - mr) / sr;
    input[n + i] = (px[i * 4 + 1] - mg) / sg;
    input[2 * n + i] = (px[i * 4 + 2] - mb) / sb;
  }

  const feeds = { [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, S, S]) };
  const results = await session.run(feeds);
  const out = results[session.outputNames[0]];
  const pred = out.data;

  // normalisasi min-max (sama seperti rembg)
  let mn = Infinity;
  let mx = -Infinity;
  for (let i = 0; i < n; i++) {
    const v = pred[i];
    if (v < mn) mn = v;
    if (v > mx) mx = v;
  }
  const range = mx - mn || 1;

  const mask = document.createElement('canvas');
  mask.width = S;
  mask.height = S;
  const mctx = mask.getContext('2d');
  const md = mctx.createImageData(S, S);
  for (let i = 0; i < n; i++) md.data[i * 4 + 3] = ((pred[i] - mn) / range) * 255;
  mctx.putImageData(md, 0, 0);
  for (const t of Object.values(results)) t.dispose?.();
  return mask;
}

/** Terapkan mask ke source: hasilnya canvas baru dengan latar transparan. */
export function applyMask(source, mask) {
  const c = document.createElement('canvas');
  c.width = source.width;
  c.height = source.height;
  const ctx = c.getContext('2d');
  ctx.drawImage(source, 0, 0);
  ctx.globalCompositeOperation = 'destination-in';
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(mask, 0, 0, c.width, c.height);
  return c;
}

/** Gradasi siap pakai untuk latar. */
export const BG_GRADIENTS = [
  { id: 'studio', name: 'Studio', radial: true, stops: ['#fafafa', '#b9b9b9'] },
  { id: 'sky', name: 'Langit', stops: ['#a1c4fd', '#c2e9fb'] },
  { id: 'sunset', name: 'Senja', stops: ['#ff9a8b', '#ff6a88', '#ffc3a0'] },
  { id: 'peach', name: 'Peach', stops: ['#ffecd2', '#fcb69f'] },
  { id: 'mint', name: 'Mint', stops: ['#d4fc79', '#96e6a1'] },
  { id: 'lavender', name: 'Lavender', stops: ['#e0c3fc', '#8ec5fc'] },
  { id: 'ocean', name: 'Laut', stops: ['#2193b0', '#6dd5ed'] },
  { id: 'dusk', name: 'Malam', stops: ['#2b5876', '#4e4376'] },
  { id: 'dark', name: 'Gelap', radial: true, stops: ['#3a3d46', '#0f1013'] },
];

export function makeGradient(ctx, g, W, H) {
  const grad = g.radial
    ? ctx.createRadialGradient(W / 2, H * 0.42, 0, W / 2, H * 0.42, Math.hypot(W, H) * 0.6)
    : ctx.createLinearGradient(0, 0, W * 0.35, H);
  g.stops.forEach((c, i) => grad.addColorStop(i / (g.stops.length - 1), c));
  return grad;
}

/** CSS untuk pratinjau swatch gradasi. */
export function gradientCSS(g) {
  return g.radial
    ? `radial-gradient(circle at 50% 42%, ${g.stops.join(', ')})`
    : `linear-gradient(160deg, ${g.stops.join(', ')})`;
}

/**
 * Susun ulang potongan di atas latar baru.
 * @param {{ src: HTMLCanvasElement, cut: HTMLCanvasElement }} info
 * @param {{ type: 'transparent'|'color'|'gradient'|'image'|'blur', color?: string, gradient?: string, image?: CanvasImageSource, blur?: number }} bg
 */
export function composeBackground(info, bg) {
  if (bg.type === 'transparent') return info.cut;
  const { width: W, height: H } = info.cut;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d');
  if (bg.type === 'color') {
    ctx.fillStyle = bg.color || '#ffffff';
    ctx.fillRect(0, 0, W, H);
  } else if (bg.type === 'gradient') {
    const g = BG_GRADIENTS.find((x) => x.id === bg.gradient) || BG_GRADIENTS[0];
    ctx.fillStyle = makeGradient(ctx, g, W, H);
    ctx.fillRect(0, 0, W, H);
  } else if (bg.type === 'image' && bg.image) {
    // "cover": isi penuh, potong kelebihan di tengah
    const im = bg.image;
    const s = Math.max(W / im.width, H / im.height);
    const dw = im.width * s;
    const dh = im.height * s;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(im, (W - dw) / 2, (H - dh) / 2, dw, dh);
  } else if (bg.type === 'blur') {
    // blur cepat & kompatibel semua browser: perkecil lalu perbesar lagi, dua tahap
    const amount = bg.blur ?? 50; // 0..100
    const f = Math.max(4, Math.round(4 + amount * 0.6));
    const sw = Math.max(1, Math.round(W / f));
    const sh = Math.max(1, Math.round(H / f));

    // 1) buang objeknya dulu supaya warnanya tidak "bocor" jadi halo di latar
    const holed = document.createElement('canvas');
    holed.width = W;
    holed.height = H;
    const hctx = holed.getContext('2d');
    hctx.drawImage(info.src, 0, 0);
    hctx.globalCompositeOperation = 'destination-out';
    hctx.drawImage(info.cut, 0, 0);

    // 2) perkecil (rata-rata berbobot alpha), lalu tambal lubang dari piksel tetangga
    const small = document.createElement('canvas');
    small.width = sw;
    small.height = sh;
    const sctx = small.getContext('2d', { willReadFrequently: true });
    sctx.imageSmoothingQuality = 'high';
    sctx.drawImage(holed, 0, 0, sw, sh);
    const img = sctx.getImageData(0, 0, sw, sh);
    fillHoles(img);
    sctx.putImageData(img, 0, 0);

    // 3) perbesar lagi dua tahap = blur halus
    const mid = document.createElement('canvas');
    mid.width = Math.max(1, sw * 2);
    mid.height = Math.max(1, sh * 2);
    const mctx = mid.getContext('2d');
    mctx.imageSmoothingQuality = 'high';
    mctx.drawImage(small, 0, 0, mid.width, mid.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(mid, 0, 0, W, H);
  }
  ctx.drawImage(info.cut, 0, 0);
  return c;
}

/**
 * Tambal piksel transparan dengan rata-rata tetangga yang sudah terisi (dilatasi berulang),
 * lalu jadikan semua piksel solid. Dipakai di gambar kecil, jadi murah.
 */
function fillHoles(img) {
  const { width: w, height: h, data: d } = img;
  const n = w * h;
  const filled = new Uint8Array(n);
  let empty = 0;
  for (let i = 0; i < n; i++) {
    if (d[i * 4 + 3] >= 24) filled[i] = 1;
    else empty++;
  }
  if (empty === n) return; // objek memenuhi seluruh foto
  const next = new Uint8Array(n);
  while (empty > 0) {
    next.set(filled);
    let changed = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (filled[i]) continue;
        let r = 0, g = 0, b = 0, k = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            const j = yy * w + xx;
            if (!filled[j]) continue;
            r += d[j * 4]; g += d[j * 4 + 1]; b += d[j * 4 + 2]; k++;
          }
        }
        if (k) {
          d[i * 4] = r / k; d[i * 4 + 1] = g / k; d[i * 4 + 2] = b / k;
          next[i] = 1;
          changed++;
        }
      }
    }
    if (!changed) break;
    filled.set(next);
    empty -= changed;
  }
  for (let i = 0; i < n; i++) d[i * 4 + 3] = 255;
}
