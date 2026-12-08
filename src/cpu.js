/**
 * Plain-JavaScript reference implementations of a few filters.
 *
 * They do exactly what the shaders do (same kernel, same luminance weights,
 * same clamp-to-edge borders, same 8-bit storage between passes), so they serve two jobs:
 *   1. the in-page CPU vs GPU benchmark
 *   2. correctness checks: GPU output must match these within rounding error
 *
 * Images are RGBA Uint8Arrays of size w * h * 4.
 */

export const LUMA = [0.2126, 0.7152, 0.0722];

/** Normalized 1-D gaussian weights for offsets -r..r, r = ceil(3σ). */
export function gaussianKernel(sigma) {
  const s = Math.max(sigma, 0.01);
  const r = Math.ceil(s * 3);
  const k = new Float64Array(2 * r + 1);
  let sum = 0;
  for (let i = -r; i <= r; i++) sum += k[i + r] = Math.exp(-(i * i) / (2 * s * s));
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  return { r, k };
}

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
// what a GPU does when it stores a 0..1 float into an 8-bit texture
const toByte = (v) => Math.round(clamp(v, 0, 1) * 255);

/** One direction of a separable blur. dx,dy = (1,0) or (0,1). */
function blur1D(src, w, h, sigma, dx, dy) {
  const { r, k } = gaussianKernel(sigma);
  const out = new Uint8Array(src.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let R = 0, G = 0, B = 0;
      for (let i = -r; i <= r; i++) {
        const sx = clamp(x + dx * i, 0, w - 1), sy = clamp(y + dy * i, 0, h - 1);
        const j = (sy * w + sx) * 4, wt = k[i + r];
        R += src[j] * wt; G += src[j + 1] * wt; B += src[j + 2] * wt;
      }
      const o = (y * w + x) * 4;
      out[o] = toByte(R / 255); out[o + 1] = toByte(G / 255); out[o + 2] = toByte(B / 255); out[o + 3] = 255;
    }
  }
  return out;
}

/** Gaussian blur: horizontal pass, then vertical (as the shaders do). */
export function gaussianBlur(src, w, h, sigma) {
  return blur1D(blur1D(src, w, h, sigma, 1, 0), w, h, sigma, 0, 1);
}

/** Luminance of every pixel, 0..1. */
export function lumaMap(src, w, h) {
  const L = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    L[i] = (src[i * 4] * LUMA[0] + src[i * 4 + 1] * LUMA[1] + src[i * 4 + 2] * LUMA[2]) / 255;
  }
  return L;
}

/**
 * Sobel edge magnitude, written as gray RGBA.
 * Rows are taken as stored; magnitude does not depend on which way is "up".
 */
export function sobel(src, w, h, strength = 1) {
  const L = lumaMap(src, w, h);
  const at = (x, y) => L[clamp(y, 0, h - 1) * w + clamp(x, 0, w - 1)];
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const tl = at(x - 1, y + 1), t = at(x, y + 1), tr = at(x + 1, y + 1);
      const l = at(x - 1, y), r = at(x + 1, y);
      const bl = at(x - 1, y - 1), b = at(x, y - 1), br = at(x + 1, y - 1);
      const gx = tr + 2 * r + br - (tl + 2 * l + bl);
      const gy = tl + 2 * t + tr - (bl + 2 * b + br);
      const m = toByte(Math.min(1, Math.hypot(gx, gy) * strength));
      const o = (y * w + x) * 4;
      out[o] = out[o + 1] = out[o + 2] = m; out[o + 3] = 255;
    }
  }
  return out;
}

/** The benchmark chain: blur → Sobel. */
export function edgeChain(src, w, h, sigma = 2) {
  return sobel(gaussianBlur(src, w, h, sigma), w, h, 1);
}

/** Mean and max absolute difference over the R channel (0..255). */
export function compare(a, b) {
  let sum = 0, max = 0;
  const n = a.length / 4;
  for (let i = 0; i < n; i++) {
    const d = Math.abs(a[i * 4] - b[i * 4]);
    sum += d;
    if (d > max) max = d;
  }
  return { mean: sum / n, max };
}

/** 64-bin histograms of R, G, B and luminance. */
export function histogram(px, bins = 64) {
  const h = { r: new Uint32Array(bins), g: new Uint32Array(bins), b: new Uint32Array(bins), l: new Uint32Array(bins) };
  const f = bins / 256;
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i], g = px[i + 1], b = px[i + 2];
    h.r[(r * f) | 0]++; h.g[(g * f) | 0]++; h.b[(b * f) | 0]++;
    h.l[((r * LUMA[0] + g * LUMA[1] + b * LUMA[2]) * f) | 0]++;
  }
  return h;
}
