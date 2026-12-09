/**
 * CPU half of the traffic pipeline. Everything here is plain functions on typed arrays,
 * so it runs in the browser and in Node tests alike.
 *
 *   mask (from the GPU) ──► connected components ──► tracker ──► calibration: distance, speed, lane
 *                                                        │
 *                               vehicle crop ──► plate reader: locate → segment → recognise
 */

/* ================================================================ blobs */

/**
 * Connected components (4-connected) of a binary mask.
 * @param mask  Uint8Array, non-zero = foreground, row 0 at the top
 * @returns     [{ x0, y0, x1, y1, area }] with inclusive bounds
 */
export function components(mask, w, h, minArea = 1) {
  const label = new Int32Array(w * h);
  const stack = new Int32Array(w * h);
  const out = [];
  let next = 0;
  for (let start = 0; start < w * h; start++) {
    if (!mask[start] || label[start]) continue;
    next++;
    let sp = 0, area = 0, x0 = w, y0 = h, x1 = 0, y1 = 0;
    stack[sp++] = start;
    label[start] = next;
    while (sp) {
      const p = stack[--sp], x = p % w, y = (p / w) | 0;
      area++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > 0 && mask[p - 1] && !label[p - 1]) { label[p - 1] = next; stack[sp++] = p - 1; }
      if (x < w - 1 && mask[p + 1] && !label[p + 1]) { label[p + 1] = next; stack[sp++] = p + 1; }
      if (y > 0 && mask[p - w] && !label[p - w]) { label[p - w] = next; stack[sp++] = p - w; }
      if (y < h - 1 && mask[p + w] && !label[p + w]) { label[p + w] = next; stack[sp++] = p + w; }
    }
    if (area >= minArea) out.push({ x0, y0, x1, y1, area });
  }
  return out;
}

export function iou(a, b) {
  const ix = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) + 1);
  const iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) + 1);
  const inter = ix * iy;
  const area = (r) => (r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1);
  return inter / (area(a) + area(b) - inter || 1);
}

/**
 * Keeps the blobs that can be one vehicle on the measured road. Its base (bottom row, where it
 * touches the road) is mapped to metres: the base centre must stand inside `z` (along the road)
 * and `x` (across it), and the base must be `minWidth` to `maxWidth` wide. A narrower blob is a
 * lit lane marking or a fragment. A blob more than `maxAspect` times taller than wide is
 * several vehicles in one lane, one behind the other. A wider blob is two or more
 * vehicles merged, typically side by side or joined by headlight glare at night, and its box
 * would give a wrong position and speed, so it is dropped rather than tracked.
 * @param toRoad  (cameraX, cameraY) → [X, Z] in metres
 * @param scale   mask pixels → camera pixels
 */
export function roadBlobs(blobs, toRoad, scale, { minWidth = 0, maxWidth, maxAspect = Infinity, z: [z0, z1], x: [xa, xb] }) {
  return blobs.filter((b) => {
    if (b.y1 - b.y0 + 1 > maxAspect * (b.x1 - b.x0 + 1)) return false; // a column of vehicles, one behind the other
    const bottom = (b.y1 + 1) * scale;
    const [X, Z] = toRoad(((b.x0 + b.x1 + 1) / 2) * scale, bottom);
    if (!(Z >= z0 && Z <= z1 && X >= xa && X <= xb)) return false;
    const [left] = toRoad(b.x0 * scale, bottom), [right] = toRoad((b.x1 + 1) * scale, bottom);
    const width = Math.abs(right - left);
    return width >= minWidth && width <= maxWidth;
  });
}

/**
 * Splits blobs taller than `maxAspect` times their width: vehicles one behind the other, joined
 * by a bumper-to-bumper overlap or a streak of reflected light. The cut goes through the row of
 * the blob's middle half with the fewest foreground pixels, and each part is trimmed of the thin
 * rows (the joining streak) at its ends. Parts are split again while still too tall.
 * @param mask  the binary mask the blobs came from, `w` pixels wide
 */
