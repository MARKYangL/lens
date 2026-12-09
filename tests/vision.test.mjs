// Unit tests for the traffic pipeline's CPU half: blobs, tracking, calibration, plate reading.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  components, iou, createTracker, fitSpeed, createAnalyzer, homography, applyHomography,
  roadBlobs, stationary, splitTall, otsu, ncc, normalizeGlyph, recognize, readPlate, PLATE_PATTERN,
} from "../src/traffic/vision.js";
import { project, groundZ, groundX, CAMERA, ZONE, DOUBLE_LINE_X, LANES } from "../src/traffic/scene.js";

test("components finds separate blobs with their bounding boxes", () => {
  const w = 10, h = 6, m = new Uint8Array(w * h);
  const fill = (x0, y0, x1, y1) => { for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) m[y * w + x] = 1; };
  fill(1, 1, 3, 2);
  fill(6, 0, 8, 5);
  m[5 * w + 0] = 1; // single pixel, filtered by minArea
  const blobs = components(m, w, h, 2).sort((a, b) => a.x0 - b.x0);
  assert.deepEqual(blobs, [
    { x0: 1, y0: 1, x1: 3, y1: 2, area: 6 },
    { x0: 6, y0: 0, x1: 8, y1: 5, area: 18 },
  ]);
});

test("components treats diagonal neighbours as separate (4-connectivity)", () => {
  const m = new Uint8Array([1, 0, 0, 1]);
  assert.equal(components(m, 2, 2).length, 2);
});

test("iou of identical, disjoint and half-overlapping boxes", () => {
  const a = { x0: 0, y0: 0, x1: 9, y1: 9 };
  assert.equal(iou(a, a), 1);
  assert.equal(iou(a, { x0: 20, y0: 20, x1: 25, y1: 25 }), 0);
  assert.ok(Math.abs(iou(a, { x0: 5, y0: 0, x1: 14, y1: 9 }) - 50 / 150) < 1e-12);
});

test("tracker keeps identities across frames and ends lost tracks", () => {
  const tk = createTracker({ maxMissed: 2 });
  const box = (x, y) => ({ x0: x, y0: y, x1: x + 20, y1: y + 20 });
  tk.update([box(0, 0), box(100, 0)], 0);
  const ids = tk.tracks.map((t) => t.id);
  tk.update([box(104, 2), box(3, 1)], 1); // order swapped, both moved a little
  assert.deepEqual(tk.tracks.map((t) => t.id), ids);
  assert.equal(tk.tracks[0].box.x0, 3);
  assert.equal(tk.tracks[1].box.x0, 104);
  let ended = [];
  for (let t = 2; t < 6; t++) ended.push(...tk.update([box(4, 1)], t).ended);
  assert.deepEqual(ended.map((t) => t.id), [ids[1]]);
  assert.equal(tk.tracks.length, 1);
});

test("fitSpeed recovers the slope of noisy samples", () => {
  let s = 7;
  const noise = () => ((s = (s * 16807) % 2147483647) / 2147483647 - 0.5) * 0.4;
  const samples = Array.from({ length: 40 }, (_, i) => ({ t: i / 30, z: 20 + 31.3 * (i / 30) + noise() }));
  assert.ok(Math.abs(fitSpeed(samples) - 31.3) < 0.3);
  assert.equal(fitSpeed(samples.slice(0, 2)), null);
});

test("calibration: groundZ / groundX invert the camera projection", () => {
  for (const [X, Z] of [[-3.7, 12], [0, 40], [3.7, 95]]) {
    const [x, y] = project(X, Z);
    const z = groundZ(y);
    assert.ok(Math.abs(z - Z) < 1e-9);
    assert.ok(Math.abs(groundX(x, z) - X) < 1e-9);
  }
});

/** A car driving away from the camera, as the mask would show it (half resolution). */
function drive({ v, x0, x1 = x0, frames = 150, dt = 1 / 30 }) {
  const out = [];
  for (let i = 0; i < frames; i++) {
    const Z = 12 + v * i * dt, k = Math.min(1, Math.max(0, (Z - 25) / 20));
    const X = x0 + (x1 - x0) * k * k * (3 - 2 * k);
    const [l, b] = project(X - 0.9, Z), [r, t] = project(X + 0.9, Z, 1.4);
    out.push({ t: i * dt, box: { x0: Math.floor(l / 2), y0: Math.floor(t / 2), x1: Math.ceil(r / 2) - 1, y1: Math.ceil(b / 2) - 1 } });
  }
  return out;
}
function analyze(path) {
  const a = createAnalyzer({ groundZ, groundX, zone: ZONE, doubleLineX: DOUBLE_LINE_X, frameH: CAMERA.H, scale: 2 });
  const events = [];
  for (const f of path) events.push(...a.update([{ id: 1, missed: 0, box: f.box }], f.t));
  return events;
}

