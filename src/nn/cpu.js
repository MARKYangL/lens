/**
 * The network on the CPU, for devices whose WebGL is a software emulation (servers without a GPU, some
 * low-end machines), where the shader engine (net.js) is slow. The same model and weights run through
 * WebAssembly SIMD kernels (cpu.c) in Web Workers, so the page is never blocked. A cross-origin-isolated
 * page gets one worker per core (up to 4) sharing one memory; any other page gets one.
 *
 * Same interface as net.js for the page: detectAsync(source, crop) → boxes in frame pixels, busy.
 */
import { planModel } from "./cpucore.js";
import { decodeHeads, nms, letterbox } from "./yolox.js";

/** @returns Promise of the engine, once every worker is ready */
export async function createCpuNet(model, blob, { threads } = {}) {
  const isolated = typeof crossOriginIsolated !== "undefined" && crossOriginIsolated;
  const count = isolated ? Math.max(1, Math.min(4, threads || navigator.hardwareConcurrency || 1)) : 1;
  const shared = count > 1;
  const module = await WebAssembly.compileStreaming(fetch(new URL(shared ? "./cpu-mt.wasm" : "./cpu.wasm", import.meta.url)));
  // the module's own data sits below __heap_base: read it from a throwaway instance
  const probe = new WebAssembly.Memory({ initial: 64, maximum: 16384, shared });
  const base = (await WebAssembly.instantiate(module, { env: { memory: probe } })).exports.__heap_base.value;
  const plan = planModel(model, base);
  const pages = Math.ceil(plan.bytes / 65536);
  const memory = shared ? new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true }) : null;

  const S = model.input;
  const canvas = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(S, S) : Object.assign(document.createElement("canvas"), { width: S, height: S });
  const ctx = canvas.getContext("2d", { willReadFrequently: true });

  const workers = [];
  let pending = null;
  await Promise.all(Array.from({ length: count }, (_, index) => new Promise((resolve, reject) => {
    const w = new Worker(new URL("./cpu-worker.js", import.meta.url), { type: "module" });
    workers.push(w);
    w.onerror = (e) => reject(new Error(e.message || "worker failed"));
    w.onmessage = (e) => {
      const m = e.data;
      if (m.type === "ready") resolve();
      else if (m.type === "error") { if (pending) { pending.reject(new Error(m.message)); pending = null; } else reject(new Error(m.message)); }
      else if (m.type === "heads" && pending) { pending.resolve(m.heads); pending = null; }
    };
    w.postMessage({ type: "init", module, memory, model, plan, index, count, blob: index === 0 ? blob : null });
  })));

  return {
    model, backend: "cpu", threads: count,
    get busy() { return pending != null; },
    detectAsync(source, crop, threshold = 0.3) {
      if (pending) return Promise.reject(new Error("a detection is already running"));
      // letterbox: the crop scaled into the top-left corner, the rest YOLOX grey
      const fit = letterbox(crop.w, crop.h, S);
      ctx.fillStyle = "rgb(114,114,114)";
      ctx.fillRect(0, 0, S, S);
      ctx.drawImage(source, crop.x, crop.y, crop.w, crop.h, 0, 0, fit.w, fit.h);
      const rgba = ctx.getImageData(0, 0, S, S).data;
      const done = new Promise((resolve, reject) => { pending = { resolve, reject }; });
      if (shared) {
        new Uint8Array(memory.buffer, plan.input, S * S * 4).set(rgba); // before any worker starts
        for (const w of workers) w.postMessage({ type: "run" });
      } else workers[0].postMessage({ type: "run", rgba: rgba.buffer }, [rgba.buffer]);
      return done.then((heads) => nms(decodeHeads(heads, threshold)).map((d) => ({
        ...d, x0: crop.x + d.x0 / fit.r, y0: crop.y + d.y0 / fit.r, x1: crop.x + d.x1 / fit.r, y1: crop.y + d.y1 / fit.r, label: model.classes[d.cls],
      })));
    },
    close() { for (const w of workers) w.terminate(); },
  };
}