export function splitTall(blobs, mask, w, maxAspect, depth = 3) {
  const out = [];
  for (const b of blobs) {
    const bw = b.x1 - b.x0 + 1, bh = b.y1 - b.y0 + 1;
    if (depth <= 0 || bh <= maxAspect * bw || bh < 6) { out.push(b); continue; }
    const rows = [];
    for (let y = b.y0; y <= b.y1; y++) {
      let n = 0;
      for (let x = b.x0; x <= b.x1; x++) n += mask[y * w + x] ? 1 : 0;
      rows.push(n);
    }
    const lo = Math.floor(bh / 4), hi = bh - 1 - Math.floor(bh / 4);
    let cut = lo;
    for (let i = lo; i <= hi; i++) if (rows[i] < rows[cut]) cut = i;
    const thin = Math.max(rows[cut], 0.25 * Math.max(...rows));
    const part = (from, to) => {
      while (from <= to && rows[from] <= thin) from++;
      while (to >= from && rows[to] <= thin) to--;
      if (from > to) return null;
      let x0 = b.x1, x1 = b.x0, area = 0;
      for (let i = from; i <= to; i++) for (let x = b.x0; x <= b.x1; x++) {
        if (!mask[(b.y0 + i) * w + x]) continue;
        area++; if (x < x0) x0 = x; if (x > x1) x1 = x;
      }
      return { x0, y0: b.y0 + from, x1, y1: b.y0 + to, area };
    };
    const parts = [part(0, cut - 1), part(cut + 1, bh - 1)].filter(Boolean);
    out.push(...(parts.length ? splitTall(parts, mask, w, maxAspect, depth - 1) : [b]));
  }
  return out;
}

/**
 * True for a track that has stayed in place (within 1 m) for its last 10 or more samples and
 * never moved since it appeared: a patch of light or a leftover in the background, not traffic.
 * A vehicle that drove and then stopped is still a vehicle.
 * @param s  analyzer state: { samples: [{ t, z }], firstZ, z }
 */
export function stationary(s) {
  if (!s || s.samples.length < 10) return false;
  const zs = s.samples.map((p) => p.z);
  return Math.max(...zs) - Math.min(...zs) < 1 && Math.abs(s.z - s.firstZ) < 1.5;
}

/* ================================================================ tracking */

/**
 * Greedy IoU tracker: each frame, pairs of (track, blob) are matched best-overlap-first.
 * Unmatched blobs start tracks; tracks unseen for `maxMissed` frames end.
 *
 * With `predict`, each track also keeps the velocity of its box edges (pixels per second), and a
 * blob is matched against where the track should be now rather than where it was last seen. This
 * is for detections that come only a few times a second (a neural network on a slow device): a
 * near, fast car then moves further than its own size between detections, and its boxes no longer
 * overlap. Pairs that do not overlap may still match when their centres are close, scaled by the
 * box size (wider for a track whose velocity is not known yet); overlapping pairs always go first.
 */
