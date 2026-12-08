// Share links: pipeline → URL hash → pipeline.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FILTERS, PRESETS, makeStep, encodePipeline, decodePipeline } from "../src/filters.js";

test("defaults are omitted from the link", () => {
  assert.equal(encodePipeline([makeStep("canny"), makeStep("thermal")]), "canny|thermal");
});

test("changed values round-trip", () => {
  const steps = [makeStep("sobel", { strength: 2.2, color: 1 }), makeStep("blur", { sigma: 4 })];
  const back = decodePipeline(encodePipeline(steps));
  assert.deepEqual(back.map((s) => [s.id, s.params]), steps.map((s) => [s.id, s.params]));
});

test("disabled steps are not shared", () => {
  const a = makeStep("blur"), b = makeStep("pixelate");
  b.enabled = false;
  assert.equal(encodePipeline([a, b]), "blur");
});

test("unknown filters are skipped and values are clamped", () => {
  const s = decodePipeline("nope|blur(sigma=999)|pixelate(size=abc)");
  assert.equal(s.length, 2);
  assert.equal(s[0].params.sigma, FILTERS.blur.params[0].max);
  assert.equal(s[1].params.size, FILTERS.pixelate.params[0].value);
});

test("every preset uses real filters and real parameters", () => {
  for (const p of PRESETS) for (const [id, values] of p.steps) {
    assert.ok(FILTERS[id], id);
    for (const k of Object.keys(values)) assert.ok(FILTERS[id].params.some((x) => x.id === k), `${id}.${k}`);
  }
});
