// Unit tests for automatic calibration: the road geometry recovered from the empty road
// and the traffic on it, checked on synthetic pictures and tracks from a known camera.
import { test } from "node:test";
import assert from "node:assert/strict";
import { vanishingPoint, ridgeResponse, laneRays, dashScale } from "../src/traffic/autocal.js";

/** Deterministic random numbers, so a failing case can be replayed. */
const rng = (seed) => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

test("the vanishing point of noisy tracks with outliers", () => {
  const r = rng(3), segs = [];
  for (let i = 0; i < 20; i++) {
    const x1 = 200 + r() * 900, y1 = 700, t = 0.3 + r() * 0.4;
    const x0 = 640 + (x1 - 640) * t, y0 = 80 + (y1 - 80) * t;
    segs.push({ x0: x0 + (r() - 0.5) * 2, y0: y0 + (r() - 0.5) * 2, x1: x1 + (r() - 0.5) * 2, y1 });
  }
  for (let i = 0; i < 6; i++) segs.push({ x0: r() * 1280, y0: r() * 720, x1: r() * 1280, y1: r() * 720 });
  const vp = vanishingPoint(segs, { rnd: rng(9) });
  assert.ok(vp, "found");
  assert.ok(Math.hypot(vp.x - 640, vp.y - 80) < 4, `at ${vp.x.toFixed(1)}, ${vp.y.toFixed(1)}`);
});

test("too few tracks give no vanishing point", () => {
  const segs = [0, 1, 2, 3].map((i) => ({ x0: 600 + i, y0: 200, x1: 300 + 200 * i, y1: 700 }));
  assert.equal(vanishingPoint(segs, { rnd: rng(1) }), null);
});

test("parallel tracks give no vanishing point", () => {
  const segs = Array.from({ length: 10 }, (_, i) => ({ x0: 100 * i, y0: 100, x1: 100 * i, y1: 700 }));
  assert.equal(vanishingPoint(segs, { rnd: rng(1) }), null);
});

/**
 * A gray picture of an empty road seen by a pinhole camera (focal length f px, height h m,
 * horizon row y0, centre column cx), 2×2 supersampled. lines: [{X, width, dash: [len, period] | null, v}]
 * with X the lateral position in metres and dashes starting at Z = 4 m, as in the simulator.
 */
export function renderRoad({ W = 1280, H = 720, f = 1500, h = 5, y0 = -60, cx = 640, roll = 0, lines, road = 60, maxZ = 400 }) {
  const g = new Uint8Array(W * H), cr = Math.cos(roll), sr = Math.sin(roll);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let acc = 0;
    for (const [ox, oy] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) {
      // undo the roll about the picture centre, then the level camera
      const dx = x + ox - W / 2, dy = y + oy - H / 2;
      const px = W / 2 + dx * cr + dy * sr, py = H / 2 - dx * sr + dy * cr;
      let v = 110; // sky and far scenery
      if (py > y0 + 1e-6) {
        const Z = (f * h) / (py - y0), X = ((px - cx) * Z) / f;
        if (Z < maxZ) {
          v = road;
          for (const l of lines) if (Math.abs(X - l.X) < (l.width ?? 0.15) / 2 && (!l.dash || ((Z - 4) % l.dash[1] + l.dash[1]) % l.dash[1] < l.dash[0])) v = l.v ?? 225;
        }
      }
      acc += v;
    }
    g[y * W + x] = acc / 4;
  }
  return g;
}
const SIM_LINES = [{ X: -5.4 }, { X: -1.97, v: 190 }, { X: -1.73, v: 190 }, { X: 1.85, dash: [3, 12] }, { X: 5.4 }];
const bottomX = (X, { W = 1280, H = 720, f = 1500, h = 5, y0 = -60, cx = 640 } = {}) => cx + (f * X) / ((f * h) / (H - 1 + 0.5 - y0));

test("lane rays of a rendered road, with the dashed line told apart", () => {
  const W = 1280, H = 720, g = renderRoad({ lines: SIM_LINES });
  const rays = laneRays(ridgeResponse(g, W, H), W, H, { x: 640, y: -60 });
  assert.equal(rays.length, 5, `found ${rays.map((r) => r.x.toFixed(0)).join(", ")}`);
  SIM_LINES.forEach((l, i) => assert.ok(Math.abs(rays[i].x - bottomX(l.X)) < 3, `line ${l.X}: ${rays[i].x.toFixed(1)} vs ${bottomX(l.X).toFixed(1)}`));
  assert.deepEqual(rays.map((r) => r.dashed), [false, false, false, true, false]);
});

test("lane rays when the vanishing point is inside the picture", () => {
  const W = 1280, H = 720, cam = { y0: 120, f: 1100, h: 9 };
  const lines = [{ X: -3.66 }, { X: 0, dash: [3.66, 14.63] }, { X: 3.66, dash: [3.66, 14.63] }, { X: 7.32 }];
  const rays = laneRays(ridgeResponse(renderRoad({ ...cam, lines }), W, H), W, H, { x: 640, y: 120 });
  assert.equal(rays.length, 4, `found ${rays.map((r) => r.x.toFixed(0)).join(", ")}`);
  assert.deepEqual(rays.map((r) => r.dashed), [false, true, true, false]);
});

test("an empty road has no lane rays", () => {
  const W = 1280, H = 720;
  assert.deepEqual(laneRays(ridgeResponse(renderRoad({ lines: [] }), W, H), W, H, { x: 640, y: -60 }), []);
});

// On a road line at lateral X, a point at road distance Z lies at image distance
// s = f·√(X² + h²) / Z from the vanishing point: k = f·√(X² + h²).
test("the scale along a dashed line", () => {
  const W = 1280, H = 720, rays = laneRays(ridgeResponse(renderRoad({ lines: SIM_LINES }), W, H), W, H, { x: 640, y: -60 });
  const dashed = rays.find((r) => r.dashed), k = 1500 * Math.hypot(1.85, 5);
  const d = dashScale(dashed.profile, dashed.s0, 12);
  assert.ok(d, "found");
  assert.ok(Math.abs(d.k / k - 1) < 0.02, `k ${d.k.toFixed(0)} vs ${k.toFixed(0)}`);
});

test("the scale along a California dashed line, vanishing point in the picture", () => {
  const W = 1280, H = 720, cam = { y0: 120, f: 1100, h: 9 };
  const lines = [{ X: -3.66 }, { X: 0, dash: [3.66, 14.63] }, { X: 3.66, dash: [3.66, 14.63] }, { X: 7.32 }];
  const rays = laneRays(ridgeResponse(renderRoad({ ...cam, lines }), W, H), W, H, { x: 640, y: 120 });
  const r = rays[2], d = dashScale(r.profile, r.s0, 14.63), k = 1100 * Math.hypot(3.66, 9);
  assert.ok(d && Math.abs(d.k / k - 1) < 0.02, `k ${d && d.k.toFixed(0)} vs ${k.toFixed(0)}`);
});

test("a solid line or noise has no dash scale", () => {
  const W = 1280, H = 720, rays = laneRays(ridgeResponse(renderRoad({ lines: SIM_LINES }), W, H), W, H, { x: 640, y: -60 });
  const solid = rays[0];
  assert.equal(dashScale(solid.profile, solid.s0, 12), null);
  const r = rng(5), noise = Float32Array.from({ length: 800 }, () => r() * 50);
  assert.equal(dashScale(noise, 60, 12), null);
});
