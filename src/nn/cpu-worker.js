/**
 * One worker of the CPU engine (cpu.js). With one worker it owns its memory; with several, they share
 * one memory and each computes a band of rows of every layer, meeting at a barrier between layers.
 * Worker 0 writes the weights, reads the input picture and returns the heads.
 */
import { createCore } from "./cpucore.js";

let core = null, index = 0;

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === "init") {
      index = m.index;
      const memory = m.memory || new WebAssembly.Memory({ initial: Math.ceil(m.plan.bytes / 65536) });
      const { exports } = await WebAssembly.instantiate(m.module, { env: { memory } });
      const I = new Int32Array(memory.buffer, m.plan.barrier, 2);
      // sense-reversing barrier: the last core to arrive starts the next generation and wakes the rest
      const barrier = () => {
        const gen = Atomics.load(I, 1);
        if (Atomics.add(I, 0, 1) === m.count - 1) { Atomics.store(I, 0, 0); Atomics.add(I, 1, 1); Atomics.notify(I, 1); }
        else while (Atomics.load(I, 1) === gen) Atomics.wait(I, 1, gen);
      };
      core = createCore({ exports, memory, model: m.model, plan: m.plan, index, count: m.count, barrier });
      if (index === 0) core.writeWeights(m.blob);
      self.postMessage({ type: "ready" });
    } else if (m.type === "run") {
      if (m.rgba) core.setInput(new Uint8Array(m.rgba));
      core.run();
      if (index === 0) {
        const heads = core.heads();
        self.postMessage({ type: "heads", heads }, heads.flatMap((h) => [h.reg.buffer, h.obj.buffer, h.cls.buffer]));
      }
    }
  } catch (err) {
    self.postMessage({ type: "error", message: String(err && err.message || err) });
  }
};
