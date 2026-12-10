/**
 * GPU half of the traffic pipeline: finds moving objects in each frame.
 *
 *   frame ─► background model (running average, half-float)   [bgA ⇄ bgB]
 *         └► |frame − background| > threshold, 2× max-pool     [m0]
 *            ─► opening (erode, dilate): removes speckle        [m1, m0]
 *            ─► closing (dilate, erode): fills holes in a car  [m1, m0]
 *            ─► read back to the CPU as a binary mask
 * Options for real footage: shadow suppression, tolerance to 1-pixel camera shake, and at
 * night, suppression of headlight glow on the road.
 *
 * The background is updated selectively: fast where the pixel looks like road,
 * very slowly where something is moving, so cars do not "burn in" while passing.
 *
 * In real footage, cast shadows would merge vehicles with their neighbours. In full sun a
 * shadow is lit only by the blue sky, so it is much darker than the road, shifted towards
 * blue, and smooth (asphalt has no edges, a car body does). Pixels matching all three are
 * dropped from the mask.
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

// difference to the background (minus shadows), then a 2×2 max-pool to half resolution
const FOREGROUND = `
uniform sampler2D uFrame, uBg;
uniform float uThreshold, uShadow, uTolerance, uNight;
float L(ivec2 q) { return luma(T(uFrame, q).rgb); }
float grad(ivec2 q) {
  float gx = L(q + ivec2(1, -1)) + 2.0 * L(q + ivec2(1, 0)) + L(q + ivec2(1, 1)) - L(q + ivec2(-1, -1)) - 2.0 * L(q + ivec2(-1, 0)) - L(q + ivec2(-1, 1));
  float gy = L(q + ivec2(-1, 1)) + 2.0 * L(q + ivec2(0, 1)) + L(q + ivec2(1, 1)) - L(q + ivec2(-1, -1)) - 2.0 * L(q + ivec2(0, -1)) - L(q + ivec2(1, -1));
  return length(vec2(gx, gy));
}
float fg(ivec2 q) {
  vec3 f = T(uFrame, q).rgb, b = T(uBg, q).rgb;
  vec3 d = abs(f - b);
  if (uTolerance > 0.5) {
    // distance from the range of the background around q: a camera that shakes by a pixel
    // moves edges (lane markings), but they stay inside that range and are not motion
    vec3 lo = b, hi = b;
    for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
      vec3 n = T(uBg, q + ivec2(i, j)).rgb;
      lo = min(lo, n); hi = max(hi, n);
    }
    d = max(max(lo - f, f - hi), vec3(0.0));
  }
  float m = step(uThreshold, max(d.r, max(d.g, d.b)));
  if (uShadow > 0.5 && m > 0.0) {
    float ratio = luma(f) / max(luma(b), 1e-3);
    vec3 cf = f / max(f.r + f.g + f.b, 1e-3), cb = b / max(b.r + b.g + b.b, 1e-3);
    float darker = step(ratio, 0.85);
    float bluer = step(-0.005, cf.b - cb.b) * step(cf.r - cb.r, 0.005);
    float smooth_ = step(grad(q), 0.25);
    m *= 1.0 - darker * bluer * smooth_;
  }
  if (uNight > 0.5 && m > 0.0) {
    // night: headlights and tail lights light up the road around every car, and the road
    // darkens again when a car has passed. Light changes the brightness and colour of a smooth
    // surface and leaves it smooth; a vehicle brings edges (outline, windows, lamps). So at
    // night only changes with edges count. Without this, glow joins neighbouring cars into one blob.
    m *= step(0.25, grad(q));
  }
  return m;
}
void main() {
  ivec2 p = P() * 2;
  float m = 0.0;
  for (int j = 0; j < 2; j++) for (int i = 0; i < 2; i++) m = max(m, fg(p + ivec2(i, j)));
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

const NIGHT_CLOSE = 1, NIGHT_OPEN = 2;

export const DEFAULTS = { threshold: 0.09, fast: 0.05, slow: 0.002, shadows: false, jitter: false, night: false, close: 3 };

export function createDetector(canvas, width, height) {
  const G = createGL(canvas);
  if (!G) return null;
  let mw, mh, mask;
  const frameTex = G.texture();
  const F = G.target(1, 1);
  let bgA = G.target(1, 1, "rgba16f"), bgB = G.target(1, 1, "rgba16f");
  const m0 = G.target(1, 1), m1 = G.target(1, 1);
  const bgOut = G.target(1, 1); // 8-bit copy of the background model, for reading it back
  // start-up: boxes are shown after WARMUP frames (about half a second of a 15 fps camera), learnt
  // at a fast rate. The model keeps learning faster than normal until SETTLE frames (about 3 s), so
  // cars that stood in the first frames and were learnt into the background fade out quickly.
  const WARMUP = 8, SETTLE = 48;
  let initialised = false, frames = 0;
  const opts = { ...DEFAULTS };

  /** Sets the frame size (also the canvas size) and restarts background learning. */
  function resize(w, h) {
    width = w; height = h;
    canvas.width = w; canvas.height = h;
    mw = w >> 1; mh = h >> 1;
    [F, bgA, bgB, bgOut].forEach((t) => G.resizeTarget(t, w, h));
    [m0, m1].forEach((t) => G.resizeTarget(t, mw, mh));
    mask = new Uint8Array(mw * mh);
    initialised = false; frames = 0;
  }
  resize(width, height);

  /** Processes one frame (canvas, image or video). Returns the mask, row 0 at the top. */
  function process(source) {
    G.upload(frameTex, source);
    G.pass(INGEST, F, { uFrame: frameTex });

    G.pass(BACKGROUND, bgB, { uFrame: F.tex, uBg: bgA.tex }, {
      uFast: frames < WARMUP ? 0.4 : frames < SETTLE ? Math.max(opts.fast, 0.12) : opts.fast, // learn quickly at start-up
      uSlow: frames < WARMUP ? 0.15 : frames < SETTLE ? Math.max(opts.slow, 0.04) : opts.slow,
      uThreshold: opts.threshold,
      uInit: initialised ? 0 : 1,
    });
    [bgA, bgB] = [bgB, bgA];
    initialised = true;
    frames++;

    G.pass(FOREGROUND, m0, { uFrame: F.tex, uBg: bgA.tex }, { uThreshold: opts.threshold, uShadow: opts.shadows ? 1 : 0, uTolerance: opts.jitter ? 1 : 0, uNight: opts.night ? 1 : 0 });
    G.pass(MORPH, m1, { uTex: m0.tex }, { uRadius: 1, uMode: 0 });
    G.pass(MORPH, m0, { uTex: m1.tex }, { uRadius: 1, uMode: 1 });
    // night masks are outlines only (edges); a smaller closing keeps neighbouring cars apart
    const close = opts.night ? Math.min(opts.close, NIGHT_CLOSE) : opts.close;
    G.pass(MORPH, m1, { uTex: m0.tex }, { uRadius: close, uMode: 1 });
    G.pass(MORPH, m0, { uTex: m1.tex }, { uRadius: close, uMode: 0 });
    if (opts.night) {
      // and an opening after it cuts the thin streaks of reflected light that still join them
      G.pass(MORPH, m1, { uTex: m0.tex }, { uRadius: NIGHT_OPEN, uMode: 0 });
      G.pass(MORPH, m0, { uTex: m1.tex }, { uRadius: NIGHT_OPEN, uMode: 1 });
    }

    const px = G.read(m0);
    for (let y = 0; y < mh; y++) {
      const src = (mh - 1 - y) * mw * 4, dst = y * mw; // GL rows are bottom-up
      for (let x = 0; x < mw; x++) mask[dst + x] = px[src + x * 4] > 127 ? 1 : 0;
    }
    return mask;
  }

  /** Starts the background model from a known empty-road image instead of learning it. */
  function seedBackground(image) {
    G.upload(frameTex, image);
    G.pass(INGEST, bgA, { uFrame: frameTex });
    initialised = true;
    frames = SETTLE + 1;
  }

  /** The background model (the empty road) as 8-bit gray, width × height, row 0 at the top. */
  function readBackground() {
    G.pass(INGEST, bgOut, { uFrame: bgA.tex });
    const px = G.read(bgOut), g = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      const src = (height - 1 - y) * width * 4, dst = y * width; // GL rows are bottom-up
      for (let x = 0; x < width; x++) { const i = src + x * 4; g[dst + x] = (px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8; }
    }
    return g;
  }

  /** Takes a frame for display only (no motion detection), e.g. when a neural network finds the vehicles. */
  function show(source) {
    G.upload(frameTex, source);
    G.pass(INGEST, F, { uFrame: frameTex });
  }

  /** Draws the camera image, the mask or the background model to the canvas. */
  function present(view = 0) {
    G.pass(VIEW, null, { uFrame: F.tex, uBg: bgA.tex, uMask: m0.tex }, { uView: view });
  }

  return {
    process, show, present, resize, seedBackground, readBackground, options: opts,
    get mask() { return mask; },
    get maskWidth() { return mw; },
    get maskHeight() { return mh; },
    get width() { return width; },
    get height() { return height; },
    get scale() { return width / mw; },
    /** Frames needed before the background model is trustworthy. */
    get ready() { return frames > WARMUP; },
    reset() { initialised = false; frames = 0; },
  };
}
