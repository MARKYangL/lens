// Live cameras: the registry of calibrated Caltrans feeds, and a view check that tells
// whether a pan-tilt-zoom camera still points where it was calibrated.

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

// an extra road in view (e.g. a second carriageway), calibrated like the camera's main road
const ROAD_CHECKS = {
  name: (v) => typeof v === "string" && v.length > 0,
  points: CHECKS.points,
  cycles: CHECKS.cycles,
  dashCycleM: CHECKS.dashCycleM,
  laneM: CHECKS.laneM,
  roi: (v) => v && Array.isArray(v.x) && v.x.length === 2 && v.x.every(Number.isFinite) && v.x[0] < v.x[1],
};

/** A one-way roadway's traffic, relative to the camera. */
const FLOWS = ["away", "towards"];

/** True when a vehicle's direction (+1 away from the camera, -1 towards it) is against a one-way `flow`. */
export const wrongWay = (flow, dir) => (flow === "away" && dir < 0) || (flow === "towards" && dir > 0);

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
    if (c.flow !== undefined && !FLOWS.includes(c.flow)) throw new Error(`camera ${c.id}: flow`);
    if (c.roads === undefined) continue;
    if (!Array.isArray(c.roads)) throw new Error(`camera ${c.id}: roads`);
    c.roads.forEach((r, i) => {
      for (const [field, ok] of Object.entries(ROAD_CHECKS)) {
        if (!ok(r[field])) throw new Error(`camera ${c.id}: roads[${i}].${field}`);
      }
    });
  }
  return cams;
}

/** Edge map of a grayscale thumbnail: Sobel magnitude of log brightness, so a dim night frame
 * keeps the same edges as the day, with each row's and column's mean removed, so a horizon or a
 * long kerb that looks the same after a pan along it does not hide the move. */
function edges(gray, w, h) {
  const L = new Float32Array(w * h);
  for (let i = 0; i < L.length; i++) L[i] = Math.log(1 + gray[i]);
  const at = (x, y) => L[Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))];
  const e = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const gx = at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x - 1, y) - at(x - 1, y + 1);
    const gy = at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x, y - 1) - at(x + 1, y - 1);
    e[y * w + x] = Math.hypot(gx, gy);
  }
  for (let y = 0; y < h; y++) {
    let m = 0;
    for (let x = 0; x < w; x++) m += e[y * w + x];
    for (let x = 0; x < w; x++) e[y * w + x] -= m / w;
  }
  for (let x = 0; x < w; x++) {
    let m = 0;
    for (let y = 0; y < h; y++) m += e[y * w + x];
    for (let y = 0; y < h; y++) e[y * w + x] -= m / h;
  }
  return e;
}

const SCALES = [0.87, 0.93, 1, 1.07, 1.15];
const SHIFT_X = 8, SHIFT_Y = 6, MARGIN = 12;
/** Below this best alignment score nothing lines up at all: unrelated pictures reach 0.10 at most,
 * while the calibrated view scores 0.22 on a night frame a pixel off its reference, 0.3 to 0.4 on a
 * busy day with hard shadows and 0.85 in the reference's own light. */
const MIN_MATCH = 0.15;

/**
 * Is `cur` (the live frame) the calibrated view `ref`? Both are w x h grayscale thumbnails.
 * Rather than one similarity score against a threshold, which a dark frame fails as readily as
 * a turned camera, this finds where the live frame lines up best with the reference over small
 * shifts and zooms: a camera that has not moved lines up best where it is, however dim, and one
 * that was panned, tilted or zoomed lines up best somewhere else. Moved if the best alignment is
 * not the identity (within 2 px, scale 1), or nothing lines up at all.
 * How sharply the best stands out from the other alignments (`peak`, in standard deviations) is
 * reported but decides nothing: it was required to reach 3 at first, which the calibrated view
 * itself failed in hard light or a pixel off its reference (2.5 to 2.9), while unrelated pictures
 * reached 3.2. Where the best alignment falls and what it scores tell the two apart; the peak does not.
 * Returns { moved, score (at identity), best: { score, scale, dx, dy }, peak }.
 */
