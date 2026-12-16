// Preset filter = kombinasi adjustment + efek warna opsional.
// `adj` ditambahkan ke nilai slider user, dikali kekuatan preset.

export const PRESETS = [
  { id: 'none', name: 'Asli' },
  { id: 'vivid', name: 'Vivid', adj: { contrast: 15, saturation: 20, vibrance: 25 } },
  { id: 'warm', name: 'Hangat', adj: { temperature: 35, saturation: 8, contrast: 5 } },
  { id: 'cool', name: 'Sejuk', adj: { temperature: -35, tint: -5, contrast: 5 } },
  { id: 'golden', name: 'Golden', adj: { temperature: 40, exposure: 5, highlights: -10, vibrance: 20 },
    split: { shadow: [10, 0, -10], highlight: [20, 10, -15] } },
  { id: 'cinema', name: 'Sinematik', adj: { contrast: 20, saturation: -10 },
    split: { shadow: [-18, 6, 22], highlight: [24, 8, -18] } },
  { id: 'drama', name: 'Dramatis', adj: { contrast: 35, highlights: -30, shadows: 25, saturation: -15, vignette: 40 } },
  { id: 'vintage', name: 'Vintage', adj: { temperature: 20, saturation: -25, fade: 30, contrast: -10, vignette: 35 },
    split: { shadow: [0, 10, 20], highlight: [20, 10, -10] } },
  { id: 'fade', name: 'Pudar', adj: { fade: 40, contrast: -15, saturation: -15 } },
  { id: 'pastel', name: 'Pastel', adj: { brightness: 12, contrast: -20, saturation: -20, fade: 20, tint: 8 } },
  { id: 'mint', name: 'Mint', adj: { tint: -20, temperature: -10, fade: 15, saturation: -5 } },
  { id: 'bw', name: 'B&W', mono: true, adj: { contrast: 15 } },
  { id: 'noir', name: 'Noir', mono: true, adj: { contrast: 45, shadows: -20, vignette: 45 } },
  { id: 'sepia', name: 'Sepia', sepia: true, adj: { contrast: 5, fade: 10 } },
];

const byId = new Map(PRESETS.map((p) => [p.id, p]));
export const getPreset = (id) => byId.get(id) || PRESETS[0];
