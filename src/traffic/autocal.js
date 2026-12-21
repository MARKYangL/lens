/**
 * Automatic calibration of a road camera from what it sees: the empty road (the detector's
 * background model) and the vehicles driving on it. Pure functions on typed arrays.
 *
 * The geometry rests on one fact of the pinhole camera: every line along the road meets the
 * others at the vanishing point, and a point on such a line at road distance Z appears at an
 * image distance s = k / Z from it. Vehicle tracks give the vanishing point, bright stripes
 * through it give the lane lines, and the regular dashes of one line give k.
 */
import { homography, applyHomography } from "./vision.js";

/** Line through two points in homogeneous coordinates, scaled so that a² + b² = 1. */
function lineOf(x0, y0, x1, y1) {
  const a = y0 - y1, b = x1 - x0, c = x0 * y1 - x1 * y0, n = Math.hypot(a, b);
  return n > 1e-9 ? [a / n, b / n, c / n] : null;
}

/** The best meeting point of `lines` (RANSAC over pairs, then least squares), with its inliers. */
function bestMeeting(lines, { iterations, tolerance, rnd }) {
  const near = (x, y) => lines.filter(([a, b, c]) => Math.abs(a * x + b * y + c) < tolerance);
  let best = null;
  for (let i = 0; i < iterations; i++) {
    const p = lines[(rnd() * lines.length) | 0], q = lines[(rnd() * lines.length) | 0];
    if (p === q) continue;
    const w = p[0] * q[1] - p[1] * q[0];
    if (Math.abs(w) < 1e-6) continue; // parallel: they meet at infinity
    const x = (p[1] * q[2] - p[2] * q[1]) / w, y = (p[2] * q[0] - p[0] * q[2]) / w;
    const n = near(x, y).length;
    if (!best || n > best.n) best = { x, y, n };
  }
  if (!best) return null;
  // least squares on the inliers: minimise the sum of (a x + b y + c)²
  let saa = 0, sab = 0, sbb = 0, sac = 0, sbc = 0;
  for (const [a, b, c] of near(best.x, best.y)) { saa += a * a; sab += a * b; sbb += b * b; sac += a * c; sbc += b * c; }
  const det = saa * sbb - sab * sab;
  if (Math.abs(det) < 1e-9) return null;
  const x = (-sac * sbb + sbc * sab) / det, y = (-sbc * saa + sac * sab) / det;
  return { x, y, members: near(x, y) };
}

/**
 * The point that most track segments point at.
 * @param segments  [{x0, y0, x1, y1}] in pixels, one per vehicle track (first and last base point)
 * @returns {{x, y, inliers}} or null: fewer than 6 usable segments, no finite meeting point,
 *          or under `minShare` of the segments within `tolerance` px of it
 */
export function vanishingPoint(segments, { iterations = 200, tolerance = 3, minShare = 0.5, rnd = Math.random } = {}) {
  const lines = segments.map((s) => lineOf(s.x0, s.y0, s.x1, s.y1)).filter(Boolean);
  if (lines.length < 6) return null;
  const m = bestMeeting(lines, { iterations, tolerance, rnd });
  if (!m || m.members.length < minShare * lines.length) return null;
  return { x: m.x, y: m.y, inliers: m.members.length };
}

/**
 * Several meeting points, biggest group first: a view of a bend, a slip road or both
 * carriageways has one per straight stretch of road. Each is found among the segments the
 * earlier ones did not take, and needs at least 6 of them and `minShare` of all.
 * @returns [{x, y, inliers, segments}], `segments` being the input segments that meet there
 */
export function vanishingPoints(segments, { count = 3, iterations = 300, tolerance = 3, minShare = 0.2, rnd = Math.random } = {}) {
  let rest = segments.map((s) => ({ s, l: lineOf(s.x0, s.y0, s.x1, s.y1) })).filter((o) => o.l);
  const total = rest.length, out = [];
  while (out.length < count && rest.length >= 6) {
    const m = bestMeeting(rest.map((o) => o.l), { iterations, tolerance, rnd });
    if (!m || m.members.length < Math.max(6, minShare * total)) break;
    const taken = new Set(m.members);
    out.push({ x: m.x, y: m.y, inliers: taken.size, segments: rest.filter((o) => taken.has(o.l)).map((o) => o.s) });
    rest = rest.filter((o) => !taken.has(o.l));
  }
  return out;
}

/**
 * How much each pixel stands out as a thin bright stripe: its brightness minus that of the
 * darker of its two horizontal neighbourhoods, best over a few stripe widths. Lane markings
 * run roughly vertically in a road camera's picture, so a horizontal profile crosses them.
 */
export function ridgeResponse(gray, w, h) {
  const out = new Float32Array(w * h), pre = new Float64Array(w + 1);
  const mean = (a, b) => { a = Math.max(0, a); b = Math.min(w, b); return b > a ? (pre[b] - pre[a]) / (b - a) : NaN; };
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) pre[x + 1] = pre[x] + gray[row + x];
    for (let x = 0; x < w; x++) {
      let best = 0;
      for (const sw of [1, 2, 3, 5, 8]) {
        const a = x - (sw >> 1), b = a + sw;
        const c = mean(a, b), l = mean(a - 2 * sw, a - sw), r = mean(b + sw, b + 2 * sw);
        const v = Math.min(c - l, c - r);
        if (v > best) best = v;
      }
      out[row + x] = best;
    }
  }
  return out;
}