test("analyzer measures speed through the zone from box bottoms alone", () => {
  for (const v of [22, 31, 40]) {
    const ev = analyze(drive({ v, x0: LANES[1] })).filter((e) => e.type === "speed");
    assert.equal(ev.length, 1);
    assert.ok(Math.abs(ev[0].speed - v) / v < 0.02, `speed ${ev[0].speed} vs ${v}`);
  }
});

test("analyzer flags crossing the double line, and only that", () => {
  const crossing = (path) => analyze(path).filter((e) => e.type === "lane").length;
  assert.equal(crossing(drive({ v: 28, x0: LANES[1], x1: LANES[0] })), 1); // into the carpool lane
  assert.equal(crossing(drive({ v: 28, x0: LANES[1], x1: LANES[2] })), 0); // across the dashed line: legal
  assert.equal(crossing(drive({ v: 28, x0: LANES[0] })), 0);
});

test("homography maps the 4 calibration points exactly and agrees with the camera model", () => {
  // 4 road points 3.7 m apart across and 40 m along, seen through the pinhole camera
  const road = [[-1.85, 20], [1.85, 20], [1.85, 60], [-1.85, 60]];
  const img = road.map(([X, Z]) => project(X, Z));
  const H = homography(img, road);
  img.forEach(([x, y], i) => {
    const [X, Z] = applyHomography(H, x, y);
    assert.ok(Math.abs(X - road[i][0]) < 1e-6 && Math.abs(Z - road[i][1]) < 1e-6);
  });
  // any other road point: a ground-plane homography is exact for a pinhole camera
  const [x, y] = project(3.1, 35);
  const [X, Z] = applyHomography(H, x, y);
  assert.ok(Math.abs(X - 3.1) < 1e-6 && Math.abs(Z - 35) < 1e-6);
  assert.equal(homography([[0, 0], [1, 1], [2, 2], [3, 3]], road), null); // degenerate
});

test("analyzer with a homography measures oncoming traffic too", () => {
  const road = [[-1.85, 20], [1.85, 20], [1.85, 60], [-1.85, 60]];
  const H = homography(road.map(([X, Z]) => project(X, Z)), road);
  const a = createAnalyzer({ toRoad: (x, y) => applyHomography(H, x, y), zone: ZONE, frameH: CAMERA.H, scale: 2 });
  const path = drive({ v: 30, x0: LANES[2] }).reverse(); // same frames played backwards: driving towards the camera
  const ev = [];
  path.forEach((f, i) => ev.push(...a.update([{ id: 1, missed: 0, box: f.box }], i / 30)));
  const sp = ev.filter((e) => e.type === "speed");
  assert.equal(sp.length, 1);
  assert.ok(Math.abs(sp[0].speed - 30) / 30 < 0.02, `speed ${sp[0].speed}`);
  assert.equal(ev.filter((e) => e.type === "lane").length, 0); // no line configured
});

test("analyzer reports one pass per vehicle through the zone, measured or not", () => {
  const a = createAnalyzer({ groundZ, groundX, zone: ZONE, frameH: CAMERA.H, scale: 2, maxResidual: 1.0 });
  const ev = [];
  drive({ v: 30, x0: LANES[1] }).forEach((f, i) => ev.push(...a.update([{ id: 1, missed: 0, box: f.box }], i / 30)));
  // a jittery track whose speed fit is rejected still counts as traffic
  const b = createAnalyzer({ groundZ, groundX, zone: ZONE, frameH: CAMERA.H, scale: 2, maxResidual: 0.0001 });
  const ev2 = [];
  drive({ v: 30, x0: LANES[1] }).forEach((f, i) => ev2.push(...b.update([{ id: 7, missed: 0, box: { ...f.box, y1: f.box.y1 + (i % 2) } }], i / 30)));
  assert.equal(ev.filter((e) => e.type === "pass").length, 1);
  assert.equal(ev.filter((e) => e.type === "speed").length, 1);
  assert.deepEqual(ev2.filter((e) => e.type === "pass").map((e) => e.id), [7]);
  assert.equal(ev2.filter((e) => e.type === "speed").length, 0);
});

test("otsu splits a bimodal histogram between the modes", () => {
  const v = [...Array(500).fill(40), ...Array(300).fill(210)];
  const t = otsu(v);
  assert.ok(t > 40 && t < 210);
});

