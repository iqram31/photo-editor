// Layer teks. Posisi (x, y) dan ukuran disimpan relatif terhadap gambar
// (0..1, ukuran = fraksi lebar gambar), jadi preview & export full-res konsisten.

export const FONTS = [
  { name: 'Sans', value: 'system-ui, "Segoe UI", Roboto, Helvetica, Arial, sans-serif' },
  { name: 'Serif', value: 'Georgia, "Times New Roman", serif' },
  { name: 'Impact', value: 'Impact, "Arial Black", sans-serif' },
  { name: 'Mono', value: '"Courier New", Consolas, monospace' },
  { name: 'Script', value: '"Brush Script MT", "Segoe Script", cursive' },
];

let counter = 0;
export function newText() {
  counter += 1;
  return {
    id: `t${Date.now().toString(36)}${counter}`,
    text: 'Teks kamu',
    x: 0.5,
    y: 0.5,
    size: 0.08,
    font: FONTS[0].value,
    color: '#ffffff',
    bold: true,
    stroke: '#000000',
    strokeWidth: 0,
    shadow: true,
  };
}

/**
 * Gambar semua teks ke ctx berukuran W x H.
 * @returns {Map<string, {x:number,y:number,w:number,h:number}>} kotak tiap teks (pixel)
 */
export function drawTexts(ctx, texts, W, H) {
  const boxes = new Map();
  for (const t of texts) {
    const px = Math.max(1, t.size * W);
    const lines = String(t.text).split('\n');
    const lineH = px * 1.2;
    const cx = t.x * W;
    const cy = t.y * H;
    const startY = cy - ((lines.length - 1) * lineH) / 2;

    ctx.save();
    ctx.font = `${t.bold ? 700 : 400} ${px}px ${t.font}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';

    let maxW = 0;
    lines.forEach((line, n) => {
      const y = startY + n * lineH;
      maxW = Math.max(maxW, ctx.measureText(line).width);
      if (t.shadow) {
        ctx.shadowColor = 'rgba(0,0,0,0.55)';
        ctx.shadowBlur = px * 0.15;
        ctx.shadowOffsetY = px * 0.04;
      }
      if (t.strokeWidth > 0) {
        ctx.lineWidth = (t.strokeWidth / 100) * px * 0.3;
        ctx.strokeStyle = t.stroke;
        ctx.strokeText(line, cx, y);
        ctx.shadowColor = 'transparent';
      }
      ctx.fillStyle = t.color;
      ctx.fillText(line, cx, y);
      ctx.shadowColor = 'transparent';
    });
    ctx.restore();

    const pad = px * 0.15;
    const bh = lines.length * lineH;
    boxes.set(t.id, {
      x: cx - maxW / 2 - pad,
      y: cy - bh / 2 - pad,
      w: maxW + pad * 2,
      h: bh + pad * 2,
    });
  }
  return boxes;
}