/**
 * Sampling along rays from `vp`, each named by the column where it meets the bottom row.
 * `along(xb)` is the mean ridge response on the ray's nearer rows (every `rowStep`-th of them), 0
 * when under 30% of them are in the picture. The profile of a line reaches far up the road (dash
 * spacing needs it); the strength that decides what is a line uses only the nearer rows, where
 * neighbouring lines (a double line) are apart.
 */
function raySampler(ridge, w, h, vp, rowStep = 1, fromRow = null, byShare = false) {
  const yb = h - 1, yTop = Math.max(0, Math.ceil(vp.y + 0.15 * (yb - vp.y))), yNear = fromRow ?? Math.max(yTop, Math.ceil(vp.y + 0.45 * (yb - vp.y)));
  const sample = (x, y) => {
    if (x < 0 || x > w - 1.001) return NaN;
    const i = x | 0, f = x - i, k = y * w + i;
    return ridge[k] * (1 - f) + ridge[k + 1] * f;
  };
  const rows = Math.floor((yb - yNear) / rowStep) + 1;
  const along = (xb) => {
    let sum = 0, n = 0;
    for (let y = yNear; y <= yb; y += rowStep) {
      const v = sample(vp.x + ((xb - vp.x) * (y - vp.y)) / (yb - vp.y), y);
      if (v === v) { sum += v; n++; }
    }
    return n >= 0.3 * rows ? sum / (byShare ? rows : n) : 0;
  };
  return { yb, yTop, yNear, sample, along };
}

/**
 * How sharply rays from `vp` separate the lane markings: the mean square of the lines' strength
 * over the bottom row's columns. Rays from the point where the markings really meet run along them
 * (a few strong columns); from a point beside it they cross the markings and the strength smears.
 */
function raySharpness(ridge, w, h, vp, region, fromRow = null, rowStep = 2, colStep = 1) {
  // a ray counts for the share of the rows it is in the picture on. One that leaves it by the side
  // is in it on the rows next to the point only, where every ray crowds onto the same pixels: counted
  // in full, a point close above the rows scored high on whatever was bright there (on the I-105
  // camera, the barrier at the road's edge drew the point 200 px down the road)
  const { along } = raySampler(ridge, w, h, vp, rowStep, fromRow, true);
  let e = 0, n = 0;
  for (let xb = region[0]; xb <= region[1]; xb += colStep) { const v = along(xb); e += v * v; n++; }
  return n ? e / n : 0;
}

/** How far the markings may move the tracks' vanishing point, as a share of the picture's width (the clip needed up to 5%). */
export const REFINE_REACH = 0.08;
/** How far the wide search goes (the I-105 camera needed 15%). */
export const WIDE_REACH = 0.2;
/** Meeting points of tracks closer than this share of the width point along the same road. */
export const SAME_ROAD = 0.1;

/**
 * The vanishing point settled on the lane markings. Vehicle tracks only say roughly where the road
 * points: boxes do not travel exactly along it, and on real footage their lines met 20 to 35 px from
 * where the markings meet, a few pixels differently on every run. From that point the rays cut
 * across the dashes (a dashed line then reads as noise, or as another line's dashes), so the result
 * depended on the run. The markings themselves are a sharper witness: starting from the tracks'
 * point, this climbs to the point from which the rays separate them best, at most `radius` px away.
 * Without markings nothing is sharper anywhere, and the point is returned as it came.
 */
export function refineVanishingPoint(ridge, w, h, vp, { region = [-0.25 * w, 1.25 * w], radius = REFINE_REACH * w, wide = false, below = Infinity } = {}) {
  const seen = new Map();
  // every candidate is scored on the same rows: rows chosen from each candidate's own height made a
  // lower point score on fewer, nearer rows, where the lines are wider and brighter, and the climb
  // settled 3 px below where the simulator's markings meet (distances 0.55% short, against 0.26%)
  const fromRow = raySampler(ridge, w, h, vp).yNear;
  const sharp = (x, y) => { const key = x * 65536 + y; let v = seen.get(key); if (v === undefined) seen.set(key, (v = raySharpness(ridge, w, h, { x, y }, region, fromRow))); return v; };
  const x0 = Math.round(vp.x), y0 = Math.round(vp.y), inReach = (x, y) => Math.hypot(x - x0, y - y0) <= radius && y <= below;
  /** The summit reached from (x, y): steepest ascent on finer and finer grids, then a look around. */
  const summit = (x, y, steps) => {
    let best = sharp(x, y);
    const step = (nx, ny) => { const v = inReach(nx, ny) ? sharp(nx, ny) : -1; if (v > best) { x = nx; y = ny; best = v; return true; } return false; };
    /** Steepest ascent on a grid of `d` px, until no neighbour is sharper. */
    const climb = (d) => {
      for (let better = true; better;) {
        better = false;
        let to = null;
        for (const [dx, dy] of [[d, 0], [-d, 0], [0, d], [0, -d], [d, d], [-d, -d], [d, -d], [-d, d]]) {
          const v = inReach(x + dx, y + dy) ? sharp(x + dx, y + dy) : -1;
          if (v > best && (!to || v > to.v)) to = { x: x + dx, y: y + dy, v };
        }
        if (to) better = step(to.x, to.y);
      }
    };
    for (const d of steps) climb(d);
    // real markings give several nearby summits of almost the same height (which one the climb
    // reached depended on where the tracks happened to start it): look around the summit, and
    // climb again from anything higher
    for (let higher = true; higher;) {
      higher = false;
      const cx = x, cy = y;
      for (let dy = -12; dy <= 12 && !higher; dy += 4) for (let dx = -12; dx <= 12 && !higher; dx += 4) if (step(cx + dx, cy + dy)) higher = true;
      if (higher) for (const d of [2, 1]) climb(d);
    }
    return { x, y, v: best };
  };
  let top = summit(x0, y0, [8, 4, 2, 1]);
  // wide: also from the sharpest point of a coarse look over the whole reach. Lane lines seen from the
  // side are nearly parallel in the picture, and the sharpness then forms a long ridge with low
  // summits along it: on the I-105 camera the tracks met 180 px from the markings' point, and the
  // climb from there stopped on the ridge 90 to 150 px too low (distances 9% to a third short)
  if (wide) {
    const d = Math.max(4, Math.round(radius / 12));
    let start = null;
    for (let dy = -radius; dy <= radius; dy += d) for (let dx = -radius; dx <= radius; dx += d) {
      if (!inReach(x0 + dx, y0 + dy)) continue;
      const v = raySharpness(ridge, w, h, { x: x0 + dx, y: y0 + dy }, region, fromRow, 6, 2);
      if (!start || v > start.v) start = { x: x0 + dx, y: y0 + dy, v };
    }
    if (start) { const other = summit(start.x, start.y, [16, 8, 4, 2, 1]); if (other.v > top.v) top = other; }
  }
  return top.x !== x0 || top.y !== y0 ? { x: top.x, y: top.y } : vp;
}

