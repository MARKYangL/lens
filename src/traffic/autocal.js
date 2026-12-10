/**
 * Automatic calibration of a road camera from what it sees: the empty road (the detector's
 * background model) and the vehicles driving on it. Pure functions on typed arrays.
 *
 * The geometry rests on one fact of the pinhole camera: every line along the road meets the
 * others at the vanishing point, and a point on such a line at road distance Z appears at an
 * image distance s = k / Z from it. Vehicle tracks give the vanishing point, bright stripes
 * through it give the lane lines, and the regular dashes of one line give k.
 */

/** Line through two points in homogeneous coordinates, scaled so that a² + b² = 1. */
function lineOf(x0, y0, x1, y1) {
  const a = y0 - y1, b = x1 - x0, c = x0 * y1 - x1 * y0, n = Math.hypot(a, b);
  return n > 1e-9 ? [a / n, b / n, c / n] : null;
}

/**
 * The point that most track segments point at (RANSAC over pairs, then least squares).
 * @param segments  [{x0, y0, x1, y1}] in pixels, one per vehicle track (first and last base point)
 * @returns {{x, y, inliers}} or null: fewer than 6 usable segments, no finite meeting point,
 *          or under half of the segments within `tolerance` px of it
 */
export function vanishingPoint(segments, { iterations = 200, tolerance = 3, rnd = Math.random } = {}) {
  const lines = segments.map((s) => lineOf(s.x0, s.y0, s.x1, s.y1)).filter(Boolean);
  if (lines.length < 6) return null;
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
  if (!best || best.n < lines.length / 2) return null;
  // least squares on the inliers: minimise the sum of (a x + b y + c)²
  const ins = near(best.x, best.y);
  let saa = 0, sab = 0, sbb = 0, sac = 0, sbc = 0;
  for (const [a, b, c] of ins) { saa += a * a; sab += a * b; sbb += b * b; sac += a * c; sbc += b * c; }
  const det = saa * sbb - sab * sab;
  if (Math.abs(det) < 1e-9) return null;
  const x = (-sac * sbb + sbc * sab) / det, y = (-sbc * saa + sac * sab) / det;
  return { x, y, inliers: near(x, y).length };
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
 * Lane lines: rays from the vanishing point along which the ridge response is strong.
 * Each ray is named by the column where it meets the bottom row.
 * @returns [{x, strength, dashed, profile, s0}] sorted by x. profile holds the ridge
 *          response along the ray at 1 px steps of image distance from the vanishing point,
 *          starting at distance s0; dashed when the stripe is on for a minority of its length.
 */
export function laneRays(ridge, w, h, vp, { region = [-0.25 * w, 1.25 * w], minStrength = 6, minSeparation = 6 } = {}) {
  // the profile reaches far up the road (dash spacing needs it); the strength that decides
  // what is a line uses only the nearer rows, where neighbouring lines (a double line) are apart
  const yb = h - 1, yTop = Math.max(0, Math.ceil(vp.y + 0.15 * (yb - vp.y))), yNear = Math.max(yTop, Math.ceil(vp.y + 0.45 * (yb - vp.y)));
  const sample = (x, y) => {
    if (x < 0 || x > w - 1.001) return NaN;
    const i = x | 0, f = x - i, k = y * w + i;
    return ridge[k] * (1 - f) + ridge[k + 1] * f;
  };
  const along = (xb) => {
    let sum = 0, n = 0;
    for (let y = yNear; y <= yb; y++) {
      const v = sample(vp.x + ((xb - vp.x) * (y - vp.y)) / (yb - vp.y), y);
      if (v === v) { sum += v; n++; }
    }
    return n >= 0.3 * (yb - yNear + 1) ? sum / n : 0;
  };
  const step = 0.5, xs = [], st = [];
  for (let xb = region[0]; xb <= region[1]; xb += step) { xs.push(xb); st.push(along(xb)); }
  const top = Math.max(0, ...st), floor = Math.max(minStrength, 0.08 * top), win = Math.round(minSeparation / step);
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