export function createTracker({ minIou = 0.15, maxMissed = 6, firstId = 1, predict = false, horizon = 2 } = {}) {
  const tracks = [];
  let nextId = firstId;
  const EDGES = ["x0", "y0", "x1", "y1"];
  function predictBox(tr, t) {
    if (!tr.vel) return tr.box;
    const dt = Math.min(horizon, Math.max(0, t - tr.lastSeen)), p = {};
    for (const e of EDGES) p[e] = tr.box[e] + tr.vel[e] * dt;
    return p;
  }
  const centre = (b) => [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2];
  const size = (b) => Math.max(b.x1 - b.x0 + 1, b.y1 - b.y0 + 1);
  function score(tr, b, t) {
    const p = predict ? predictBox(tr, t) : tr.box, o = iou(p, b);
    if (o >= minIou || !predict) return o;
    const [px, py] = centre(p), [bx, by] = centre(b);
    const gate = (tr.vel ? 1 : 3) * Math.max(size(p), size(b));
    const d = Math.hypot(px - bx, py - by);
    return d < gate ? minIou * 0.99 * (1 - d / gate) : 0; // below any overlapping pair
  }
  return {
    tracks,
    predictBox,
    update(blobs, t) {
      const pairs = [];
      tracks.forEach((tr, i) => blobs.forEach((b, j) => {
        const o = score(tr, b, t);
        if (o >= minIou || (predict && o > 0)) pairs.push([o, i, j]);
      }));
      pairs.sort((a, b) => b[0] - a[0]);
      const usedT = new Set(), usedB = new Set();
      for (const [, i, j] of pairs) {
        if (usedT.has(i) || usedB.has(j)) continue;
        usedT.add(i); usedB.add(j);
        const tr = tracks[i], b = blobs[j], dt = t - tr.lastSeen;
        if (predict && dt > 0) {
          const v = {};
          for (const e of EDGES) v[e] = (b[e] - tr.box[e]) / dt;
          if (tr.vel) for (const e of EDGES) v[e] = 0.5 * v[e] + 0.5 * tr.vel[e];
          tr.vel = v;
        }
        tr.box = b; tr.missed = 0; tr.age++; tr.lastSeen = t;
      }
      tracks.forEach((tr, i) => { if (!usedT.has(i)) tr.missed++; });
      blobs.forEach((b, j) => {
        if (!usedB.has(j)) tracks.push({ id: nextId++, box: b, missed: 0, age: 1, firstSeen: t, lastSeen: t });
      });
      const ended = [];
      for (let i = tracks.length - 1; i >= 0; i--) if (tracks[i].missed > maxMissed) ended.push(...tracks.splice(i, 1));
      return { tracks, ended };
    },
  };
}

/* ================================================================ speed & lane */

/** RMS distance of the samples from their least-squares line: small for one steadily moving vehicle. */
export function fitResidual(samples) {
  const n = samples.length;
  if (n < 3) return Infinity;
  const v = fitSpeed(samples);
  const mt = samples.reduce((a, s) => a + s.t, 0) / n, mz = samples.reduce((a, s) => a + s.z, 0) / n;
  return Math.sqrt(samples.reduce((a, s) => a + (s.z - (mz + v * (s.t - mt))) ** 2, 0) / n);
}

/** Least-squares slope of z over t: the speed, robust to per-frame jitter. */
export function fitSpeed(samples) {
  const n = samples.length;
  if (n < 3) return null;
  let st = 0, sz = 0;
  for (const s of samples) { st += s.t; sz += s.z; }
  const mt = st / n, mz = sz / n;
  let num = 0, den = 0;
  for (const s of samples) { num += (s.t - mt) * (s.z - mz); den += (s.t - mt) ** 2; }
  return den > 0 ? num / den : null;
}

/* ================================================================ calibration */

/**
 * Homography from 4 point pairs (image → road plane), by solving the 8×8 linear system
 * with Gaussian elimination. Returns the 3×3 matrix as 9 numbers, row-major, H[8] = 1.
 * This is how a fixed roadside camera is calibrated: mark 4 points on the road whose
 * real positions are known (lane width, dash spacing), and every pixel maps to metres.
 */
export function homography(src, dst) {
  const A = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }
  for (let c = 0; c < 8; c++) {
    let piv = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    if (Math.abs(A[piv][c]) < 1e-12) return null; // three points on a line
    [A[c], A[piv]] = [A[piv], A[c]];
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const k = A[r][c] / A[c][c];
      for (let j = c; j < 9; j++) A[r][j] -= k * A[c][j];
    }
  }
  return [...A.map((row, i) => row[8] / row[i]), 1];
}

export function applyHomography(H, x, y) {
  const w = H[6] * x + H[7] * y + H[8];
  return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
}

