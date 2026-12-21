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

/* ---------------- the vanishing point is settled on the lane markings (found on the bundled clip) ---------------- */
// Vehicle boxes do not travel exactly along the road. On the bundled clip their lines met 20 to 35 px
// from where the lane markings meet, a few pixels differently on every run: half the runs failed
// the self-checks, and one accepted a calibration 3.5 times off along the road.
import { refineVanishingPoint, roadDirections } from "../src/traffic/autocal.js";

const CA = { y0: 120, f: 1100, h: 9 }; // a camera with the vanishing point in the picture, at (640, 120)
const CA_LINES = [{ X: -3.66 }, { X: 0, dash: [3.66, 14.63] }, { X: 3.66, dash: [3.66, 14.63] }, { X: 7.32 }];

test("the vanishing point moves to where the lane markings meet", () => {
  const W = 1280, H = 720, ridge = ridgeResponse(renderRoad({ ...CA, lines: CA_LINES }), W, H);
  for (const [dx, dy] of [[0, 0], [14, 6], [-12, -8], [20, -4], [-6, 10]]) {
    const vp = refineVanishingPoint(ridge, W, H, { x: 640 + dx, y: 120 + dy });
    assert.ok(Math.hypot(vp.x - 640, vp.y - 120) <= 2, `from (${dx}, ${dy}): (${vp.x}, ${vp.y})`);
  }
});

test("a picture without lane markings leaves the vanishing point where the tracks put it", () => {
  const W = 1280, H = 720, ridge = ridgeResponse(renderRoad({ ...CA, lines: [] }), W, H);
  assert.deepEqual(refineVanishingPoint(ridge, W, H, { x: 652.4, y: 113.2 }), { x: 652.4, y: 113.2 });
});

test("tracks that meet beside the markings' vanishing point still calibrate the road", () => {
  const W = 1280, H = 720, lanes = [-1.83, 1.83, 5.49];
  // the same road, with the vehicles boxed as a camera 16 px to the right and 7 px lower would see them
  const tracks = synthTracks({ ...CA, lanes, cx: 640 + 16, y0: CA.y0 + 7 });
  const r = autoCalibrate({ gray: renderRoad({ ...CA, lines: CA_LINES }), w: W, h: H, tracks, laneM: 3.66, cycleM: 14.63, rnd: rng(2) });
  assert.equal(r.ok, true, JSON.stringify(r.reason) + " " + JSON.stringify(r.checks));
  const [vx, vy] = r.checks.vanishingPoint;
  assert.ok(Math.hypot(vx - 640, vy - 120) <= 2, `vanishing point (${vx}, ${vy})`);
  for (const X of lanes) {
    const d = roadDist(r.cal, [X, 30], [X, 70], { ...CA, cx: 640 });
    assert.ok(Math.abs(d / 40 - 1) < 0.02, `lane ${X}: 40 m measured as ${d.toFixed(2)} m`);
  }
});

test("the scale is not taken from a dashed line the traffic does not drive beside", () => {
  // three lanes of traffic between solid lines; the only dashed line is across the median, one lane
  // from the nearest traffic. On the clip such a line once set the scale several times off, unchecked
  const W = 1280, H = 720, lines = [{ X: -5.49, dash: [3.66, 14.63] }, { X: -1.83 }, { X: 1.83 }, { X: 5.49 }, { X: 9.15 }];
  const tracks = synthTracks({ ...CA, lanes: [0, 3.66, 7.32] });
  const r = autoCalibrate({ gray: renderRoad({ ...CA, lines }), w: W, h: H, tracks, laneM: 3.66, cycleM: 14.63 });
  assert.equal(r.ok, false, JSON.stringify(r.checks));
  assert.equal(r.reason, "dashes", JSON.stringify(r.checks));
  assert.equal(r.checks.dashed, 1, "the dashed line was seen, and not used: " + JSON.stringify(r.checks));
});

test("a second meeting point of tracks close to an earlier one is the same road, not another", () => {
  const vps = [{ x: 381, y: 230, inliers: 28 }, { x: 322, y: 233, inliers: 10 }, { x: 900, y: 260, inliers: 8 }];
  assert.deepEqual(roadDirections(vps, 1280).map((v) => v.x), [381, 900]);
  assert.deepEqual(roadDirections([], 1280), []);
});

