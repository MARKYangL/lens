// Unit tests for the live-camera helpers: registry parsing and the scene signature
// that tells whether a pan-tilt-zoom camera has been moved away from its calibrated view.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCameras, signature, sceneMatch, nextRate } from "../src/traffic/live.js";

const valid = () => ({
  id: "d7-301", name: "I-105 at Sepulveda", route: "I-105", direction: "West", district: 7,
  stream: "https://wzmedia.dot.ca.gov/D7/CCTV-301.stream/playlist.m3u8",
  info: "https://cwwp2.dot.ca.gov/data/d7/cctv/cctvStatusD07.json",
  size: [1280, 720], points: [[1, 2], [3, 4], [5, 6], [7, 8]], cycles: 3, lanes: 4,
  postedMph: 65, postedSource: "test", reference: "media/cams/d7-301.jpg",
});

test("parseCameras accepts a valid entry", () => {
  const cams = parseCameras({ cameras: [valid(), { ...valid(), id: "test-i495", stream: null }] });
  assert.equal(cams.length, 2);
  assert.equal(cams[0].id, "d7-301");
  assert.equal(cams[1].stream, null);
});

test("parseCameras rejects an entry with three points", () => {
  assert.throws(() => parseCameras({ cameras: [{ ...valid(), points: [[1, 2], [3, 4], [5, 6]] }] }), /camera d7-301: points/);
});

test("parseCameras rejects a missing postedMph", () => {
  const c = valid(); delete c.postedMph;
  assert.throws(() => parseCameras({ cameras: [c] }), /camera d7-301: postedMph/);
});

test("parseCameras rejects a stream that is not HLS", () => {
  assert.throws(() => parseCameras({ cameras: [{ ...valid(), stream: "https://example.com/x.mp4" }] }), /camera d7-301: stream/);
});

// a road-like test image: sky, dark asphalt and dashed lane lines converging to a vanishing point
const W = 320, H = 180;
function road() {
  const g = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = y < 60 ? 190 : 70;
    if (y >= 60) {
      for (const k of [-1.6, -0.5, 0.5, 1.6]) {
        const lx = 160 + k * (y - 55) * 1.1;
        const dash = Math.floor(Math.log(y - 55) * 6) % 2 === 0;
        if (dash && Math.abs(x - lx) < 1 + (y - 60) / 60) v = 235;
      }
    }
    if (x > 240 && x < 260 && y > 20 && y < 60) v = 40; // a sign on a pole
    g[y * W + x] = v;
  }
  return g;
}
const sample = (g, x, y) => g[Math.min(H - 1, Math.max(0, Math.round(y))) * W + Math.min(W - 1, Math.max(0, Math.round(x)))];
const warp = (g, f) => { const o = new Float32Array(W * H); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const [sx, sy] = f(x, y); o[y * W + x] = sample(g, sx, sy); } return o; };

test("the same view matches itself", () => {
  const g = road();
  assert.ok(sceneMatch(signature(g, W, H), signature(g, W, H)) > 0.99);
});

test("a pan by 8% of the width no longer matches", () => {
  const g = road(), panned = warp(g, (x, y) => [x + 0.08 * W, y]);
  assert.ok(sceneMatch(signature(g, W, H), signature(panned, W, H)) < 0.5);
});

test("a 1.25x zoom no longer matches", () => {
  const g = road(), zoomed = warp(g, (x, y) => [W / 2 + (x - W / 2) / 1.25, H / 2 + (y - H / 2) / 1.25]);
  assert.ok(sceneMatch(signature(g, W, H), signature(zoomed, W, H)) < 0.5);
});

test("a change in lighting still matches", () => {
  const g = road(), dim = g.map((v) => v * 0.6 + 20);
  assert.ok(sceneMatch(signature(g, W, H), signature(dim, W, H)) > 0.9);
});

test("signatures of different sizes never match", () => {
  const g = road();
  assert.equal(sceneMatch(signature(g, W, H, 64), signature(g, W, H, 48)), -1);
});

// playback pacing for recorded footage: process every frame, whatever the clip's frame rate

test("nextRate slows down when frames were skipped", () => {
  assert.equal(nextRate(1, 3), 0.85);
});

test("nextRate speeds back up while every frame is processed", () => {
  assert.ok(Math.abs(nextRate(0.5, 1) - 0.525) < 1e-9);
});

test("nextRate keeps a 15 fps clip at full speed when no frame is skipped", () => {
  let r = 1;
  for (let i = 0; i < 100; i++) r = nextRate(r, 1);
  assert.equal(r, 1);
});

test("nextRate stays within its bounds", () => {
  let r = 1;
  for (let i = 0; i < 100; i++) r = nextRate(r, 5);
  assert.equal(r, 0.02);
});

test("nextRate holds steady when exactly one frame was skipped", () => {
  assert.equal(nextRate(0.4, 2), 0.4);
});

test("nextRate treats a 30 fps clip processed every other frame as keeping up", () => {
  assert.ok(Math.abs(nextRate(0.5, 2, 30) - 0.525) < 1e-9);
});

test("nextRate slows a 50 fps clip only when it falls behind 15 frames a second", () => {
  assert.equal(nextRate(1, 6, 50), 1);
  assert.equal(nextRate(1, 10, 50), 0.85);
});
