// Unit tests for automatic calibration: the road geometry recovered from the empty road
// and the traffic on it, checked on synthetic pictures and tracks from a known camera.
import { test } from "node:test";
import assert from "node:assert/strict";
import { vanishingPoint, vanishingPoints, ridgeResponse, laneRays, dashScale, autoCalibrate } from "../src/traffic/autocal.js";
import { applyHomography, homography } from "../src/traffic/vision.js";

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

/** Tracks of 1.8 m wide vehicles driving 15 → 70 m along lane centres, as the detector would box them. */
function synthTracks({ lanes, f = 1500, h = 5, y0 = -60, cx = 640, W = 1280, H = 720, roll = 0, away = true, n = 12 }) {
  const cr = Math.cos(roll), sr = Math.sin(roll);
  const rot = (x, y) => { const dx = x - W / 2, dy = y - H / 2; return [W / 2 + dx * cr - dy * sr, H / 2 + dx * sr + dy * cr]; };
  const p = (X, Z) => rot(cx + (f * X) / Z, y0 + (f * h) / Z);
  const tracks = [];
  for (let i = 0; i < n; i++) {
    const X = lanes[i % lanes.length] + ((i * 0.37) % 0.6) - 0.3, boxes = [];
    for (let j = 0; j <= 20; j++) {
      const Z = away ? 15 + j * 2.75 : 70 - j * 2.75;
      const [xl, yb] = p(X - 0.9, Z), [xr] = p(X + 0.9, Z), [, yt] = p(X, Z, 0);
      boxes.push({ x0: xl, x1: xr, y0: yb - (f * 1.4) / Z, y1: yb, t: j * 0.1 });
    }
    tracks.push({ boxes });
  }
  return tracks;
}
const SIM_LANES = [-3.7, 0, 3.7];
/** Road distance between two ground points, through a calibration's homography. */
const roadDist = (cal, a, b, cam = { f: 1500, h: 5, y0: -60, cx: 640 }) => {
  const L = cal.cycles * cal.dashCycleM, H = homography(cal.points, [[0, 0], [cal.laneM, 0], [cal.laneM, L], [0, L]]);
  const img = ([X, Z]) => [cam.cx + (cam.f * X) / Z, cam.y0 + (cam.f * cam.h) / Z];
  const [u0, v0] = applyHomography(H, ...img(a)), [u1, v1] = applyHomography(H, ...img(b));
  return Math.hypot(u1 - u0, v1 - v0);
};

test("automatic calibration of the simulator's road", () => {
  const W = 1280, H = 720;
  const r = autoCalibrate({ gray: renderRoad({ lines: SIM_LINES }), w: W, h: H, tracks: synthTracks({ lanes: SIM_LANES }), laneM: 3.7, cycleM: 12 });
  assert.equal(r.ok, true, JSON.stringify(r.reason) + " " + JSON.stringify(r.checks));
  assert.equal(r.flow, "away");
  for (const X of SIM_LANES) {
    const d = roadDist(r.cal, [X, 20], [X, 60]);
    assert.ok(Math.abs(d / 40 - 1) < 0.02, `lane ${X}: 40 m measured as ${d.toFixed(2)} m`);
  }
});

test("a camera rolled by 4 degrees fails the checks", () => {
  const W = 1280, H = 720, roll = (4 * Math.PI) / 180;
  const r = autoCalibrate({ gray: renderRoad({ lines: SIM_LINES, roll }), w: W, h: H, tracks: synthTracks({ lanes: SIM_LANES, roll }), laneM: 3.7, cycleM: 12 });
  assert.equal(r.ok, false, JSON.stringify(r.checks));
});