test("the direction check reads a track the same whichever way the vehicle drove", () => {
  // the angle between a track and the lanes was taken at the track's last point: next to the
  // vanishing point for traffic driving away, where a few pixels turn into degrees
  const W = 1280, H = 720, lanes = [-1.83, 1.83, 5.49], shifted = { ...CA, lanes, cx: 640 + 10, y0: CA.y0 + 4 };
  const run = (away) => autoCalibrate({ gray: renderRoad({ ...CA, lines: CA_LINES }), w: W, h: H, tracks: synthTracks({ ...shifted, away }), laneM: 3.66, cycleM: 14.63, rnd: rng(2) });
  const a = run(true), b = run(false);
  assert.equal(a.checks.trackAngle, b.checks.trackAngle, `away ${a.checks.trackAngle}°, towards ${b.checks.trackAngle}°`);
  assert.ok(a.checks.trackAngle < 2, `${a.checks.trackAngle}°`);
});

/* ---------------- real footage: one run of the page on the bundled clip ---------------- */
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const fixture = (name) => gunzipSync(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
/** The empty road and the tracked boxes the page had when it calibrated itself on media/i495.webm. */
function clipRun() {
  const m = JSON.parse(fixture("i495-autocal.json.gz"));
  const tracks = m.tracks.map((t) => ({ boxes: t.map(([x0, y0, x1, y1, tt]) => ({ x0, y0, x1, y1, t: tt })) }));
  return { gray: new Uint8Array(fixture("i495-road.gray.gz")), w: m.w, h: m.h, laneM: m.laneM, cycleM: m.cycleM, tracks };
}
const HAND = JSON.parse(readFileSync(new URL("../cameras.json", import.meta.url), "utf8")).cameras.find((c) => c.id === "test-i495");

test("the bundled clip calibrates to within 3% of its hand calibration, whatever the random draw", () => {
  // On this run the vehicle tracks met at (381, 230) and, a second group of ten, at (322, 233); the
  // lane markings meet near (340, 210). Before the vanishing point was settled on the markings the
  // first point failed the lane check on most draws and the second then passed every check with
  // distances along the road 3.5 times too long; other runs of the same clip simply failed.
  const c = clipRun(), L = HAND.cycles * HAND.dashCycleM;
  for (let seed = 1; seed <= 6; seed++) {
    const r = autoCalibrate({ ...c, rnd: rng(seed) });
    assert.equal(r.ok, true, `draw ${seed}: ${r.reason} ${JSON.stringify(r.checks)}`);
    // the hand calibration's zone (3 dash cycles of one lane), measured through the automatic one
    const H = homography(r.cal.points, [[0, 0], [r.cal.laneM, 0], [r.cal.laneM, r.cal.cycles * r.cal.dashCycleM], [0, r.cal.cycles * r.cal.dashCycleM]]);
    const [a, b, cc, d] = HAND.points.map(([x, y]) => applyHomography(H, x, y)), dist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
    const along = (dist(a, d) + dist(b, cc)) / 2, across = dist(a, b);
    assert.ok(Math.abs(along / L - 1) < 0.03, `draw ${seed}: ${L.toFixed(2)} m along the road measured as ${along.toFixed(2)} m, vanishing point ${r.checks.vanishingPoint}`);
    assert.ok(Math.abs(across / HAND.laneM - 1) < 0.03, `draw ${seed}: the ${HAND.laneM} m lane measured as ${across.toFixed(2)} m`);
  }
});

test("on the simulator's own picture the distances along the road come out within 0.4%", () => {
  // The empty road and the tracks the page had when it calibrated itself on the simulator (seed 11),
  // where the camera is known: rows map to distance as Z = f h / (y - y0), pixel centres at +0.5.
  // Each candidate vanishing point used to be scored on rows chosen from its own height, so a lower
  // point scored on fewer, nearer and brighter rows; the climb settled at (638, -57) against the
  // true (639.5, -60.5) and distances came out 0.55% short; scored on the same rows it settles at
  // (639, -58), 0.26% short
  const m = JSON.parse(fixture("sim-autocal.json.gz"));
  const tracks = m.tracks.map((t) => ({ boxes: t.map(([x0, y0, x1, y1, tt]) => ({ x0, y0, x1, y1, t: tt })) }));
  const c = { gray: new Uint8Array(fixture("sim-road.gray.gz")), w: m.w, h: m.h, laneM: m.laneM, cycleM: m.cycleM, tracks };
  const Z = (y) => (1500 * 5) / (y + 0.5 + 60);
  for (let seed = 1; seed <= 4; seed++) {
    const r = autoCalibrate({ ...c, rnd: rng(seed) });
    assert.equal(r.ok, true, `draw ${seed}: ${r.reason} ${JSON.stringify(r.checks)}`);
    const p = r.cal.points, L = r.cal.cycles * r.cal.dashCycleM, truth = (Z(p[3][1]) - Z(p[0][1]) + Z(p[2][1]) - Z(p[1][1])) / 2;
    assert.ok(Math.abs(L / truth - 1) < 0.004, `draw ${seed}: ${truth.toFixed(2)} m called ${L} m (${((L / truth - 1) * 100).toFixed(2)}%), vanishing point ${r.checks.vanishingPoint}`);
  }
});

/* ---------------- the measurement zone goes where the traffic is tracked ---------------- */
// A vehicle is timed when it crosses most of the zone and then leaves it. The zone used to start at a
// fixed row near the bottom of the picture: on the bundled clip most vehicles leave by the side of
// the picture (or are lost) 30 m before that row, and 1 to 4 of 70 to 90 tracks would have been timed.

/** How many of `tracks` a calibration's zone would time (the analyzer's rule), through its homography. */
function timedBy(cal, tracks, W, H) {
  const L = cal.cycles * cal.dashCycleM, Hm = homography(cal.points, [[0, 0], [cal.laneM, 0], [cal.laneM, L], [0, L]]);
  let n = 0;
  for (const t of tracks) {
    const zs = t.boxes.filter((b) => b.y1 < H - 3 && b.y0 > 1 && b.x0 > 1 && b.x1 < W - 2).map((b) => applyHomography(Hm, (b.x0 + b.x1) / 2, b.y1)[1]);
    if (zs.length < 5) continue;
    const lo = Math.min(...zs), hi = Math.max(...zs), towards = zs.at(-1) < zs[0];
    if (towards ? lo < 0 && hi >= 0.6 * L : hi > L && lo <= 0.4 * L) n++;
  }
  return n;
}

test("the zone starts where the vehicles are still tracked, not at a fixed row", () => {
  const W = 1280, H = 720;
  // vehicles driving away, picked up only 35 m out (nearer, they are cut by the picture's edge)
  const tracks = synthTracks({ lanes: SIM_LANES }).map((t) => ({ boxes: t.boxes.filter((b) => b.y1 < -60 + 7500 / 35) }));
  const r = autoCalibrate({ gray: renderRoad({ lines: SIM_LINES }), w: W, h: H, tracks, laneM: 3.7, cycleM: 12 });
  assert.equal(r.ok, true, JSON.stringify(r.reason) + " " + JSON.stringify(r.checks));
  assert.ok(timedBy(r.cal, tracks, W, H) >= 0.8 * tracks.length, `${timedBy(r.cal, tracks, W, H)} of ${tracks.length} tracks would be timed; zone rows ${r.cal.points[2][1]} to ${r.cal.points[0][1]}, ${r.cal.cycles} cycles`);
  // and the geometry is the road's all the same
  for (const X of SIM_LANES) {
    const d = roadDist(r.cal, [X, 30], [X, 60]);
    assert.ok(Math.abs(d / 30 - 1) < 0.02, `lane ${X}: 30 m measured as ${d.toFixed(2)} m`);
  }
});

test("vehicles tracked from the bottom of the picture keep the long zone next to the camera", () => {
  const W = 1280, H = 720, tracks = synthTracks({ lanes: SIM_LANES });
  const r = autoCalibrate({ gray: renderRoad({ lines: SIM_LINES }), w: W, h: H, tracks, laneM: 3.7, cycleM: 12 });
  assert.equal(r.ok, true);
  assert.equal(r.cal.cycles, 3);
  assert.ok(Math.abs(r.cal.points[0][1] - (-60 + 0.85 * 779)) < 8, `near edge at row ${r.cal.points[0][1]}`);
  assert.equal(timedBy(r.cal, tracks, W, H), tracks.length);
});

test("on the bundled clip the zone sits where most of the calibrating tracks cross it", () => {
  const c = clipRun(), r = autoCalibrate({ ...c, rnd: rng(1) });
  assert.equal(r.ok, true, JSON.stringify(r.checks));
  const n = timedBy(r.cal, c.tracks, c.w, c.h);
  assert.ok(n >= 20, `${n} tracks would be timed (zone rows ${r.cal.points[2][1]} to ${r.cal.points[0][1]}, ${r.cal.cycles} cycles); the zone at the bottom of the picture timed 4`);
});

/* ---------------- a road seen from the side that bends further up (found on the I-105 camera) ---------------- */
// The I-105 camera looks across the freeway at an angle, the road bends a little way up the picture,
// a ramp runs beside it and a merge lane joins it. Tracks there met 180 px from where the markings
// meet, the climb on the markings stopped 150 px too low, the far dashes were the bend's, and the
// calibration failed on every attempt.
import { straightPart, separateRoads, rayDashScale } from "../src/traffic/autocal.js";

const baseOf = (b) => [(b.x0 + b.x1) / 2, b.y1];

test("a track counts for as far from its nearer end as it runs straight", () => {
  // straight from the bottom of the picture up to row 400, then bending 0.5 px further left on every row
  const box = (x, y) => ({ x0: x - 20, x1: x + 20, y0: y - 30, y1: y });
  const path = Array.from({ length: 40 }, (_, j) => { const y = 700 - j * 12, x = 900 - 0.5 * (700 - y) - (y < 400 ? 0.004 * (400 - y) ** 2 : 0); return box(x, y); });
  const away = straightPart(path, baseOf, 1.5), towards = straightPart([...path].reverse(), baseOf, 1.5);
  assert.ok(away.length >= 25 && away.length < 33, `${away.length} boxes kept`);
  assert.equal(away[0], path[0], "from the nearer end");
  assert.equal(towards.length, away.length);
  assert.equal(towards.at(-1), path[0], "the nearer end is the last box of a vehicle driving towards the camera");
  const line = path.slice(0, 25);
  assert.equal(straightPart(line, baseOf, 1.5), line, "a straight track keeps every box");
});

test("tracks of a ramp beside the road that pass near its vanishing point are told apart", () => {
  // twelve tracks of the road, meeting at (640, 100), and eight of a ramp far to the left whose
  // lines meet at (300, 160) and pass within a few pixels of (640, 100) as well
  const seg = (xb, yb, vx, vy, k) => ({ x0: xb, y0: yb, x1: xb + (vx - xb) * k, y1: yb + (vy - yb) * k, t: { boxes: [{ x0: xb - 30, x1: xb + 30, y0: yb - 40, y1: yb }] } });
  const road = Array.from({ length: 12 }, (_, i) => seg(700 + i * 30, 700, 640, 100, 0.5));
  const ramp = Array.from({ length: 8 }, (_, i) => seg(-1800 - i * 40, 700 + i * 2, 300, 160, 0.9)).map((s) => ({ ...s, x0: s.x0 + 1900, y0: s.y0 - 470 }));
  const vp = { x: 640, y: 100, inliers: 20, segments: [...road, ...ramp] };
  const out = separateRoads(vp, 1280, 720, { rnd: rng(4), tolerance: 3 });
  assert.equal(out.length, 2, JSON.stringify(out.map((o) => [o.x, o.y, o.inliers])));
  assert.ok(Math.hypot(out[0].x - 640, out[0].y - 100) < 1 && out[0].inliers === 12, JSON.stringify([out[0].x, out[0].y, out[0].inliers]));
  // and tracks of one road are left as they are, however wide apart its lanes
  assert.deepEqual(separateRoads({ ...vp, segments: road }, 1280, 720), [{ ...vp, segments: road }]);
});

test("the dash scale of a line that leaves its ray further up comes from the nearer part", () => {
  // a dashed line on the nearer half of the ray (Z = k / s, 3.66 m of every 14.63 m), and beyond the
  // bend whatever the ray crosses: bright patches at random
  const vp = { x: 640, y: 0 }, yb = 719, k = 120000, r = rng(8);
  const s0 = 108, len = 719, profile = new Float32Array(len - s0 + 1);
  for (let s = s0; s <= len; s++) {
    const Z = k / s;
    profile[s - s0] = s > 0.42 * len ? ((Z % 14.63) < 3.66 ? 40 : 0) : r() < 0.3 ? 20 + 30 * r() : 0;
  }
  const ray = { x: 640, profile, s0 };
  const d = rayDashScale(ray, vp, yb, 14.63);
  assert.ok(d && Math.abs(d.k / k - 1) < 0.03, `k ${d && d.k.toFixed(0)} against ${k}`);
});

test("a merge lane beside the traffic does not fail the lane check", () => {
  // a 5.9 m lane right of the road (a lane joining it), with traffic in it: it is no regular lane, and
  // says nothing about the scale either way. It used to count as a lane that did not fit, and with one
  // other lane beside the reference, half the lanes then failed
  const W = 1280, H = 720, lines = [{ X: -3.66 }, { X: 0, dash: [3.66, 14.63] }, { X: 3.66, dash: [3.66, 14.63] }, { X: 9.56 }];
  const r = autoCalibrate({ gray: renderRoad({ ...CA, lines }), w: W, h: H, tracks: synthTracks({ ...CA, lanes: [-1.83, 1.83, 6.6] }), laneM: 3.66, cycleM: 14.63, rnd: rng(3) });
  assert.equal(r.ok, true, JSON.stringify(r.reason) + " " + JSON.stringify(r.checks));
  assert.ok(r.checks.laneWidths.some((m) => m > 5.5), `the merge lane was seen: ${r.checks.laneWidths}`);
  const d = roadDist(r.cal, [1.83, 30], [1.83, 70], { ...CA, cx: 640 });
  assert.ok(Math.abs(d / 40 - 1) < 0.02, `40 m measured as ${d.toFixed(2)} m`);
});
