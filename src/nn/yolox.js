/**
 * YOLOX output decoding, in plain JavaScript (runs in the browser and in Node tests).
 *
 * Each head (stride 8, 16, 32) predicts, per grid cell: box offset and log size (4), objectness (1)
 * and class scores (here only the vehicle classes). A cell's box is centred at
 * (cell + offset) * stride, sized exp(log size) * stride; its score is sigmoid(obj) * sigmoid(class).
 */

const sigmoid = (v) => 1 / (1 + Math.exp(-v));

/**
 * @param heads  [{ stride, n, reg: Float32Array(4·n·n), obj: Float32Array(n·n), cls: Float32Array(C·n·n) }],
 *               channel-major (channel c of cell (x, y) at c·n·n + y·n + x)
 * @returns      [{ x0, y0, x1, y1, score, cls }] in input pixels, before NMS
 */
export function decodeHeads(heads, threshold) {
  const out = [];
  for (const { stride, n, reg, obj, cls } of heads) {
    const nn = n * n, classes = cls.length / nn;
    for (let i = 0; i < nn; i++) {
      const o = sigmoid(obj[i]);
      if (o < threshold) continue; // score = o · class ≤ o
      let best = 0, bc = -Infinity;
      for (let c = 0; c < classes; c++) if (cls[c * nn + i] > bc) { bc = cls[c * nn + i]; best = c; }
      const score = o * sigmoid(bc);
      if (score < threshold) continue;
      const x = i % n, y = (i / n) | 0;
      const cx = (reg[i] + x) * stride, cy = (reg[nn + i] + y) * stride;
      const w = Math.exp(reg[2 * nn + i]) * stride, h = Math.exp(reg[3 * nn + i]) * stride;
      out.push({ x0: cx - w / 2, y0: cy - h / 2, x1: cx + w / 2, y1: cy + h / 2, score, cls: best });
    }
  }
  return out;
}

export function boxIou(a, b) {
  const ix = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
  const iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  const inter = ix * iy;
  return inter / ((a.x1 - a.x0) * (a.y1 - a.y0) + (b.x1 - b.x0) * (b.y1 - b.y0) - inter || 1);
}

/** Non-maximum suppression across classes: the best box wins, boxes overlapping it more than `iou` go. */
export function nms(dets, iou = 0.45) {
  const keep = [];
  for (const d of [...dets].sort((a, b) => b.score - a.score)) if (keep.every((k) => boxIou(d, k) < iou)) keep.push(d);
  return keep;
}

/** Letterbox: the scale and size at which a crop of `w` × `h` fits a square input of `size`. */
export function letterbox(w, h, size) {
  const r = Math.min(size / w, size / h);
  return { r, w: Math.floor(w * r), h: Math.floor(h * r) };
}