test("ncc is 1 for identical shapes, invariant to gain and offset, low for different shapes", () => {
  const a = Float32Array.from({ length: 64 }, (_, i) => (i % 8 < 4 ? 1 : 0));
  const b = Float32Array.from(a, (x) => x * 0.5 + 0.2);
  const c = Float32Array.from({ length: 64 }, (_, i) => (i < 32 ? 1 : 0));
  assert.ok(Math.abs(ncc(a, b) - 1) < 1e-6);
  assert.ok(ncc(a, c) < 0.2);
});

/* ---- plate reading on a synthetic vehicle, with a tiny bitmap font ---- */
const FONT = {
  1: ["..#..", ".##..", "..#..", "..#..", "..#..", "..#..", ".###."],
  2: [".###.", "#...#", "....#", "...#.", "..#..", ".#...", "#####"],
  3: ["####.", "....#", "....#", ".###.", "....#", "....#", "####."],
  7: ["#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."],
  8: [".###.", "#...#", "#...#", ".###.", "#...#", "#...#", ".###."],
  A: [".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  B: ["####.", "#...#", "#...#", "####.", "#...#", "#...#", "####."],
  C: [".###.", "#...#", "#....", "#....", "#....", "#...#", ".###."],
};
const SX = 2, SY = 3; // cell size; cells overlap by a pixel so diagonal strokes stay connected
function stamp(set, ch, ox, oy) {
  FONT[ch].forEach((row, r) => [...row].forEach((c, k) => {
    if (c !== "#") return;
    for (let y = 0; y <= SY; y++) for (let x = 0; x <= SX; x++) set(ox + k * SX + x, oy + r * SY + y);
  }));
}
function templates() {
  const map = new Map();
  for (const ch of Object.keys(FONT)) {
    const w = 5 * SX + 1, h = 7 * SY + 1, ink = new Uint8Array(w * h);
    stamp((x, y) => (ink[y * w + x] = 1), ch, 0, 0);
    const box = components(ink, w, h).reduce((a, b) => ({ x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) }));
    map.set(ch, normalizeGlyph(ink, w, box));
  }
  return map;
}
function vehicle(plate) {
  const w = 360, h = 280, px = new Uint8ClampedArray(w * h * 4);
  const rect = (x0, y0, x1, y1, v) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) px.set(v, (y * w + x) * 4); };
  rect(0, 0, w, h, [110, 30, 40, 255]); // body
  rect(40, 20, 320, 100, [25, 30, 40, 255]); // rear window
  const pw = 130, ph = 65, plx = (w - pw) / 2, ply = 190;
  rect(plx, ply, plx + pw, ply + ph, [245, 245, 240, 255]);
  const cell = (pw * 0.86) / 7;
  [...plate].forEach((ch, i) => stamp((x, y) => px.set([28, 44, 90, 255], (y * w + x) * 4), ch, Math.round(plx + pw * 0.07 + cell * i + (cell - 5 * SX) / 2), ply + 26));
  return { px, w, h };
}

test("plate syntax: digit, three letters, three digits", () => {
  assert.equal(PLATE_PATTERN.length, 7);
  assert.ok(!PLATE_PATTERN[0].includes("0"));
  assert.ok(!PLATE_PATTERN[1].includes("O") && !PLATE_PATTERN[1].includes("I"));
});

test("readPlate locates, segments and recognises a plate", () => {
  const tpl = templates();
  for (const plate of ["7ABC123", "8BCA218", "1CAB873"]) {
    const { px, w, h } = vehicle(plate);
    const res = readPlate(px, w, h, tpl);
    assert.ok(res, "plate found");
    assert.equal(res.chars.length, 7);
    assert.equal(res.text, plate);
    assert.ok(res.confidence > 0.9);
  }
});

test("syntax prior separates look-alikes: B in a letter slot, 8 in a digit slot", () => {
  const tpl = templates();
  const g8 = tpl.get("8"), gB = tpl.get("B");
  // a deliberately ambiguous glyph: halfway between 8 and B
  const mid = Float32Array.from(g8, (v, i) => (v + gB[i]) / 2);
  const res = recognize([mid, mid, mid, mid, mid, mid, mid], tpl);
  assert.match(res.text, /^[1-9][A-Z]{3}\d{3}$/);
  assert.equal(res.text[1], "B");
  assert.equal(res.text[4], "8");
});

