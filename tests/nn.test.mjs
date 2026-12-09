// Unit tests for the network engine's CPU path (WebAssembly, run here in Node) and the YOLOX decoding.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { planModel, createCore } from "../src/nn/cpucore.js";
import { decodeHeads, nms, letterbox } from "../src/nn/yolox.js";

const root = new URL("../", import.meta.url);
const model = JSON.parse(readFileSync(new URL("media/models/yolox-tiny.json", root)));
const blob = readFileSync(new URL("media/models/yolox-tiny.bin", root));
const blobAB = blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength);

/** The synthetic picture of tools/yolox/fixture.py: a gradient with a checkerboard in blue. */
function patternRGBA(S) {
  const p = new Uint8Array(S * S * 4);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const i = (y * S + x) * 4;
    p[i] = Math.floor((x * 255) / (S - 1)); p[i + 1] = Math.floor((y * 255) / (S - 1));
    p[i + 2] = ((Math.floor(x / 32) + Math.floor(y / 32)) % 2) * 200 + 20; p[i + 3] = 255;
  }
  return p;
}

async function core(file = "cpu.wasm") {
  const mod = await WebAssembly.compile(readFileSync(new URL("src/nn/" + file, root)));
  const shared = file.includes("-mt");
  const probe = new WebAssembly.Memory({ initial: 64, maximum: 16384, shared }); // at least the module's own minimum
  const base = new WebAssembly.Instance(mod, { env: { memory: probe } }).exports.__heap_base.value;
  const plan = planModel(model, base);
  const pages = Math.ceil(plan.bytes / 65536);
  const memory = new WebAssembly.Memory({ initial: pages, maximum: shared ? pages : undefined, shared });
  const { exports } = new WebAssembly.Instance(mod, { env: { memory } });
  const c = createCore({ exports, memory, model, plan });
  c.writeWeights(blobAB);
  return { c, plan };
}

test("the CPU engine reproduces the reference outputs on a synthetic picture", async () => {
  const fix = JSON.parse(readFileSync(new URL("tests/fixtures/yolox-tiny-pattern.json", root)));
  const { c } = await core();
  c.setInput(patternRGBA(model.input));
  const t0 = performance.now();
  c.run();
  const ms = performance.now() - t0;
  const heads = c.heads();
  let worst = 0;
  for (const h of heads) for (const k of ["reg", "obj", "cls"]) {
    const f = fix[`s${h.stride}_${k}`], a = h[k];
    assert.equal(a.length, f.size, `s${h.stride}_${k} size`);
    f.at.forEach((i, j) => { worst = Math.max(worst, Math.abs(a[i] - f.v[j]) / (1 + Math.abs(f.v[j]))); });
  }
  assert.ok(worst < 2e-3, `largest difference ${worst}`);
  console.log(`      one detection: ${ms.toFixed(0)} ms on one thread, largest relative difference ${worst.toExponential(1)}`);
});

test("the shared-memory build gives the same outputs", async () => {
  const a = await core("cpu.wasm"), b = await core("cpu-mt.wasm");
  const input = patternRGBA(model.input);
  a.c.setInput(input); b.c.setInput(input); a.c.run(); b.c.run();
  const ha = a.c.heads(), hb = b.c.heads();
  ha.forEach((h, i) => assert.deepEqual(h.obj, hb[i].obj));
});

test("memory planning reuses activation blocks and keeps the heads", () => {
  const plan = planModel(model, 1024);
  const sizes = model.ops.reduce((s, op) => { const t = model.tensors[op.out]; return s + t.h * t.w * Math.ceil(t.c / 4) * 16; }, 0);
  const weights = [...plan.weights.values()].reduce((s, w) => Math.max(s, w.b), 0);
  assert.ok(plan.bytes - weights < sizes / 3, "activations share memory");
  const heads = model.heads.flatMap((h) => [h.reg, h.obj, h.cls]).map((n) => plan.tensors.get(n).at);
  assert.equal(new Set(heads).size, heads.length, "each head has its own block");
});

test("decodeHeads places a confident cell's box at (cell + offset) · stride", () => {
  const n = 2, nn = n * n, reg = new Float32Array(4 * nn), obj = new Float32Array(nn).fill(-10), cls = new Float32Array(2 * nn).fill(-10);
  const i = 3; // cell (1, 1)
  reg[i] = 0.5; reg[nn + i] = 0.25; reg[2 * nn + i] = Math.log(2); reg[3 * nn + i] = 0;
  obj[i] = 10; cls[nn + i] = 10; // class 1
  const [d, ...rest] = decodeHeads([{ stride: 8, n, reg, obj, cls }], 0.3);
  assert.equal(rest.length, 0);
  assert.equal(d.cls, 1);
  assert.ok(Math.abs(d.x0 - (12 - 8)) < 1e-6 && Math.abs(d.x1 - (12 + 8)) < 1e-6 && Math.abs(d.y0 - 6) < 1e-6 && Math.abs(d.y1 - 14) < 1e-6);
});

test("nms keeps the best of overlapping boxes and every separate one", () => {
  const b = (x, score) => ({ x0: x, y0: 0, x1: x + 10, y1: 10, score });
  assert.deepEqual(nms([b(0, 0.5), b(1, 0.9), b(30, 0.4)]).map((d) => d.score), [0.9, 0.4]);
});

test("letterbox fits the longer side", () => {
  assert.deepEqual(letterbox(832, 416, 416), { r: 0.5, w: 416, h: 208 });
});