/**
 * The roads among the tracks that meet at `vp`. Tracks of a road seen from the side are nearly
 * level lines, and they pass close to points far beyond their own vanishing point: on the I-105
 * camera, 30 tracks on a ramp joined the 46 of the freeway beside it. The lanes of one road meet
 * the bottom row side by side; tracks that meet it much further apart are on another road, and each
 * group is given its own meeting point.
 * @returns [{x, y, inliers, segments}], biggest group first (just `vp` when the tracks are one road)
 */
export function separateRoads(vp, w, h, { rnd = Math.random, tolerance = 3 } = {}) {
  const yb = h - 1, xs = bottomCrossings(vp.segments, vp, yb);
  if (xs.length !== vp.segments.length) return [vp];
  // how wide a vehicle would be on the bottom row: a box's width grows with its distance below the
  // vanishing point. The lanes of one road leave no gap wider than a few vehicles
  const widths = vp.segments.filter((s) => s.t && s.t.boxes.length).map((s) => {
    const b = s.t.boxes.reduce((p, q) => (q.y1 > p.y1 ? q : p));
    return b.y1 - vp.y > 1 ? ((b.x1 - b.x0) * (yb - vp.y)) / (b.y1 - vp.y) : NaN;
  }).filter(Number.isFinite);
  if (!widths.length) return [vp];
  const gap = SAME_ROAD_GAP * median(widths);
  const order = vp.segments.map((s, i) => ({ s, x: xs[i] })).sort((a, b) => a.x - b.x), groups = [[order[0]]];
  for (let i = 1; i < order.length; i++) {
    if (order[i].x - order[i - 1].x > gap) groups.push([]);
    groups[groups.length - 1].push(order[i]);
  }
  if (groups.length === 1) return [vp];
  const out = [];
  for (const g of groups) {
    const m = vanishingPoint(g.map((o) => o.s), { rnd, tolerance });
    if (m) out.push({ ...m, segments: g.map((o) => o.s) });
  }
  return out.sort((a, b) => b.inliers - a.inliers);
}
/** Tracks of one road meet the bottom row less than this many vehicle widths apart from the next. */
export const SAME_ROAD_GAP = 4;

/**
 * One vanishing point per road direction. A second meeting point of tracks close to an earlier
 * (bigger) one is the same road seen through the leftover tracks (lane changes, merged boxes): a
 * calibration made there once passed every check with a scale 3.5 times off. Another road in view
 * (a slip road, a crossing) points somewhere else altogether.
 */
export function roadDirections(vps, w) {
  const out = [];
  for (const vp of vps) if (out.every((q) => Math.hypot(q.x - vp.x, q.y - vp.y) > SAME_ROAD * w)) out.push(vp);
  return out;
}

/**
 * Lane lines: rays from the vanishing point along which the ridge response is strong.
 * Each ray is named by the column where it meets the bottom row.
 * @returns [{x, strength, dashed, profile, s0}] sorted by x. profile holds the ridge
 *          response along the ray at 1 px steps of image distance from the vanishing point,
 *          starting at distance s0; dashed when the stripe is on for a minority of its length.
 */