test("readPlate returns null when there is no plate", () => {
  const w = 200, h = 150, px = new Uint8ClampedArray(w * h * 4).fill(120);
  assert.equal(readPlate(px, w, h, templates()), null);
});

// road mapping for these tests: 1 camera pixel = 0.1 m across, row y = (100 - y) m along the road
const flatRoad = (x, y) => [x * 0.1, 100 - y];

test("roadBlobs drops a blob wider than one vehicle: two cars side by side merged into one", () => {
  const car = { x0: 10, y0: 40, x1: 29, y1: 59, area: 400 };    // 2 m wide at its base
  const merged = { x0: 100, y0: 40, x1: 179, y1: 59, area: 1600 }; // 8 m wide: two lanes
  const out = roadBlobs([car, merged], flatRoad, 1, { maxWidth: 5.5, z: [-10, 80], x: [-50, 50] });
  assert.deepEqual(out, [car]);
});

test("roadBlobs keeps only blobs standing near the speed zone and on the measured roadway", () => {
  const near = { x0: 10, y0: 40, x1: 29, y1: 59, area: 400 };   // z = 40 m
  const far = { x0: 10, y0: 0, x1: 29, y1: 9, area: 200 };      // z = 90 m: beyond the zone
  const side = { x0: 900, y0: 40, x1: 919, y1: 59, area: 400 }; // X = 91 m: another roadway
  const out = roadBlobs([near, far, side], flatRoad, 1, { maxWidth: 5.5, z: [-10, 80], x: [-50, 50] });
  assert.deepEqual(out, [near]);
});

test("roadBlobs measures in camera pixels: mask boxes are scaled first", () => {
  const b = { x0: 5, y0: 20, x1: 14, y1: 29, area: 100 }; // 10 mask px = 20 camera px = 2 m
  assert.equal(roadBlobs([b], flatRoad, 2, { maxWidth: 1.5, z: [-100, 100], x: [-50, 50] }).length, 0);
  assert.equal(roadBlobs([b], flatRoad, 2, { maxWidth: 2.5, z: [-100, 100], x: [-50, 50] }).length, 1);
});

test("stationary: a box that has not moved over many frames is not a vehicle", () => {
  const still = { firstZ: 30, z: 30.2, samples: Array.from({ length: 12 }, (_, i) => ({ t: i / 15, z: 30 + (i % 3) * 0.1 })) };
  const moving = { firstZ: 10, z: 21, samples: Array.from({ length: 12 }, (_, i) => ({ t: i / 15, z: 10 + i })) };
  const young = { firstZ: 30, z: 30, samples: [{ t: 0, z: 30 }, { t: 0.07, z: 30 }] };
  const stoppedAfterMoving = { firstZ: 5, z: 30, samples: Array.from({ length: 12 }, (_, i) => ({ t: i / 15, z: 30 })) };
  assert.equal(stationary(still), true);
  assert.equal(stationary(moving), false);
  assert.equal(stationary(young), false);
  assert.equal(stationary(stoppedAfterMoving), false);
});

test("roadBlobs drops a blob narrower than any vehicle: a lit lane marking", () => {
  const marking = { x0: 50, y0: 30, x1: 52, y1: 59, area: 90 }; // 0.3 m wide
  const bike = { x0: 10, y0: 40, x1: 18, y1: 59, area: 180 };   // 0.9 m wide
  const out = roadBlobs([marking, bike], flatRoad, 1, { minWidth: 0.8, maxWidth: 5.5, z: [-10, 80], x: [-50, 50] });
  assert.deepEqual(out, [bike]);
});

test("roadBlobs drops a blob much taller than wide: cars one behind the other merged into a column", () => {
  const car = { x0: 10, y0: 40, x1: 29, y1: 59, area: 400 };    // 20 × 20 px
  const column = { x0: 60, y0: 0, x1: 79, y1: 59, area: 1200 }; // 20 × 60 px: three cars in a row
  const out = roadBlobs([car, column], flatRoad, 1, { maxWidth: 5.5, maxAspect: 1.6, z: [-100, 100], x: [-50, 50] });
  assert.deepEqual(out, [car]);
});

test("createTracker can number its tracks from a given id, so two roads' tracks never share a number", () => {
  const tk = createTracker({ firstId: 1001 });
  const { tracks } = tk.update([{ x0: 0, y0: 0, x1: 9, y1: 9, area: 100 }], 0);
  assert.equal(tracks[0].id, 1001);
});

