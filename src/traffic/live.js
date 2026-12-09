// Live cameras: the registry of calibrated Caltrans feeds, and a scene signature that tells
// whether a pan-tilt-zoom camera still points where it was calibrated.

/** Below this match score against the reference frame the view counts as moved (see tests/live.test.mjs). */
export const MOVED_THRESHOLD = 0.6;

const isPoint = (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
const CHECKS = {
  id: (v) => typeof v === "string" && /^[a-z0-9-]+$/.test(v),
  name: (v) => typeof v === "string" && v.length > 0,
  route: (v) => typeof v === "string" && v.length > 0,
  direction: (v) => typeof v === "string",
  stream: (v) => v === null || (typeof v === "string" && /^https:\/\/.+\.m3u8$/.test(v)),
  size: (v) => Array.isArray(v) && v.length === 2 && v.every((n) => Number.isInteger(n) && n > 0),
  points: (v) => Array.isArray(v) && v.length === 4 && v.every(isPoint),
  cycles: (v) => Number.isInteger(v) && v > 0,
  lanes: (v) => Number.isInteger(v) && v > 0,
  postedMph: (v) => Number.isFinite(v) && v > 0,
  dashCycleM: (v) => Number.isFinite(v) && v > 0, // 12.192 m federal (10 ft + 30 ft), 14.6304 m California (12 ft + 36 ft)
  laneM: (v) => Number.isFinite(v) && v > 0,
  reference: (v) => typeof v === "string" && v.length > 0,
};

/** Size of a camera's reference thumbnail: 160 px wide, the camera's aspect. Stored as raw 8-bit gray. */
export const refSize = (cam) => [160, Math.round((160 * cam.size[1]) / cam.size[0])];

/** Validates the registry ({ cameras: [...] }) and returns its cameras. */
export function parseCameras(json) {
  const cams = json && Array.isArray(json.cameras) ? json.cameras : null;
  if (!cams) throw new Error("cameras: expected { cameras: [...] }");
  for (const c of cams) {
    for (const [field, ok] of Object.entries(CHECKS)) {
      if (!ok(c[field])) throw new Error(`camera ${c.id}: ${field}`);
    }
  }
  return cams;
}

/**
 * Edge signature of a grayscale frame: box-downsampled to `out` pixels wide, Sobel gradient
 * magnitude, then zero row and column means and unit length, so that sceneMatch is a plain dot product.
 * Edges rather than brightness keep it steady through changes in light.
 */
export function signature(gray, w, h, out = 64) {
  const ow = out, oh = Math.max(3, Math.round((out * h) / w));
  const small = new Float32Array(ow * oh);
  for (let y = 0; y < oh; y++) {
    const y0 = Math.floor((y * h) / oh), y1 = Math.max(y0 + 1, Math.floor(((y + 1) * h) / oh));
    for (let x = 0; x < ow; x++) {
      const x0 = Math.floor((x * w) / ow), x1 = Math.max(x0 + 1, Math.floor(((x + 1) * w) / ow));
      let s = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) s += gray[yy * w + xx];
      small[y * ow + x] = s / ((y1 - y0) * (x1 - x0));
    }
  }
  const sig = new Float32Array(ow * oh);
  const at = (x, y) => small[Math.min(oh - 1, Math.max(0, y)) * ow + Math.min(ow - 1, Math.max(0, x))];
  for (let y = 0; y < oh; y++) for (let x = 0; x < ow; x++) {
    const gx = at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x - 1, y) - at(x - 1, y + 1);
    const gy = at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x, y - 1) - at(x + 1, y - 1);
    sig[y * ow + x] = Math.hypot(gx, gy);
  }
  // remove each row's and each column's mean: a horizon or a long kerb looks the same after a
  // pan along it, and would otherwise hide the move
  for (let y = 0; y < oh; y++) {
    let m = 0;
    for (let x = 0; x < ow; x++) m += sig[y * ow + x];
    m /= ow;
    for (let x = 0; x < ow; x++) sig[y * ow + x] -= m;
  }
  for (let x = 0; x < ow; x++) {
    let m = 0;
    for (let y = 0; y < oh; y++) m += sig[y * ow + x];
    m /= oh;
    for (let y = 0; y < oh; y++) sig[y * ow + x] -= m;
  }
  let norm = 0;
  for (let i = 0; i < sig.length; i++) norm += sig[i] * sig[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < sig.length; i++) sig[i] /= norm;
  return sig;
}

/** Normalised cross-correlation of two signatures, in [-1, 1]; -1 when their sizes differ. */
export function sceneMatch(a, b) {
  if (a.length !== b.length) return -1;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/**
 * Playback pacing for recorded footage. `advanced` is how many frames the video presented since
 * the last one we processed (from requestVideoFrameCallback's presentedFrames) and `fps` the
 * clip's frame rate. Counts are scaled to 15 frames a second, which is plenty for tracking and
 * speed fits: keeping up with that means creep back towards full speed, falling more than one
 * such frame behind means slow down. Frame counts rather than media time keep it right for
 * 15 fps cameras as well as 30 or 50 fps clips.
 */
export function nextRate(rate, advanced, fps = 15) {
  const a = (advanced * 15) / Math.max(15, fps);
  if (a > 2) return Math.max(0.02, rate * 0.85);
  if (a <= 1 && rate < 1) return Math.min(1, rate * 1.05);
  return rate;
}