export function viewCheck(ref, cur, w, h) {
  const a = edges(ref, w, h), b = edges(cur, w, h);
  const cx = (w - 1) / 2, cy = (h - 1) / 2;
  const ncc = (s, dx, dy) => {
    let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, n = 0;
    for (let y = MARGIN; y < h - MARGIN; y++) {
      const v = Math.round(cy + s * (y - cy) + dy);
      if (v < 0 || v >= h) continue;
      for (let x = MARGIN; x < w - MARGIN; x++) {
        const u = Math.round(cx + s * (x - cx) + dx);
        if (u < 0 || u >= w) continue;
        const p = a[y * w + x], q = b[v * w + u];
        sa += p; sb += q; saa += p * p; sbb += q * q; sab += p * q; n++;
      }
    }
    const va = saa - (sa * sa) / n, vb = sbb - (sb * sb) / n;
    return va > 0 && vb > 0 ? (sab - (sa * sb) / n) / Math.sqrt(va * vb) : 0;
  };
  const score = ncc(1, 0, 0);
  let best = { score, scale: 1, dx: 0, dy: 0 }, n = 0, sum = 0, sum2 = 0;
  for (const s of SCALES) for (let dy = -SHIFT_Y; dy <= SHIFT_Y; dy += 2) for (let dx = -SHIFT_X; dx <= SHIFT_X; dx += 2) {
    const r = ncc(s, dx, dy);
    n++; sum += r; sum2 += r * r;
    if (r > best.score) best = { score: r, scale: s, dx, dy };
  }
  const mean = sum / n, sd = Math.sqrt(Math.max(1e-12, sum2 / n - mean * mean)), peak = (best.score - mean) / sd;
  const identity = best.scale === 1 && Math.abs(best.dx) <= 2 && Math.abs(best.dy) <= 2;
  return { moved: !identity || best.score < MIN_MATCH, score, best, peak };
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

/** Brightness spread (standard deviation, 0–255) below which a picture is blank. */
export const BLANK_SPREAD = 3;

/**
 * True when a gray thumbnail is blank (one flat level, black or not). That is what a browser
 * returns when it plays the video but will not let the page read its pixels: the view cannot be
 * checked, which is not the same as a camera turned away. Even a dark night road has lights.
 * @param gray  Uint8Array of 8-bit gray pixels
 */
export function blankFrame(gray) {
  let sum = 0, sq = 0;
  for (const v of gray) { sum += v; sq += v * v; }
  const mean = sum / gray.length;
  return Math.sqrt(Math.max(0, sq / gray.length - mean * mean)) < BLANK_SPREAD;
}

/** Median brightness (0–255) below which a camera picture is taken to be at night. Daylight
 * pictures of the calibrated cameras sit near 140, dusk with the lights on near 95. */
export const NIGHT_MEDIAN = 118;

/**
 * True when a gray thumbnail is a night picture: its median brightness is low. At night the
 * detector must not mistake light (headlight glow on the road) for vehicles.
 * @param gray  Uint8Array of 8-bit gray pixels
 */
export function isNight(gray) {
  const hist = new Uint32Array(256);
  for (const v of gray) hist[v]++;
  let seen = 0;
  for (let v = 0; v < 256; v++) if ((seen += hist[v]) * 2 >= gray.length) return v < NIGHT_MEDIAN;
  return false;
}

/* ---------------- speeding threshold ---------------- */
/** A live camera starts its speeding threshold this far above the posted limit, as Traffic Watch counts it. */
export const OVER_LIMIT_MPH = 10;
const SLIDER = [50, 85];
/** The slider's starting threshold for a camera's posted limit, kept inside the slider's range. */
export const liveThresholdMph = (postedMph) => Math.min(SLIDER[1], Math.max(SLIDER[0], postedMph + OVER_LIMIT_MPH));

/**
 * Speeding against a new threshold (m/s) for vehicles already measured: which to add to the log and
 * which to take out, so moving the slider applies at once. Other violations are left alone.
 */
export function speedingDiff(records, thresholdMs) {
  const add = [], remove = [];
  for (const r of records) {
    if (r.speed == null) continue;
    const over = r.speed > thresholdMs, logged = r.violations.includes("speeding");
    if (over && !logged) add.push(r);
    else if (!over && logged) remove.push(r);
  }
  return { add, remove };
}

/* ---------------- calibrating a new view ---------------- */
/**
 * Whether a track has travelled, judged on its box centres: right after a view change the background
 * model flags static things too (pillars, signs, buildings), whose boxes only flicker in place.
 */
export function hasMoved(boxes) {
  if (boxes.length < 2) return false;
  const c = (b) => [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2];
  const [ax, ay] = c(boxes[0]), [bx, by] = c(boxes.at(-1));
  const h = boxes.reduce((s, b) => s + (b.y1 - b.y0), 0) / boxes.length;
  return Math.hypot(bx - ax, by - ay) > Math.max(6, 0.5 * h);
}

/** The registry's cameras are Caltrans cameras: their clock is Pacific time. */
export const CAMERA_ZONE = "America/Los_Angeles";
/**
 * A measurement's time as the camera's clock shows it, with the zone named ("Dec 10, 2:17 PM PT"),
 * the way Traffic Watch prints it: a visitor in another zone reads the same hour on both sites.
 */
export function cameraTime(iso, lang) {
  const zh = lang === "zh";
  const when = new Intl.DateTimeFormat(zh ? "zh-CN" : "en-US", { timeZone: CAMERA_ZONE, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(iso));
  return `${when} ${zh ? "太平洋时间" : "PT"}`;
}
