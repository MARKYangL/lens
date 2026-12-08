/**
 * GPU half of the traffic pipeline: finds moving objects in each frame.
 *
 *   frame ─► background model (running average, half-float)   [bgA ⇄ bgB]
 *         └► |frame − background| > threshold, 2× max-pool     [m0]
 *            ─► opening (erode, dilate): removes speckle        [m1, m0]
 *            ─► closing (dilate, erode): fills holes in a car  [m1, m0]
 *            ─► read back to the CPU as a binary mask
 *
 * The background is updated selectively: fast where the pixel looks like road,
 * very slowly where something is moving, so cars do not "burn in" while passing.
 */
import { createGL } from "../gl.js";

const INGEST = `
uniform sampler2D uFrame;
void main() { o = vec4(texture(uFrame, vUv).rgb, 1.0); }`;

// running-average background. uInit = 1 copies the frame (first frame).
const BACKGROUND = `
uniform sampler2D uFrame, uBg;
uniform float uFast, uSlow, uThreshold, uInit;
void main() {
  vec3 f = T(uFrame, P()).rgb, b = T(uBg, P()).rgb;
  vec3 d = abs(f - b);
  float moving = step(uThreshold, max(d.r, max(d.g, d.b)));
  float a = uInit > 0.5 ? 1.0 : mix(uFast, uSlow, moving);
  o = vec4(mix(b, f, a), 1.0);
}`;

// difference to the background, then a 2×2 max-pool to half resolution
const FOREGROUND = `
uniform sampler2D uFrame, uBg;
uniform float uThreshold;
void main() {
  ivec2 p = P() * 2;
  float m = 0.0;
  for (int j = 0; j < 2; j++) for (int i = 0; i < 2; i++) {
    vec3 d = abs(T(uFrame, p + ivec2(i, j)).rgb - T(uBg, p + ivec2(i, j)).rgb);
    m = max(m, step(uThreshold, max(d.r, max(d.g, d.b))));
  }
  o = vec4(vec3(m), 1.0);
}`;

// square structuring element; uMode 0 = erode (min), 1 = dilate (max)
const MORPH = `
uniform int uRadius;
uniform float uMode;
void main() {
  float lo = 1.0, hi = 0.0;
  for (int j = -4; j <= 4; j++) for (int i = -4; i <= 4; i++) {
    if (abs(i) > uRadius || abs(j) > uRadius) continue;
    float v = T(uTex, P() + ivec2(i, j)).r;
    lo = min(lo, v); hi = max(hi, v);
  }
  o = vec4(vec3(uMode > 0.5 ? hi : lo), 1.0);
}`;

// on-screen views of the internals
const VIEW = `
uniform sampler2D uFrame, uBg, uMask;
uniform float uView;
void main() {
  vec2 uv = vUv;
  vec3 f = texture(uFrame, uv).rgb;
  float m = texture(uMask, uv).r;
  vec3 c = f;
  if (uView > 1.5) c = texture(uBg, uv).rgb;                       // background model
  else if (uView > 0.5) c = mix(f * 0.25, vec3(0.49, 0.98, 1.0), m); // mask over a dimmed frame
  o = vec4(c, 1.0);
}`;

export const DEFAULTS = { threshold: 0.09, fast: 0.05, slow: 0.002 };

export function createDetector(canvas, width, height) {
  const G = createGL(canvas);
  if (!G) return null;
  canvas.width = width; canvas.height = height;
  const mw = width >> 1, mh = height >> 1;

  const frameTex = G.texture();
  const F = G.target(width, height);
  let bgA = G.target(width, height, "rgba16f"), bgB = G.target(width, height, "rgba16f");
  const m0 = G.target(mw, mh), m1 = G.target(mw, mh);
  const mask = new Uint8Array(mw * mh);
  let initialised = false, frames = 0;
  const opts = { ...DEFAULTS };

  /** Processes one frame (canvas, image or video). Returns the mask, row 0 at the top. */
  function process(source) {
    G.upload(frameTex, source);
    G.pass(INGEST, F, { uFrame: frameTex });

    G.pass(BACKGROUND, bgB, { uFrame: F.tex, uBg: bgA.tex }, {
      uFast: frames < 30 ? 0.2 : opts.fast, // learn quickly at start-up
      uSlow: frames < 30 ? 0.05 : opts.slow,
      uThreshold: opts.threshold,
      uInit: initialised ? 0 : 1,
    });
    [bgA, bgB] = [bgB, bgA];
    initialised = true;
    frames++;

    G.pass(FOREGROUND, m0, { uFrame: F.tex, uBg: bgA.tex }, { uThreshold: opts.threshold });
    G.pass(MORPH, m1, { uTex: m0.tex }, { uRadius: 1, uMode: 0 });
    G.pass(MORPH, m0, { uTex: m1.tex }, { uRadius: 1, uMode: 1 });
    G.pass(MORPH, m1, { uTex: m0.tex }, { uRadius: 3, uMode: 1 });
    G.pass(MORPH, m0, { uTex: m1.tex }, { uRadius: 3, uMode: 0 });

    const px = G.read(m0);
    for (let y = 0; y < mh; y++) {
      const src = (mh - 1 - y) * mw * 4, dst = y * mw; // GL rows are bottom-up
      for (let x = 0; x < mw; x++) mask[dst + x] = px[src + x * 4] > 127 ? 1 : 0;
    }
    return mask;
  }

  /** Draws the camera image, the mask or the background model to the canvas. */
  function present(view = 0) {
    G.pass(VIEW, null, { uFrame: F.tex, uBg: bgA.tex, uMask: m0.tex }, { uView: view });
  }

  return {
    process, present, mask, maskWidth: mw, maskHeight: mh, scale: width / mw, options: opts,
    /** Frames needed before the background model is trustworthy. */
    get ready() { return frames > 45; },
    reset() { initialised = false; frames = 0; },
  };
}
