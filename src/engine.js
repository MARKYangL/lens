/**
 * The render graph:
 *
 *   source (camera / image / video / demo)
 *     → ingest:  scale into the working resolution            [target S]
 *     → filter passes, ping-ponging between three targets     [A, B, C]
 *     → present: draw to the canvas, with a before/after split
 *
 * Three targets are enough for any multi-pass filter: one holds the filter's
 * input (readable as uInput), one the previous pass, one is written to.
 */
import { createGL } from "./gl.js";
import { FILTERS } from "./filters.js";
import { edgeChain, compare, histogram } from "./cpu.js";

const INGEST = `
uniform sampler2D uFrame;
void main() { o = vec4(texture(uFrame, vUv).rgb, 1.0); }`;

const PRESENT = `
uniform sampler2D uOut;
uniform float uSplit, uMirror;
void main() {
  vec2 uv = vUv;
  if (uMirror > 0.5) uv.x = 1.0 - uv.x;
  vec3 after = texture(uOut, uv).rgb, before = texture(uSource, uv).rgb;
  float px = 1.0 / uRes.x;
  vec3 c = vUv.x < uSplit ? before : after;
  // divider line with a soft glow
  float d = abs(vUv.x - uSplit) / px;
  if (uSplit > 0.0 && uSplit < 1.0) c = mix(c, vec3(1.0), clamp(1.5 - d, 0.0, 1.0) * 0.95 + exp(-d * 0.35) * 0.25);
  o = vec4(c, 1.0);
}`;

const COPY = `
uniform sampler2D uOut;
void main() { o = vec4(texture(uOut, vUv).rgb, 1.0); }`;

export function createEngine(canvas) {
  const G = createGL(canvas);
  if (!G) return null;
  const { gl } = G;

  const frameTex = G.texture();
  const S = G.target(1, 1);
  const pool = [G.target(1, 1), G.target(1, 1), G.target(1, 1)];
  const small = G.target(160, 90); // for the histogram
  let w = 1, h = 1;

  /** Sets the working resolution (also the canvas size). */
  function setSize(nw, nh) {
    if (nw === w && nh === h) return;
    w = nw; h = nh;
    canvas.width = w; canvas.height = h;
    G.resizeTarget(S, w, h);
    pool.forEach((t) => G.resizeTarget(t, w, h));
  }

  const other = (...busy) => pool.find((t) => !busy.includes(t));

  /**
   * Runs the enabled steps over `input` (a target). Returns the target holding
   * the result and the number of passes drawn.
   */
  function runSteps(steps, input, time) {
    let cur = input, passes = 0;
    for (const step of steps) {
      if (!step.enabled) continue;
      const def = FILTERS[step.id];
      const filterInput = cur;
      let prev = cur;
      for (const pass of def.passes) {
        const out = other(filterInput, prev);
        const values = pass.uniforms ? pass.uniforms(step.params) : {};
        for (const [k, v] of Object.entries(step.params)) if (!(("u_" + k) in values)) values["u_" + k] = v;
        values.uTime = time;
        G.pass(pass.fs, out, { uTex: prev.tex, uInput: filterInput.tex, uSource: S.tex }, values);
        prev = out;
        passes++;
      }
      cur = prev;
    }
    return { out: cur, passes };
  }

  let histTick = 0, lastHist = null;

  /**
   * Draws one frame.
   * @param frame   image / video / canvas element to process
   * @param upload  false when the frame has not changed (static images)
   */
  function render({ frame, upload = true, steps, split = 0.5, mirror = false, time = 0, wantHistogram = true }) {
    const q = G.timer.begin();
    if (upload) G.upload(frameTex, frame);
    G.pass(INGEST, S, { uFrame: frameTex });
    const { out, passes } = runSteps(steps, S, time);
    G.pass(PRESENT, null, { uOut: out.tex, uSource: S.tex }, { uSplit: split, uMirror: mirror ? 1 : 0 });
    G.timer.end(q);

    // histogram of the processed image, a few times per second
    if (wantHistogram && histTick++ % 8 === 0) {
      G.pass(COPY, small, { uOut: out.tex });
      lastHist = histogram(G.read(small));
    }
    return { passes, gpuMs: G.timer.poll(), histogram: lastHist };
  }

  /**
   * CPU vs GPU on the same work: gaussian blur (σ = 2) + Sobel, at the working resolution.
   * Also checks that both produce the same image.
   */
  function benchmark(runs = 20) {
    const steps = [
      { id: "blur", enabled: true, params: { sigma: 2 } },
      { id: "sobel", enabled: true, params: { strength: 1, color: 0 } },
    ];
    const input = G.read(S); // the exact pixels the GPU starts from

    // GPU: draw the chain `runs` times, then wait for it to finish
    gl.finish();
    const t0 = performance.now();
    let res;
    for (let i = 0; i < runs; i++) res = runSteps(steps, S, 0);
    G.read(res.out, 0, 0, 1, 1); // forces the GPU to complete
    const gpu = (performance.now() - t0) / runs;
    const gpuPixels = G.read(res.out);

    // CPU: same chain in plain JavaScript, once
    const t1 = performance.now();
    const cpuPixels = edgeChain(input, w, h, 2);
    const cpu = performance.now() - t1;

    return { width: w, height: h, cpuMs: cpu, gpuMs: gpu, speedup: cpu / gpu, diff: compare(gpuPixels, cpuPixels) };
  }

  /** PNG of the processed image (no split line). */
  function snapshot(args) {
    render({ ...args, split: 0, wantHistogram: false });
    return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  }

  return { gl, setSize, render, benchmark, snapshot, size: () => [w, h], timerSupported: G.timer.supported };
}