test("a wrong lane width fails the vehicle-width check", () => {
  const W = 1280, H = 720;
  const r = autoCalibrate({ gray: renderRoad({ lines: SIM_LINES }), w: W, h: H, tracks: synthTracks({ lanes: SIM_LANES }), laneM: 3.7 * 1.3, cycleM: 12 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "checks");
});

test("a road without a dashed line gives up", () => {
  const W = 1280, H = 720, lines = SIM_LINES.map((l) => ({ ...l, dash: null }));
  const r = autoCalibrate({ gray: renderRoad({ lines }), w: W, h: H, tracks: synthTracks({ lanes: SIM_LANES }), laneM: 3.7, cycleM: 12 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "dashes");
});

test("too few tracks give up", () => {
  const W = 1280, H = 720;
  const r = autoCalibrate({ gray: renderRoad({ lines: SIM_LINES }), w: W, h: H, tracks: synthTracks({ lanes: SIM_LANES, n: 3 }), laneM: 3.7, cycleM: 12 });
  assert.equal(r.reason, "tracks");
});

test("traffic in both directions gives no one-way flow", () => {
  const W = 1280, H = 720;
  const tracks = [...synthTracks({ lanes: SIM_LANES, n: 8 }), ...synthTracks({ lanes: SIM_LANES, n: 6, away: false })];
  const r = autoCalibrate({ gray: renderRoad({ lines: SIM_LINES }), w: W, h: H, tracks, laneM: 3.7, cycleM: 12 });
  assert.equal(r.ok, true, JSON.stringify(r.checks));
  assert.equal(r.flow, null);
});

test("vanishingPoints finds the meeting points of two groups of tracks, biggest first", () => {
  const pencil = (vx, vy, n, x0) => Array.from({ length: n }, (_, i) => {
    const xb = x0 + i * 40, yb = 700, k = 0.4; // from the bottom row a part of the way to the point
    return { x0: xb, y0: yb, x1: xb + (vx - xb) * k, y1: yb + (vy - yb) * k };
  });
  const segs = [...pencil(640, 100, 12, 300), ...pencil(200, 50, 8, 100)];
  const vps = vanishingPoints(segs, { rnd: rng(3) });
  assert.equal(vps.length, 2);
  assert.ok(Math.hypot(vps[0].x - 640, vps[0].y - 100) < 1 && vps[0].inliers === 12, JSON.stringify(vps[0]));
  assert.ok(Math.hypot(vps[1].x - 200, vps[1].y - 50) < 1 && vps[1].inliers === 8, JSON.stringify(vps[1]));
});

test("traffic on a second road towards another vanishing point does not stop the calibration", () => {
  const W = 1280, H = 720;
  // a slip road: tracks heading for a point far to the left, as many as on the main road
  const slip = Array.from({ length: 12 }, (_, i) => {
    const boxes = [];
    for (let j = 0; j <= 20; j++) { const x = 200 + i * 30 - j * 9, y = 700 - j * 8; boxes.push({ x0: x - 20, x1: x + 20, y0: y - 30, y1: y, t: j * 0.1 }); }
    return { boxes };
  });
  const r = autoCalibrate({ gray: renderRoad({ lines: SIM_LINES }), w: W, h: H, tracks: [...slip, ...synthTracks({ lanes: SIM_LANES })], laneM: 3.7, cycleM: 12, rnd: rng(5) });
  assert.equal(r.ok, true, JSON.stringify(r.reason) + " " + JSON.stringify(r.checks));
  for (const X of SIM_LANES) {
    const d = roadDist(r.cal, [X, 20], [X, 60]);
    assert.ok(Math.abs(d / 40 - 1) < 0.02, `lane ${X}: 40 m measured as ${d.toFixed(2)} m`);
  }
});

/* ---------------- tracks followed to the horizon (found on a live camera's wide view) ---------------- */
import { bottomCrossings } from "../src/traffic/autocal.js";

test("lane rays over an enormous region neither overflow the stack nor differ from the picture's own", () => {
  // a track that ended next to the vanishing point once asked for a region millions of pixels wide
  const W = 1280, H = 720, ridge = ridgeResponse(renderRoad({ lines: SIM_LINES }), W, H), vp = { x: 640, y: -60 };
  const t0 = performance.now();
  const rays = laneRays(ridge, W, H, vp, { region: [-60000, 60000] });
  assert.ok(performance.now() - t0 < 3000, "took too long");
  assert.deepEqual(rays.map((r) => Math.round(r.x)), laneRays(ridge, W, H, vp, { region: [-2 * W, 3 * W] }).map((r) => Math.round(r.x)));
  assert.equal(rays.length, 5);
});

test("where tracks meet the bottom row: taken from each track's nearer end", () => {
  const vp = { x: 640, y: 120 }, yb = 719;
  const ray = (xb, ya, yc) => { const at = (y) => vp.x + ((xb - vp.x) * (y - vp.y)) / (yb - vp.y); return { xb, a: [at(ya), ya], c: [at(yc), yc] }; };
  const r1 = ray(300, 600, 200), r2 = ray(900, 650, 300);
  const segs = [
    { x0: r1.a[0], y0: r1.a[1], x1: r1.c[0], y1: r1.c[1] }, // driving away: first point near the camera
    { x0: r2.c[0], y0: r2.c[1], x1: r2.a[0], y1: r2.a[1] }, // driving towards it
  ];
  const xs = bottomCrossings(segs, vp, yb);
  assert.equal(xs.length, 2);
  assert.ok(Math.abs(xs[0] - 300) < 1e-6 && Math.abs(xs[1] - 900) < 1e-6, xs.join(", "));
});

test("a track that ends on the vanishing point's row still gives a sane bottom crossing", () => {
  const vp = { x: 640, y: 120 }, yb = 719;
  // followed from near the camera all the way to the horizon: the far end says nothing, the near end does
  const xs = bottomCrossings([{ x0: 400, y0: 600, x1: 640 + 1e-9, y1: 120 + 1e-9 }], vp, yb);
  assert.equal(xs.length, 1);
  assert.ok(Number.isFinite(xs[0]) && Math.abs(xs[0] - (640 + ((400 - 640) * (719 - 120)) / (600 - 120))) < 1e-6, String(xs[0]));
});

test("a track wholly at the horizon gives no bottom crossing", () => {
  const vp = { x: 640, y: 120 }, yb = 719;
  assert.deepEqual(bottomCrossings([{ x0: 600, y0: 123, x1: 630, y1: 121 }], vp, yb), []);
});
