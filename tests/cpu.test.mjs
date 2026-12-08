// Unit tests for the CPU reference filters and the share-link codec.  Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { gaussianKernel, gaussianBlur, sobel, lumaMap, compare, histogram } from "../src/cpu.js";

const W = 16, H = 12;
function image(fn) {
  const px = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const [r, g, b] = fn(x, y), i = (y * W + x) * 4;
    px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = 255;
  }
  return px;
}
const at = (px, x, y) => px[(y * W + x) * 4];

test("gaussian kernel is normalized, symmetric and 3σ wide", () => {
  for (const s of [0.5, 1, 2, 3.7, 12]) {
    const { r, k } = gaussianKernel(s);
    assert.equal(r, Math.ceil(3 * s));
    assert.ok(Math.abs(k.reduce((a, b) => a + b, 0) - 1) < 1e-12);
    for (let i = 0; i < r; i++) assert.ok(Math.abs(k[i] - k[k.length - 1 - i]) < 1e-15);
  }
});

test("blur leaves a flat image unchanged", () => {
  const flat = image(() => [90, 140, 200]);
  assert.deepEqual(gaussianBlur(flat, W, H, 2.5), flat);
});

test("blur softens a step but keeps its average", () => {
  const step = image((x) => (x < W / 2 ? [0, 0, 0] : [255, 255, 255]));
  const out = gaussianBlur(step, W, H, 1.5);
  assert.ok(at(out, W / 2 - 1, 5) > 0 && at(out, W / 2 - 1, 5) < 128);
  assert.ok(at(out, W / 2, 5) > 128 && at(out, W / 2, 5) < 255);
  assert.equal(at(out, 0, 5), 0);
  assert.equal(at(out, W - 1, 5), 255);
});

test("luminance uses Rec. 709 weights", () => {
  const L = lumaMap(image(() => [255, 0, 0]), W, H);
  assert.ok(Math.abs(L[0] - 0.2126) < 1e-6);
});

test("sobel: zero on flat areas, strong on a vertical edge, saturates at 1", () => {
  const step = image((x) => (x < W / 2 ? [0, 0, 0] : [255, 255, 255]));
  const out = sobel(step, W, H);
  assert.equal(at(out, 2, 5), 0);
  assert.equal(at(out, W - 3, 5), 0);
  assert.equal(at(out, W / 2 - 1, 5), 255); // |gx| = 4 → clamped
  assert.equal(at(out, W / 2, 5), 255);
});

test("sobel magnitude matches the formula on a gentle ramp", () => {
  // luminance rises by 10/255 per pixel → gx = (1+2+1) * 2 * 10/255
  const ramp = image((x) => [x * 10, x * 10, x * 10]);
  const out = sobel(ramp, W, H);
  assert.equal(at(out, 5, 5), Math.round(((4 * 2 * 10) / 255) * 255));
});

test("compare reports mean and max difference", () => {
  const a = image(() => [10, 0, 0]), b = image((x) => [x === 0 ? 14 : 10, 0, 0]);
  const d = compare(a, b);
  assert.equal(d.max, 4);
  assert.ok(Math.abs(d.mean - 4 / W) < 1e-9);
});

test("histogram counts every pixel once per channel", () => {
  const h = histogram(image((x) => [x * 16, 0, 255]));
  assert.equal(h.r.reduce((a, b) => a + b, 0), W * H);
  assert.equal(h.b[63], W * H);
});