test("splitTall cuts a column of two cars at the thinnest row between them", () => {
  const w = 30, h = 40, m = new Uint8Array(w * h);
  const fill = (x0, y0, x1, y1) => { for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) m[y * w + x] = 1; };
  fill(5, 2, 16, 15);   // far car
  fill(10, 16, 11, 19); // a thin streak of light joining them
  fill(8, 20, 22, 37);  // near car
  const [blob] = components(m, w, h);
  const parts = splitTall([blob], m, w, 1.2).sort((a, b) => a.y0 - b.y0);
  assert.equal(parts.length, 2);
  assert.deepEqual([parts[0].x0, parts[0].x1, parts[0].y1], [5, 16, 15]);
  assert.deepEqual([parts[1].x0, parts[1].x1, parts[1].y0, parts[1].y1], [8, 22, 20, 37]);
});

test("splitTall leaves a blob that is not too tall alone", () => {
  const w = 20, h = 20, m = new Uint8Array(w * h);
  for (let y = 2; y < 14; y++) for (let x = 2; x < 16; x++) m[y * w + x] = 1;
  const blobs = components(m, w, h);
  assert.deepEqual(splitTall(blobs, m, w, 1.2), blobs);
});

/* ---- low detection rates: a slow device sees each vehicle in only a few frames ---- */

const box = (x0, y0, w, h) => ({ x0, y0, x1: x0 + w - 1, y1: y0 + h - 1 });

test("a predicting tracker keeps a fast vehicle whose boxes no longer overlap between detections", () => {
  // 30 px wide, moving 40 px per detection: consecutive boxes never touch
  const plain = createTracker(), pred = createTracker({ predict: true });
  for (let i = 0; i < 5; i++) { plain.update([box(10 + 40 * i, 50, 30, 20)], i * 0.5); pred.update([box(10 + 40 * i, 50, 30, 20)], i * 0.5); }
  assert.ok(new Set(plain.tracks.map((t) => t.id)).size > 1, "the plain tracker loses it (the case this guards)");
  assert.deepEqual(pred.tracks.map((t) => t.id), [1]);
});

test("a predicting tracker follows a vehicle that grows as it comes closer", () => {
  // 30 m/s towards a camera 6 m up (focal length 800 px), seen every 0.4 s: 80 m to 20 m
  const tk = createTracker({ predict: true });
  for (let i = 0; i < 6; i++) {
    const z = 80 - 12 * i, w = (800 * 1.8) / z, bottom = 100 + (800 * 6) / z, cx = 400 + (800 * 1.5) / z;
    tk.update([box(cx - w / 2, bottom - 0.7 * w, w, 0.7 * w)], i * 0.4);
  }
  assert.deepEqual(tk.tracks.map((t) => t.id), [1]);
});

test("a predicting tracker does not join two vehicles passing side by side", () => {
  const tk = createTracker({ predict: true });
  for (let i = 0; i < 6; i++) tk.update([box(10 + 30 * i, 20, 30, 20), box(10 + 30 * i, 60, 30, 20)], i * 0.3);
  assert.equal(tk.tracks.length, 2);
  assert.deepEqual(tk.tracks.map((t) => t.box.y0), [20, 60]);
});

test("predictBox moves a track's box on by its velocity, and holds it without one", () => {
  const tk = createTracker({ predict: true });
  tk.update([box(0, 0, 10, 10)], 0);
  assert.deepEqual(tk.predictBox(tk.tracks[0], 1), box(0, 0, 10, 10));
  tk.update([box(20, 0, 10, 10)], 1);
  const p = tk.predictBox(tk.tracks[0], 1.5);
  assert.equal(p.x0, 30);
  assert.equal(p.y0, 0);
});

test("the analyzer measures a speed from fewer zone samples when asked to (slow devices)", () => {
  const H = homography([[0, 0], [100, 0], [100, 100], [0, 100]], [[0, 0], [10, 0], [10, 100], [0, 100]]);
  const zone = { start: 20, end: 60 };
  const run = (minSamples) => {
    const a = createAnalyzer({ toRoad: (x, y) => applyHomography(H, x, y), zone, frameH: 1000, frameW: 1000, ...(minSamples ? { minSamples } : {}) });
    const ev = [];
    // 25 m/s, sampled every 0.6 s: 15, 30, 45, 60(out at 75)
    for (let i = 0; i < 5; i++) { const z = 15 + 15 * i; ev.push(...a.update([{ id: 1, missed: 0, box: box(40, z - 10, 10, 10) }], i * 0.6)); }
    return ev.find((e) => e.type === "speed");
  };
  assert.equal(run(), undefined, "default needs 5 samples in the zone");
  assert.ok(Math.abs(run(3).speed - 25) < 0.5);
});
