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
