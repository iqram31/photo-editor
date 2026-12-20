# Olah — Editor Foto di Browser

Editor foto yang jalan 100% di browser. Foto tidak pernah diunggah ke server mana pun.
Bisa di-host gratis di GitHub Pages.

## Fitur

- **Buka foto**: drag & drop, pilih file, atau paste (Ctrl+V). Orientasi EXIF otomatis dibetulkan.
- **Atur**: eksposur, kecerahan, kontras, highlight, bayangan, saturasi, vibrance, suhu, tint, fade, vignette, grain.
- **Filter**: 13 preset (Vivid, Sinematik, Vintage, B&W, Noir, Sepia, dll.) dengan slider kekuatan.
- **Potong & putar**: crop bebas atau rasio (1:1, 4:5, 3:2, 16:9, 9:16, asli), putar 90°, balik horizontal/vertikal.
- **Teks**: beberapa layer teks, bisa diseret, dengan pilihan font, ukuran, warna, tebal, garis tepi, dan bayangan.
- **Undo/redo** (40 langkah), **bandingkan** dengan foto asli (tahan tombol atau `\`).
- **Download & kompres**: JPEG, WebP, PNG (plus AVIF kalau browser mendukung). Preset kompresi Terbaik/Seimbang/Kecil, slider kualitas, mode *target ukuran file* (misalnya maks 200 KB: kualitas dicari otomatis, resolusi diturunkan kalau perlu), batas resolusi (maks 4K/2048/1920/1280/800 px), dan perkiraan ukuran file secara langsung.
- **Hapus latar (AI)**: gratis, diproses di perangkat user. Latar bisa diganti transparan, warna (termasuk merah/biru pas foto), warna bebas, gradasi, blur, atau foto sendiri. Pilih latar langsung, latar lama dihapus otomatis.
  - *Akurat*: ISNet fp16 (88 MB, MIT), butuh WebGPU, ±1 detik setelah model termuat.
  - *Cepat*: U²-Netp (4.6 MB, Apache-2.0), jalan di semua browser.
  - Mesin AI ([ONNX Runtime Web](https://onnxruntime.ai/), dari jsDelivr) dan model (dari Hugging Face) baru diunduh saat fitur dipakai, lalu model disimpan di Cache Storage.

Pemrosesan pakai **WebGL (GPU)** supaya slider real-time. Kalau WebGL tidak tersedia,
otomatis pindah ke jalur CPU dengan rumus yang sama (`src/pipeline.js` ↔ `src/gl.js`).

### Shortcut

| Tombol | Aksi |
| --- | --- |
| Ctrl+O | Buka foto |
| Ctrl+S | Export |
| Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y | Undo / Redo |
| `\` (tahan) | Lihat foto asli |
| Delete | Hapus teks terpilih |
| Enter / Esc | Terapkan / reset area potong |

## Menjalankan di lokal

```bash
npm install
npm run dev       # http://localhost:5173
npm run build     # hasil di dist/
```

## Deploy ke GitHub Pages

1. Buat repo baru di GitHub, lalu push proyek ini ke branch `main`:
   ```bash
   git init -b main
   git add .
   git commit -m "Olah photo editor"
   git remote add origin https://github.com/<username>/<nama-repo>.git
   git push -u origin main
   ```
2. Di repo GitHub: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. Workflow `.github/workflows/deploy.yml` akan build dan deploy otomatis setiap push ke `main`.
   Situs akan tersedia di `https://<username>.github.io/<nama-repo>/`.

## Struktur

```
src/
  main.js      UI, state, undo/redo, crop, drag teks, export
  pipeline.js  daftar adjustment + rumus pemrosesan (jalur CPU)
  gl.js        rumus yang sama dalam shader WebGL (jalur GPU)
  presets.js   preset filter
  text.js      render layer teks
  geometry.js  crop / putar / balik
  ai/bgremove.js  hapus latar: unduh model, inferensi, ganti latar
  style.css
```

## Ide pengembangan berikutnya

- Upscale 2x/4x (Real-ESRGAN), hapus objek (LaMa)
- Curves & histogram, sharpen, blur
- Sticker, shapes, dan brush
- Batch resize/convert, lalu download ZIP
- PWA (bisa di-install dan jalan offline)
