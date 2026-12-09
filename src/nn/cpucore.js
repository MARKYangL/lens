/**
 * Runs a converted model (tools/yolox/convert.py) with the WebAssembly kernels of cpu.c: memory
 * layout, weight packing and the layer sequence. Used by cpu-worker.js, and by the unit tests in
 * Node. Several cores (one per worker) can share one memory: core 0 writes the weights, and each
 * core computes its own band of rows of every layer, then waits at a barrier.
 */

const cp = (c) => Math.ceil(c / 4) * 4;
const align = (n) => Math.ceil(n / 16) * 16;

/** Byte offsets of everything in memory, from `base` (the module's __heap_base). The same for every core. */
export function planModel(model, base) {
  let top = align(base);
  const take = (bytes) => { const at = top; top = align(top + bytes); return at; };
  const S = model.input;
  const plan = { barrier: take(16), input: take(S * S * 4), order: take(32), weights: new Map(), tensors: new Map() };
  let maxCp = 4;
  for (const op of model.ops) {
    if (op.op !== "conv") continue;
    const cin = cp(op.cin), cout = cp(op.cout);
    maxCp = Math.max(maxCp, cin);
    plan.weights.set(op.out, { w: take(op.k * op.k * cin * cout * 4), b: take(cout * 4) });
  }
  plan.zeros = take(maxCp * 4); // fresh memory is zero, and nothing writes here
  // activations: a tensor's block is reused once its last reader has run (blocks of the same size)
  const lastUse = new Map();
  model.ops.forEach((op, i) => { for (const n of [op.in, op.res, ...(op.ins || [])]) if (n) lastUse.set(n, i); });
  for (const h of model.heads) for (const n of [h.reg, h.obj, h.cls]) lastUse.set(n, Infinity);
  const free = new Map(); // bytes → offsets
  model.ops.forEach((op, i) => {
    const s = model.tensors[op.out], bytes = s.h * s.w * cp(s.c) * 4;
    const pool = free.get(bytes);
    plan.tensors.set(op.out, { ...s, cp: cp(s.c), at: pool && pool.length ? pool.pop() : take(bytes) });
    for (const n of [op.in, op.res, ...(op.ins || [])]) {
      if (!n || lastUse.get(n) !== i) continue;
      const t = plan.tensors.get(n), b = t.h * t.w * t.cp * 4;
      if (!free.has(b)) free.set(b, []);
      free.get(b).push(t.at);
    }
  });
  plan.bytes = top;
  return plan;
}

/** Dequantised weights, packed as cpu.c expects: [k·k][CPin][CPout], and the padded bias. */
export function packWeights(op, blob) {
  const { k, cin, cout } = op, kk = k * k, ci4 = cp(cin), co4 = cp(cout);
  const f32 = (off, n) => new Float32Array(blob.slice(off, off + n * 4));
  let W;
  if (op.wq === "i8") {
    const q = new Int8Array(blob, op.w, cout * cin * kk), s = f32(op.scale, cout);
    W = new Float32Array(cout * cin * kk);
    for (let i = 0; i < W.length; i++) W[i] = q[i] * s[(i / (cin * kk)) | 0];
  } else W = f32(op.w, cout * cin * kk);
  const w = new Float32Array(kk * ci4 * co4), b = new Float32Array(co4);
  for (let o = 0; o < cout; o++) for (let i = 0; i < cin; i++) for (let t = 0; t < kk; t++) w[(t * ci4 + i) * co4 + o] = W[(o * cin + i) * kk + t];
  b.set(f32(op.b, cout));
  return { w, b };
}

/**
 * @param exports  the instantiated cpu.wasm / cpu-mt.wasm exports
 * @param memory   its WebAssembly.Memory, at least plan.bytes long
 * @param barrier  called after every layer when several cores share the memory
 */
export function createCore({ exports: X, memory, model, plan, index = 0, count = 1, barrier = () => {} }) {
  const S = model.input;
  const band = (rows) => { const n = Math.ceil(rows / count); return [Math.min(rows, index * n), Math.min(rows, (index + 1) * n)]; };
  const T = (name) => plan.tensors.get(name);

  return {
    /** Core 0, once: weights, padding zeros and the focus order into memory. */
    writeWeights(blob) {
      for (const op of model.ops) {
        if (op.op !== "conv") continue;
        const { w, b } = packWeights(op, blob), at = plan.weights.get(op.out);
        new Float32Array(memory.buffer, at.w, w.length).set(w);
        new Float32Array(memory.buffer, at.b, b.length).set(b);
      }
      const focus = model.ops.find((o) => o.op === "focus");
      new Int32Array(memory.buffer, plan.order, 8).set(focus.order.flat());
    },
    /** The letterboxed S × S RGBA picture, into memory. */
    setInput(rgba) { new Uint8Array(memory.buffer, plan.input, S * S * 4).set(rgba); },
    /** This core's share of every layer. */
    run() {
      for (const op of model.ops) {
        const out = T(op.out), [y0, y1] = band(out.h);
        if (y1 > y0) {
          if (op.op === "focus") X.focus(plan.input, S, out.at, plan.order, y0, y1);
          else if (op.op === "conv") {
            const i = T(op.in), wt = plan.weights.get(op.out);
            X.conv(i.at, i.h, i.w, i.cp, out.at, out.w, out.cp, wt.w, wt.b, op.k, op.s, op.pad, op.act === "silu" ? 1 : 0, op.res ? T(op.res).at : 0, plan.zeros, y0, y1);
          } else if (op.op === "maxpool") { const i = T(op.in); X.maxpool(i.at, i.h, i.w, i.cp, out.at, op.k, y0, y1); }
          else if (op.op === "up2") X.up2(T(op.in).at, out.cp, out.at, out.w, y0, y1);
          else if (op.op === "concat") {
            let off = 0;
            for (const n of op.ins) { const i = T(n); X.place(i.at, i.w, i.cp, out.at, out.cp, off, y0, y1); off += i.cp; }
          }
        }
        if (count > 1) barrier();
      }
    },
    /** The heads as channel-major planes (channel c of cell (x, y) at c·n·n + y·n + x), like net.js. */
    heads() {
      const planes = (name) => {
        const t = T(name), n = t.w, src = new Float32Array(memory.buffer, t.at, n * n * t.cp), out = new Float32Array(t.c * n * n);
        for (let c = 0; c < t.c; c++) for (let p = 0; p < n * n; p++) out[c * n * n + p] = src[p * t.cp + c];
        return out;
      };
      return model.heads.map((h) => ({ stride: h.stride, n: T(h.reg).w, reg: planes(h.reg), obj: planes(h.obj), cls: planes(h.cls) }));
    },
  };
}