/**
 * Adds traffic meaning to tracks: distance along the road, live speed, measured speed
 * through the zone, and double-line crossings.
 *
 * Calibration is either a pinhole model (groundZ: screen row → distance, groundX:
 * (column, distance) → lateral offset) or any mapping toRoad(x, y) → [X, Z] in metres,
 * e.g. a homography. Vehicles may drive away from the camera or towards it.
 *
 * @param scale        mask pixels → camera pixels
 * @param doubleLineX  lateral position of a no-crossing line, or null for none
 * @param minSamples   zone samples needed for a measurement (fewer when detections are sparse)
 * @param maxResidual  a zone measurement is rejected when its samples stray further than this
 *                     (metres, RMS) from a straight line: the track jumped between objects
 */
export function createAnalyzer({ groundZ, groundX, toRoad, zone, doubleLineX = null, frameH, frameW = Infinity, scale = 1, edge = 2, maxResidual = 1.0, minSamples = 5 }) {
  const road = toRoad || ((x, y) => { const z = groundZ(y); return [groundX(x, z), z]; });
  const state = new Map(); // track id → analysis
  const inZone = (z) => z >= zone.start && z <= zone.end;

  function update(tracks, t) {
    const events = [];
    for (const tr of tracks) {
      let s = state.get(tr.id);
      if (!s) state.set(tr.id, (s = { samples: [], zoneSamples: [], speed: null, measured: null, crossed: false, stable: null, runSide: 0, run: 0, runZ: null, firstZ: null }));
      if (tr.missed) continue;
      const b = tr.box;
      const bottom = (b.y1 + 1) * scale, cx = ((b.x0 + b.x1 + 1) / 2) * scale;
      const touchingEdge = bottom >= frameH - edge * scale || b.y0 <= 1 || b.x0 <= 1 || (b.x1 + 1) * scale >= frameW - edge * scale;
      if (touchingEdge) continue; // partial vehicle: its box does not reach the road contact point
      const [x, z] = road(cx, bottom);
      if (!Number.isFinite(z)) continue;
      s.z = z; s.x = x;
      s.samples.push({ t, z });
      if (s.samples.length > 20) s.samples.shift();
      const v = fitSpeed(s.samples);
      s.speed = v == null ? null : Math.abs(v);

      if (s.firstZ == null) s.firstZ = z;

      // speed: fit all samples inside the measurement zone, report once the vehicle has left it
      if (inZone(z)) s.zoneSamples.push({ t, z });
      else if (s.measured == null && s.zoneSamples.length >= minSamples) {
        const zs = s.zoneSamples.map((p) => p.z);
        const span = Math.max(...zs) - Math.min(...zs);
        if (span >= 0.6 * (zone.end - zone.start)) {
          events.push({ type: "pass", id: tr.id, t }); // one vehicle through the zone: traffic volume
          s.residual = fitResidual(s.zoneSamples);
          if (s.residual <= maxResidual) {
            s.measured = Math.abs(fitSpeed(s.zoneSamples));
            events.push({ type: "speed", id: tr.id, speed: s.measured, t });
          } else s.measured = NaN; // rejected: never report this track
        }
      }

      // lane: which side of the double line. A side counts once 5 samples in a row agree
      // (clear of the line by 25 cm), so box jitter cannot fake a crossing.
      if (doubleLineX != null && z >= zone.start - 5 && z <= zone.end + 40) {
        const d = x - doubleLineX;
        if (Math.abs(d) > 0.25) {
          const side = Math.sign(d);
          if (side === s.runSide) s.run++;
          else { s.runSide = side; s.run = 1; s.runZ = z; }
          if (s.run === 5) {
            if (s.stable != null && s.stable !== side && !s.crossed && s.runZ <= zone.end + 15) {
              s.crossed = true;
              events.push({ type: "lane", id: tr.id, t, z: s.runZ });
            }
            s.stable = side;
          }
        }
      }
    }
    return events;
  }

  return { update, get: (id) => state.get(id), forget: (id) => state.delete(id) };
}