export function laneRays(ridge, w, h, vp, { region = [-0.25 * w, 1.25 * w], minStrength = 6, minSeparation = 6 } = {}) {
  const { yb, yTop, sample, along } = raySampler(ridge, w, h, vp);
  // a ray is named by its column on the bottom row: lines that matter meet it within a few picture
  // widths, so the search is kept there whatever the caller asked for
  const lo = Math.max(-2 * w, Number.isFinite(region[0]) ? region[0] : -2 * w), hi = Math.min(3 * w, Number.isFinite(region[1]) ? region[1] : 3 * w);
  const step = 0.5, xs = [], st = [];
  let top = 0;
  for (let xb = lo; xb <= hi; xb += step) { const v = along(xb); xs.push(xb); st.push(v); if (v > top) top = v; }
  const floor = Math.max(minStrength, 0.08 * top), win = Math.round(minSeparation / step);
  const rays = [];
  for (let i = 1; i < st.length - 1; i++) {
    if (st[i] < floor) continue;
    let peak = true;
    for (let j = Math.max(0, i - win); j <= Math.min(st.length - 1, i + win) && peak; j++) if (st[j] > st[i] || (st[j] === st[i] && j < i)) peak = false;
    if (!peak) continue;
    const d = st[i - 1] - 2 * st[i] + st[i + 1], off = d < 0 ? (0.5 * (st[i - 1] - st[i + 1])) / d : 0;
    const x = xs[i] + off * step;
    rays.push({ x, strength: st[i], ...profileAlong(x) });
  }
  return rays;

  function profileAlong(xb) {
    const dx = xb - vp.x, dy = yb - vp.y, len = Math.hypot(dx, dy), ux = dx / len, uy = dy / len;
    const s0 = Math.ceil((yTop - vp.y) / uy), s1 = Math.floor(len);
    const profile = new Float32Array(Math.max(0, s1 - s0 + 1));
    for (let s = s0; s <= s1; s++) {
      const y = vp.y + s * uy, yi = Math.round(y);
      const v = yi >= 0 && yi < h ? sample(vp.x + s * ux, yi) : NaN;
      profile[s - s0] = v === v ? v : 0;
    }
    let peak = 0;
    for (const v of profile) if (v > peak) peak = v;
    let on = 0;
    for (const v of profile) if (v > 0.4 * peak) on++;
    const frac = profile.length ? on / profile.length : 0;
    return { profile, s0, dashed: frac > 0.1 && frac < 0.7 };
  }
}

/**
 * The scale k of a dashed line (road distance Z = k / s, with s the image distance from the
 * vanishing point). Resampled at u = 1 / s, which is proportional to Z, the dashes repeat
 * exactly; the repeat period in u is cycleM / k.
 * @param profile  ridge response along the ray at 1 px steps of s, starting at s0
 * @returns {{k, quality}} or null when no clear repeat is found (a solid line, noise)
 */
export function dashScale(profile, s0, cycleM, { samples = 4096, minQuality = 0.3 } = {}) {
  const s1 = s0 + profile.length - 1;
  if (profile.length < 50 || s0 < 1) return null;
  const at = (s) => { const i = s - s0, j = Math.min(profile.length - 2, Math.max(0, i | 0)), f = Math.min(1, Math.max(0, i - j)); return profile[j] * (1 - f) + profile[j + 1] * f; };
  // the far end, where dashes shrink to a pixel, carries no period: stop where a step of u
  // covers more than 2 px of s
  const uMin = 1 / s1, uMax = 1 / s0, du = (uMax - uMin) / samples;
  const v = new Float64Array(samples);
  let n = 0;
  for (let i = 0; i < samples; i++) {
    const u = uMin + i * du, s = 1 / u;
    if (s - 1 / (u + du) > 2) break;
    v[n++] = at(s);
  }
  if (n < 256) return null;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += v[i];
  mean /= n;
  let e = 0;
  for (let i = 0; i < n; i++) { v[i] -= mean; e += v[i] * v[i]; }
  if (e < 1e-6) return null;
  const maxLag = n >> 1, ac = new Float64Array(maxLag);
  for (let L = 1; L < maxLag; L++) {
    let c = 0;
    for (let i = 0; i + L < n; i++) c += v[i] * v[i + L];
    ac[L] = c / e * (n / (n - L)); // unbiased: longer lags overlap less
  }
  // local maxima after the autocorrelation first dips below zero
  let L0 = 1;
  while (L0 < maxLag - 1 && ac[L0] > 0) L0++;
  const peaks = [];
  for (let L = L0 + 1; L < maxLag - 1; L++) if (ac[L] > ac[L - 1] && ac[L] >= ac[L + 1] && ac[L] > minQuality) peaks.push(L);
  if (!peaks.length) return null;
  const best = Math.max(...peaks.map((L) => ac[L]));
  const first = peaks.find((L) => ac[L] >= 0.8 * best);
  const refine = (L) => { const d = ac[L - 1] - 2 * ac[L] + ac[L + 1]; return L + (d < 0 ? (0.5 * (ac[L - 1] - ac[L + 1])) / d : 0); };
  // the period from the furthest clean multiple of the first repeat: m periods measured at once
  let period = refine(first);
  for (let m = 2; m * first < maxLag - 1; m++) {
    let L = Math.round(m * period), lo = Math.max(1, L - 3);
    for (let j = lo; j <= Math.min(maxLag - 2, L + 3); j++) if (ac[j] > ac[L]) L = j;
    if (ac[L] < 0.6 * ac[first]) break;
    period = refine(L) / m;
  }
  return { k: cycleM / (period * du), quality: ac[first] };
}

/**
 * The scale of a lane line's dashes, from the whole of its profile or only its nearer part, whichever
 * repeats more clearly. Where the road bends further up, the line leaves the ray and the far part of
 * the profile is the bend's markings at random: on the I-105 camera the whole profile gave no repeat,
 * or one 3.6 times too short, and its nearer 70% the hand calibration's scale to 4%. The nearer part
 * is taken only when it repeats clearly better.
 * @param ray  a laneRays entry
 */
export function rayDashScale(ray, vp, yb, cycleM) {
  const len = Math.hypot(ray.x - vp.x, yb - vp.y);
  let best = null, last = -1;
  for (const share of [0, 0.3, 0.45]) { // of the way from the vanishing point to the bottom row
    const cut = Math.max(0, Math.ceil(share * len) - ray.s0);
    if (cut === last) continue;
    last = cut;
    const d = dashScale(ray.profile.subarray(cut), ray.s0 + cut, cycleM);
    // the nearer part only when it repeats clearly better: fewer dashes measure the period less well
    if (d && (!best || d.quality > best.quality + 0.15)) best = d;
  }
  return best;
}

