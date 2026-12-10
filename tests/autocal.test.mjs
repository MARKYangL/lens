// Unit tests for automatic calibration: the road geometry recovered from the empty road
// and the traffic on it, checked on synthetic pictures and tracks from a known camera.
import { test } from "node:test";
import assert from "node:assert/strict";
import { vanishingPoint } from "../src/traffic/autocal.js";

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