/* ================================================================ plate reading */

export function toGray(rgba, w, h) {
  const g = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) g[i] = rgba[i * 4] * 0.2126 + rgba[i * 4 + 1] * 0.7152 + rgba[i * 4 + 2] * 0.0722;
  return g;
}

/** Otsu's threshold: maximises the variance between the dark and light classes. */
export function otsu(values) {
  const hist = new Float64Array(256);
  for (const v of values) hist[Math.max(0, Math.min(255, v | 0))]++;
  const n = values.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, thr = 128;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = n - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > best) { best = between; thr = i; }
  }
  return thr + 0.5;
}

/**
 * Step 1, localisation: plates are where vertical edges (character strokes) are densest.
 * Scans the vehicle's lower part with a window of the expected plate size, which comes from
 * the vehicle's width (plates have a standard size).
 * @returns {x0, y0, x1, y1} in crop pixels, or null
 */
export function locatePlate(gray, w, h) {
  const plateW = Math.round(w * 0.36), plateH = Math.round(plateW * 0.5);
  if (plateW < 24) return null;
  // |∂I/∂x| above a fixed contrast
  const edge = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = gray[i - w + 1] + 2 * gray[i + 1] + gray[i + w + 1] - gray[i - w - 1] - 2 * gray[i - 1] - gray[i + w - 1];
      edge[i] = Math.abs(gx) > 160 ? 1 : 0;
    }
  // integral image → any window sum in O(1)
  const I = new Int32Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) { row += edge[y * w + x]; I[(y + 1) * (w + 1) + x + 1] = I[y * (w + 1) + x + 1] + row; }
  }
  const sum = (x0, y0, x1, y1) => I[y1 * (w + 1) + x1] - I[y0 * (w + 1) + x1] - I[y1 * (w + 1) + x0] + I[y0 * (w + 1) + x0];
  let best = 0, at = null;
  const yStart = Math.floor(h * 0.45), xFrom = Math.floor(w * 0.15), xTo = Math.ceil(w * 0.85) - plateW;
  for (let y = yStart; y + plateH <= h; y++)
    for (let x = xFrom; x <= xTo; x++) {
      const s = sum(x, y, x + plateW, y + plateH);
      if (s > best) { best = s; at = { x0: x, y0: y, x1: x + plateW - 1, y1: y + plateH - 1 }; }
    }
  return best >= plateW * 0.5 ? at : null;
}

/**
 * Step 2, segmentation: dark blobs of character size, then the best horizontal row of them.
 * @returns [{x0,y0,x1,y1}] sorted left to right, plus the binary image used
 */
export function segmentCharacters(gray, w, h, plate) {
  const px0 = Math.max(0, plate.x0 - 4), py0 = Math.max(0, plate.y0 - 4);
  const px1 = Math.min(w - 1, plate.x1 + 4), py1 = Math.min(h - 1, plate.y1 + 4);
  const pw = px1 - px0 + 1, ph = py1 - py0 + 1;
  const region = new Float32Array(pw * ph);
  for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) region[y * pw + x] = gray[(py0 + y) * w + px0 + x];
  const thr = otsu(region);
  const ink = new Uint8Array(pw * ph);
  for (let i = 0; i < ink.length; i++) ink[i] = region[i] < thr ? 1 : 0;

  const expectH = (plate.y1 - plate.y0 + 1) * 0.5; // characters fill about half the plate height
  const blobs = components(ink, pw, ph, 4).filter((b) => {
    const bh = b.y1 - b.y0 + 1, bw = b.x1 - b.x0 + 1;
    return bh >= expectH * 0.6 && bh <= expectH * 1.6 && bw <= bh * 1.1 && bw >= 1;
  });

  // keep the largest set of blobs that share a baseline and a height (a row of characters)
  let row = [];
  for (const a of blobs) {
    const ah = a.y1 - a.y0 + 1;
    const group = blobs.filter((b) => Math.abs((b.y0 + b.y1) / 2 - (a.y0 + a.y1) / 2) < ah * 0.3 && Math.abs(b.y1 - b.y0 + 1 - ah) < ah * 0.3);
    if (group.length > row.length) row = group;
  }
  row.sort((a, b) => a.x0 - b.x0);
  return { chars: row, ink, w: pw, h: ph, offset: [px0, py0] };
}