const median = (a) => { if (!a.length) return NaN; const b = [...a].sort((x, y) => x - y), m = b.length >> 1; return b.length % 2 ? b[m] : 0.5 * (b[m - 1] + b[m]); };

/** A lane this many times laneM wide or wider is left out of the lane check. */
export const WIDE_LANE = 1.4;
/** Limits of the self-checks. */
/** Longest measurement zone, metres (the hand calibrations use 3 cycles: 36.6 m). */
export const ZONE_M = 40;
export const CHECKS = { laneTol: 0.1, laneShare: 2 / 3, parallelTol: 0.05, dashTol: 0.08, vehicleM: [1.5, 2.2], angleDeg: 5, minTracks: 6 };

/**
 * Total least squares line through points in time order: the first and last point projected on
 * it, its length between them, and the rms distance of the points from it.
 */
function trackLine(pts) {
  const n = pts.length;
  let mx = 0, my = 0;
  for (const [x, y] of pts) { mx += x / n; my += y / n; }
  let sxx = 0, syy = 0, sxy = 0;
  for (const [x, y] of pts) { sxx += (x - mx) ** 2; syy += (y - my) ** 2; sxy += (x - mx) * (y - my); }
  const th = 0.5 * Math.atan2(2 * sxy, sxx - syy), dx = Math.cos(th), dy = Math.sin(th);
  const along = ([x, y]) => (x - mx) * dx + (y - my) * dy;
  let e = 0;
  for (const [x, y] of pts) e += (-(x - mx) * dy + (y - my) * dx) ** 2;
  const a = along(pts[0]), b = along(pts[n - 1]);
  return { x0: mx + a * dx, y0: my + a * dy, x1: mx + b * dx, y1: my + b * dy, length: Math.abs(b - a), rms: Math.sqrt(e / n) };
}

/**
 * The boxes of a track from its nearer end (the lower one in the picture) for as long as their base
 * points stay within `tol` px rms of one straight line, in time order. A track that wanders from
 * the start (a merged or re-joined box) keeps all its boxes and fails the straightness test later.
 */
export function straightPart(boxes, base, tol) {
  const n = boxes.length;
  if (n < 4) return boxes;
  const nearFirst = base(boxes[n - 1])[1] < base(boxes[0])[1]; // driving away: the first box is the nearest
  const pts = (nearFirst ? boxes : [...boxes].reverse()).map(base);
  // running sums: the rms distance from the best line through the first m points, for every m
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, keep = 0;
  for (let m = 1; m <= n; m++) {
    const [x, y] = pts[m - 1];
    sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
    if (m < 3) continue;
    const cxx = sxx / m - (sx / m) ** 2, cyy = syy / m - (sy / m) ** 2, cxy = sxy / m - (sx / m) * (sy / m);
    const small = (cxx + cyy) / 2 - Math.sqrt(((cxx - cyy) / 2) ** 2 + cxy * cxy); // the smaller eigenvalue: mean square distance
    if (Math.sqrt(Math.max(0, small)) < tol) keep = m;
    else if (m >= 6) break; // past the first few boxes, the first that leaves the line ends the straight stretch
  }
  if (keep < 3 || keep === n) return boxes;
  return nearFirst ? boxes.slice(0, keep) : boxes.slice(n - keep);
}

/**
 * A calibration in the registry's format, worked out from the empty road and the traffic.
 * Equal-depth points are taken on the same picture row: for a level camera (no roll) the
 * rows are a family of parallel lines on the road, and moving along such lines from one lane
 * line to another keeps road distances, whatever the camera's pan. A rolled camera breaks
 * this, and the lane lines then fail to come out parallel.
 * @param gray    empty road (background model), 8-bit gray, w × h
 * @param tracks  [{boxes: [{x0, y0, x1, y1, t}]}], vehicle boxes in picture order
 * @returns {ok: true, cal, flow, checks} or {ok: false, reason, checks}
 */
export function autoCalibrate({ gray, w, h, tracks, laneM, cycleM, rnd = Math.random }) {
  const checks = {};
  const fail = (reason) => ({ ok: false, reason, checks });
  const base = (b) => [(b.x0 + b.x1) / 2, b.y1];
  // a straight line through all of a track's base points; a track that wanders (a merged or
  // re-joined blob, a patch of light) or barely moves says nothing about the road's direction
  const tol = Math.max(1.5, 0.0025 * w);
  // a road that bends further up the picture bends every track on it: each track counts for as far
  // from its nearer end as it runs straight, and the calibration rests on that stretch of road.
  // A box cut by the picture's edge has no road contact point: its base moves with the cut (on
  // the I-105 camera, vehicles coming in by the side drew lines 12 degrees off their lane)
  const whole = (b) => b.y1 < h - 3 && b.y0 > 1 && b.x0 > 1 && b.x1 < w - 2;
  const straight = tracks.map((t) => ({ ...t, boxes: straightPart(t.boxes.filter(whole), base, tol) }));
  const segs = straight.filter((t) => t.boxes.length >= 3).map((t) => ({ ...trackLine(t.boxes.map(base)), t }))
    .filter((s) => s.length > Math.max(30, 0.05 * w) && s.rms < tol);
  checks.tracks = segs.length;
  if (segs.length < CHECKS.minTracks) return fail("tracks");
  // each straight stretch of road in view has its own vanishing point: the first that passes wins
  const tolerance = Math.max(3, 0.01 * w);
  const meetings = vanishingPoints(segs, { rnd, tolerance }).flatMap((vp) => separateRoads(vp, w, h, { rnd, tolerance }));
  const vps = roadDirections(meetings.sort((a, b) => b.inliers - a.inliers).filter((vp) => vp.y <= 0.6 * h), w);
  if (!vps.length) return fail("vanishing");
  const ridge = ridgeResponse(gray, w, h);
  let first = null;
  for (const vp of vps) {
    // the tracks say roughly where the road points; the lane markings settle it
    // on the lanes these tracks use: markings elsewhere (another road) have their own meeting point
    const xs = bottomCrossings(vp.segments, vp, h - 1), lo = Math.min(...xs), hi = Math.max(...xs), margin = 0.6 * (hi - lo) + 40;
    const region = xs.length ? [lo - margin, hi + margin] : undefined;
    // and the road meets the horizon beyond the furthest point the vehicles were followed to: seen
    // from below the rows it is scored on, any point would do
    const below = Math.min(...vp.segments.map((s) => Math.min(s.y0, s.y1)));
    const r = calibrateAt({ ridge, w, h, vp: refineVanishingPoint(ridge, w, h, vp, { region, below, wide: true, radius: WIDE_REACH * w }), segs: vp.segments, tracks, laneM, cycleM });
    r.checks.tracksMeet = [Math.round(vp.x), Math.round(vp.y)];
    if (r.ok) return r;
    first = first || r;
  }
  return first;
}

