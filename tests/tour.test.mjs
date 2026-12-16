// The showcase tour's timeline: which scene and preset play at time t, and where the split is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { TOUR, STEP_S, TOUR_S, tourAt } from "../src/tour.js";
import { PRESETS } from "../src/filters.js";

const SCENE_IDS = ["lake", "pixel", "city", "sakura"];

test("each step lasts STEP_S seconds and the tour wraps around", () => {
  assert.equal(STEP_S, 2);
  assert.equal(TOUR_S, TOUR.length * STEP_S);
  assert.equal(tourAt(0).index, 0);
  assert.equal(tourAt(1.99).index, 0);
  assert.equal(tourAt(2).index, 1);
  assert.equal(tourAt(TOUR_S + 0.5).index, 0);
  assert.deepEqual({ scene: tourAt(2).scene, preset: tourAt(2).preset }, TOUR[1]);
});

test("the tour shows every scene and only presets that exist", () => {
  assert.deepEqual([...new Set(TOUR.map((s) => s.scene))].sort(), [...SCENE_IDS].sort());
  for (const s of TOUR) assert.ok(PRESETS.some((p) => p.id === s.preset), s.preset);
  assert.ok(TOUR.every((s) => s.preset !== "original"));
});

test("the split sweeps inside the picture, and stays put without the sweep", () => {
  const splits = Array.from({ length: 400 }, (_, i) => tourAt(i * 0.05).split);
  assert.ok(Math.min(...splits) >= 0.15 && Math.max(...splits) <= 0.85);
  assert.ok(Math.max(...splits) - Math.min(...splits) > 0.5);
  assert.equal(tourAt(3.3, { sweep: false }).split, 0.5);
});

test("the split is where it started when the tour loops, so a recorded loop has no jump", () => {
  // the last frames of a recording must lead into the first ones: same place, same direction
  for (const dt of [0.1, 0.3]) assert.ok(Math.abs(tourAt(TOUR_S - dt).split - tourAt(-dt).split) < 1e-3, `at ${dt} s before the loop`);
});