/** Resamples a box of a binary image to a fixed grid (fraction of ink per cell). */
export function normalizeGlyph(ink, w, box, GW = 12, GH = 20) {
  const out = new Float32Array(GW * GH);
  const bw = box.x1 - box.x0 + 1, bh = box.y1 - box.y0 + 1;
  for (let gy = 0; gy < GH; gy++)
    for (let gx = 0; gx < GW; gx++) {
      const sx0 = box.x0 + (gx * bw) / GW, sx1 = box.x0 + ((gx + 1) * bw) / GW;
      const sy0 = box.y0 + (gy * bh) / GH, sy1 = box.y0 + ((gy + 1) * bh) / GH;
      let s = 0, n = 0;
      for (let y = Math.floor(sy0); y < Math.ceil(sy1); y++)
        for (let x = Math.floor(sx0); x < Math.ceil(sx1); x++) { s += ink[y * w + x]; n++; }
      out[gy * GW + gx] = n ? s / n : 0;
    }
  return out;
}

/** Normalised cross-correlation of two equal-length vectors, −1..1. */
export function ncc(a, b) {
  let ma = 0, mb = 0;
  for (let i = 0; i < a.length; i++) { ma += a[i]; mb += b[i]; }
  ma /= a.length; mb /= b.length;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] - ma, y = b[i] - mb;
    num += x * y; da += x * x; db += y * y;
  }
  return da && db ? num / Math.sqrt(da * db) : 0;
}

export const DIGITS = "0123456789";
export const LETTERS = "ABCDEFGHJKLMNPRSTUVWXYZ";
/** Plate syntax: digit, 3 letters, 3 digits. Restricting each position removes 0/O, 1/I, 8/B, 5/S confusions. */
export const PLATE_PATTERN = [DIGITS.slice(1), LETTERS, LETTERS, LETTERS, DIGITS, DIGITS, DIGITS];

/**
 * Step 3, recognition: template matching against glyphs rendered in the plate font,
 * constrained by the plate syntax when exactly 7 characters were found.
 * @param templates  Map char → normalized glyph (see normalizeGlyph)
 */
export function recognize(glyphs, templates) {
  const usePattern = glyphs.length === PLATE_PATTERN.length;
  let text = "", conf = 1;
  glyphs.forEach((g, i) => {
    const allowed = usePattern ? PLATE_PATTERN[i] : [...templates.keys()].join("");
    let best = -2, ch = "?";
    for (const c of allowed) {
      const tpl = templates.get(c);
      if (!tpl) continue;
      const s = ncc(g, tpl);
      if (s > best) { best = s; ch = c; }
    }
    text += ch;
    conf = Math.min(conf, best);
  });
  return { text, confidence: glyphs.length ? conf : 0 };
}

/** The full reader on an RGBA crop of one vehicle. */
export function readPlate(rgba, w, h, templates) {
  const gray = toGray(rgba, w, h);
  const plate = locatePlate(gray, w, h);
  if (!plate) return null;
  const seg = segmentCharacters(gray, w, h, plate);
  if (seg.chars.length < 5) return { plate, chars: seg.chars, text: "", confidence: 0 };
  const glyphs = seg.chars.map((c) => normalizeGlyph(seg.ink, seg.w, c));
  const { text, confidence } = recognize(glyphs, templates);
  const [ox, oy] = seg.offset;
  const chars = seg.chars.map((c) => ({ x0: c.x0 + ox, y0: c.y0 + oy, x1: c.x1 + ox, y1: c.y1 + oy }));
  return { plate, chars, text, confidence };
}