/**
 * Where each track's line meets the bottom row (the lanes the traffic uses), extrapolated from the
 * track's nearer end. A vehicle followed to the horizon ends next to the vanishing point, where the
 * same extrapolation divides by almost nothing (it once asked for lane lines over millions of
 * pixels); a track that never leaves the horizon says nothing about the bottom row and is left out.
 */
export function bottomCrossings(segs, vp, yb) {
  const out = [];
  for (const s of segs) {
    const [x, y] = s.y1 >= s.y0 ? [s.x1, s.y1] : [s.x0, s.y0];
    if (y - vp.y < 0.02 * (yb - vp.y)) continue;
    out.push(vp.x + ((x - vp.x) * (yb - vp.y)) / (y - vp.y));
  }
  return out;
}

/** autoCalibrate for one vanishing point and the tracks that head for it. */
function calibrateAt({ ridge, w, h, vp, segs, tracks, laneM, cycleM }) {
  const checks = { tracks: segs.length };
  const fail = (reason) => ({ ok: false, reason, checks });
  checks.vanishingPoint = [Math.round(vp.x), Math.round(vp.y)];
  const yb = h - 1;
  const atRow = (xb, y) => vp.x + ((xb - vp.x) * (y - vp.y)) / (yb - vp.y); // column of a ray at row y
  // where each track's line meets the bottom row: the lanes the traffic uses
  const trackX = bottomCrossings(segs, vp, yb);
  if (!trackX.length) return fail("tracks");
  const tMin = Math.min(...trackX), tMax = Math.max(...trackX), margin = 0.6 * (tMax - tMin) + 40;
  let rays = laneRays(ridge, w, h, vp, { region: [tMin - margin, tMax + margin] });
  // a double line is one line: merge rays much closer than the typical spacing
  if (rays.length > 2) {
    const gaps = rays.slice(1).map((r, i) => r.x - rays[i].x), typical = median(gaps), merged = [rays[0]];
    for (const r of rays.slice(1)) {
      const last = merged[merged.length - 1];
      if (r.x - last.x < 0.3 * typical) merged[merged.length - 1] = { ...last, x: (last.x + r.x) / 2, dashed: last.dashed && r.dashed, strength: Math.max(last.strength, r.strength), merged: true };
      else merged.push(r);
    }
    rays = merged;
  }
  checks.lines = rays.length;
  if (rays.length < 2) return fail("lines");
  const scaled = rays.map((r, i) => ({ i, r, d: r.dashed && !r.merged ? rayDashScale(r, vp, yb, cycleM) : null })).filter((o) => o.d);
  checks.dashed = scaled.length;
  const count = (lo, hi) => trackX.filter((x) => x > lo && x < hi).length;
  // the scale comes from a dashed line the traffic drives beside. One further away (the other
  // carriageway, a slip road) may lie on other ground, and nothing here could check its scale
  const beside = ({ i }) => (i > 0 && count(rays[i - 1].x, rays[i].x) > 0) || (i < rays.length - 1 && count(rays[i].x, rays[i + 1].x) > 0);
  const usable = scaled.filter(beside);
  if (!usable.length) return fail("dashes");
  // of those, the one nearest the traffic's middle, with the neighbour on the busier side; then the
  // other side, and the next nearest dashed line. A lane next to a merge or a shoulder is wider than
  // laneM, and taken as the reference it makes every distance wrong (the checks then fail)
  const mid = median(trackX);
  usable.sort((a, b) => Math.abs(a.r.x - mid) - Math.abs(b.r.x - mid));
  let first = null;
  for (const A of usable.slice(0, 2)) {
    const left = A.i > 0 ? rays[A.i - 1] : null, right = A.i < rays.length - 1 ? rays[A.i + 1] : null;
    const sides = !left ? [right] : !right ? [left] : count(left.x, A.r.x) >= count(A.r.x, right.x) ? [left, right] : [right, left];
    for (const B of sides) {
      const r = withLines(A, B, { ...checks });
      if (r.ok) return r;
      first = first || r;
    }
  }
  return first;

  /** The calibration from dashed line A (the scale along the road) and its neighbour B (a lane's width). */
  function withLines(A, B, checks) {
  const fail = (reason) => ({ ok: false, reason, checks });
  // rows: Z = k / s on ray A; s grows with the row
  const ax = A.r.x - vp.x, ay = yb - vp.y, aLen = Math.hypot(ax, ay), uy = ay / aLen;
  const sOf = (y) => (y - vp.y) / uy, yOf = (s) => vp.y + s * uy;
  const yNear = vp.y + 0.85 * (yb - vp.y), yFar = vp.y + 0.2 * (yb - vp.y);
  const Z1 = A.d.k / sOf(yNear), Zfar = A.d.k / sOf(Math.max(0, yFar));
  // whole dash cycles, up to about ZONE_M: vehicles must be tracked through the zone, and far
  // away they shrink to a few pixels and merge
  const maxCycles = Math.min(Math.floor((Zfar - Z1) / cycleM), Math.max(1, Math.floor(ZONE_M / cycleM)));
  checks.cycles = maxCycles;
  if (maxCycles < 1) return fail("dashes");
  const [P, Q] = A.r.x < B.x ? [A.r.x, B.x] : [B.x, A.r.x]; // left and right line, by bottom column
  /** A zone of `n` dash cycles that starts `z0` metres beyond the nearest row: its corners and homography. */
  const zoneAt = (z0, n) => {
    const len = n * cycleM, ya = yOf(A.d.k / (Z1 + z0)), yc = yOf(A.d.k / (Z1 + z0 + len));
    const pts = [[atRow(P, ya), ya], [atRow(Q, ya), ya], [atRow(Q, yc), yc], [atRow(P, yc), yc]].map(([x, y]) => [+x.toFixed(1), +y.toFixed(1)]);
    return { points: pts, y1: ya, y2: yc, L: len, cycles: n, H: homography(pts, [[0, 0], [laneM, 0], [laneM, len], [0, len]]) };
  };
  // The zone goes where the traffic is tracked. A vehicle is timed when it crosses most of the zone
  // and then leaves it, so a zone at the nearest rows times nobody when the vehicles leave the
  // picture by its side, or are lost, before they get there (on real footage: 4 tracks of 70).
  let zone = zoneAt(0, maxCycles);
  {
    const road0 = (x, y) => applyHomography(zone.H, x, y);
    const nx = rays.map((r) => road0(atRow(r.x, zone.y1), zone.y1)[0]);
    let xlo = Infinity, xhi = -Infinity; // the lanes with traffic, across the road
    for (let i = 0; i + 1 < rays.length; i++) if (count(rays[i].x, rays[i + 1].x) > 0) { xlo = Math.min(xlo, nx[i]); xhi = Math.max(xhi, nx[i + 1]); }
    const whole = (b) => b.y1 < h - 3 && b.y0 > 1 && b.x0 > 1 && b.x1 < w - 2; // a box cut by the picture's edge has no road contact point
    const paths = []; // each track's stretch of road, in metres beyond the nearest row
    for (const t of tracks || []) {
      const pts = t.boxes.filter(whole).map((b) => road0((b.x0 + b.x1) / 2, b.y1));
      if (pts.length < 5) continue;
      const x = median(pts.map((q) => q[0]));
      if (!(x >= xlo - 0.5 && x <= xhi + 0.5)) continue;
      const zs = pts.map((q) => q[1]);
      paths.push({ lo: Math.min(...zs), hi: Math.max(...zs), towards: zs[zs.length - 1] < zs[0] });
    }
    // the analyzer's rule, with a metre to spare: 60% of the zone crossed, then out at the end it drives to
    const timed = (z0, len) => paths.filter((q) => (q.towards ? q.lo < z0 - 1 && q.hi >= z0 + 0.6 * len : q.hi > z0 + len + 1 && q.lo <= z0 + 0.4 * len)).length;
    const tried = [];
    for (let n = maxCycles; n >= 1; n--) for (let z0 = 0; Z1 + z0 + n * cycleM <= Zfar + 1e-6; z0 += 2) tried.push({ n, z0, timed: timed(z0, n * cycleM) });
    const most = Math.max(0, ...tried.map((c) => c.timed));
    if (most > 0) {
      // nearly as many vehicles as the best place gives, then the longest zone, then the nearest (the sharpest rows)
      const pick = tried.filter((c) => c.timed >= 0.75 * most).sort((a, b) => b.n - a.n || a.z0 - b.z0)[0];
      if (pick.z0 > 0 || pick.n !== maxCycles) zone = zoneAt(pick.z0, pick.n);
      checks.zone = { rows: [Math.round(zone.y2), Math.round(zone.y1)], timed: pick.timed, tracks: paths.length };
    }
  }
  const { points, y1, y2, L, cycles, H } = zone;
  checks.cycles = cycles;
  const toRoad = (x, y) => applyHomography(H, x, y);
  // one line per marking: rays much closer than a lane apart are the edges of one wide line, a joint
  // in the concrete beside a line, the foot of a barrier. The strongest stays (and the two lines
  // that made the zone). On the I-105 camera three rays 0.6 m apart made a lane of 3.3 m, and four at
  // the road's edge made one of 0.6 m
  const at = (r) => toRoad(atRow(r.x, y1), y1)[0], made = (r) => r === A.r || r === B;
  const lines = [];
  for (const r of [...rays].sort((p, q) => made(q) - made(p) || q.strength - p.strength)) if (lines.every((k) => Math.abs(at(k) - at(r)) > 0.3 * laneM)) lines.push(r);
  lines.sort((p, q) => p.x - q.x);
  checks.lines = lines.length;
  // lanes the traffic uses: consecutive lines with tracks along the middle of the lane between them
  // (vehicles that merge or change lanes cross the lines, and a strip that only they cross is no lane)
  const driven = (a, b) => count(a + 0.2 * (b - a), b - 0.2 * (b - a)) > 0;
  const xs = (y) => lines.map((r) => toRoad(atRow(r.x, y), y)[0]);
  const nearX = xs(y1), farX = xs(y2), lanes = [];
  let lo = Infinity, hi = -Infinity; // the span of rays that bound lanes with traffic
  for (let i = 0; i + 1 < lines.length; i++) if (driven(lines[i].x, lines[i + 1].x)) {
    lanes.push({ near: nearX[i + 1] - nearX[i], far: farX[i + 1] - farX[i], ref: lines[i].x === P || lines[i + 1].x === P ? lines[i].x === Q || lines[i + 1].x === Q : false });
    lo = Math.min(lo, lines[i].x); hi = Math.max(hi, lines[i + 1].x);
  }
  checks.laneWidths = lanes.map((l) => +l.near.toFixed(2));
  // the reference lane is laneM by construction; most of the others must agree (a shoulder or a
  // missed faint line makes one lane wrong, a rolled camera or a wrong scale makes most of them)
  // a lane half as wide again is no regular lane (a merge lane, a shoulder, a lane with its line not
  // found) and says nothing either way
  const others = lanes.filter((l) => !l.ref && l.near < WIDE_LANE * laneM), fits = (l) => Math.abs(l.near / laneM - 1) < CHECKS.laneTol && Math.abs(l.far / laneM - 1) < CHECKS.laneTol;
  const lanesOk = others.length > 0 && others.filter(fits).length >= CHECKS.laneShare * others.length;
  const parallelOk = lines.every((r, i) => i === 0 || Math.abs((farX[i] - farX[0]) - (nearX[i] - nearX[0])) < CHECKS.parallelTol * laneM * Math.max(1, Math.abs(nearX[i] - nearX[0]) / laneM));
  checks.parallel = parallelOk;
  // a second dashed line must agree on the scale along the road
  let dashOk = true;
  // lines of this roadway only, and within two lanes: further away a line may be the other
  // carriageway's, on other ground, and its few far dashes a poor witness (on the bundled clip a line
  // three lanes away, which more tracks put in the traffic's span, read 3.4 times A's scale)
  for (const o of scaled.filter((o) => o !== A && o.r.x >= lo && o.r.x <= hi && Math.abs(at(o.r) - at(A.r)) <= 2.5 * laneM)) {
    const cx = o.r.x - vp.x, cLen = Math.hypot(cx, ay), cuy = ay / cLen, sc = (y) => (y - vp.y) / cuy;
    const zRoad = toRoad(atRow(o.r.x, y2), y2)[1] - toRoad(atRow(o.r.x, y1), y1)[1];
    const zDash = o.d.k / sc(y2) - o.d.k / sc(y1);
      if (Math.abs(zDash / zRoad - 1) > CHECKS.dashTol) dashOk = false;
  }
  checks.dashesAgree = dashOk;
  // vehicles: width at the base, and direction along the lanes
  const angles = [], seenWide = [];
  for (const s of segs) for (const b of s.t.boxes) {
    const [xa] = toRoad(b.x0, b.y1), [xb] = toRoad(b.x1, b.y1);
    if (b.y1 > y2 && b.y1 < yb) seenWide.push({ y: b.y1, m: Math.abs(xb - xa) });
  }
  // read where the vehicles are nearest (the nearer half of the boxes): far away the motion mask
  // wears a vehicle down to less than its width
  const widths = seenWide.sort((p, q) => q.y - p.y).slice(0, Math.ceil(seenWide.length / 2)).map((o) => o.m);
  for (const s of segs) {
    // seen from the track's nearer end, whichever way the vehicle drove: at the far end, next to the
    // vanishing point, a few pixels are degrees
    const [px, py] = s.y1 >= s.y0 ? [s.x1, s.y1] : [s.x0, s.y0];
    const d1 = Math.atan2(s.y1 - s.y0, s.x1 - s.x0), d2 = Math.atan2(py - vp.y, px - vp.x);
    let a = Math.abs(d1 - d2) % Math.PI; if (a > Math.PI / 2) a = Math.PI - a;
    angles.push((a * 180) / Math.PI);
  }
  // the narrower boxes: merged vehicles and shadows only ever make a box wider
  const vw = widths.length ? [...widths].sort((a, b) => a - b)[Math.floor(0.25 * widths.length)] : NaN, ang = median(angles);
  checks.vehicleWidth = +vw.toFixed(2); checks.trackAngle = +ang.toFixed(1);
  const vehiclesOk = vw >= CHECKS.vehicleM[0] && vw <= CHECKS.vehicleM[1], anglesOk = ang < CHECKS.angleDeg;
  Object.assign(checks, { lanesOk, vehiclesOk, anglesOk });
  if (!(lanesOk && parallelOk && dashOk && vehiclesOk && anglesOk)) return fail("checks");
  // one-way only when nearly all traffic agrees: a view of both carriageways keeps both directions
  const towards = segs.filter((s) => s.y1 > s.y0).length / segs.length;
  const flow = towards >= 0.8 ? "towards" : towards <= 0.2 ? "away" : null;
  const used = [];
  for (let i = 0; i + 1 < lines.length; i++) if (driven(lines[i].x, lines[i + 1].x)) used.push(nearX[i], nearX[i + 1]);
  const roi = { x: [+(Math.min(...used) - 0.5).toFixed(2), +(Math.max(...used) + 0.5).toFixed(2)] };
  return { ok: true, cal: { points, cycles, dashCycleM: cycleM, laneM, roi }, flow, checks };
  }
}
