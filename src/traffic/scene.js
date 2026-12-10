/**
 * A procedural highway seen from an overhead gantry camera, for the traffic demo.
 *
 * The picture is drawn with a real pinhole camera model (focal length, mounting height,
 * horizon), so the detector can recover distances and speeds by inverting the same model,
 * exactly as a calibrated roadside camera does.
 *
 * The simulation also keeps ground truth (true plate, true speed, whether a car really
 * crossed the double line). The detector never reads it. It is only used to score the
 * detector's answers in the UI and in tests.
 */

/* ---------------------------------------------------------------- camera */

/** Calibration of the virtual camera: pixels, metres. */
export const CAMERA = { W: 1280, H: 720, f: 1500, h: 5, cx: 640, y0: -60 };

/** Ground-plane point (X lateral, Z forward, Y up) → screen pixel. */
export function project(X, Z, Y = 0, cam = CAMERA) {
  return [cam.cx + (cam.f * X) / Z, cam.y0 + (cam.f * (cam.h - Y)) / Z];
}
/** Screen row of a point on the road → distance from the camera (inverse of project). */
export function groundZ(y, cam = CAMERA) {
  return (cam.f * cam.h) / (y - cam.y0);
}
/** Screen column at distance Z → lateral offset in metres. */
export function groundX(x, Z, cam = CAMERA) {
  return ((x - cam.cx) * Z) / cam.f;
}

/* ---------------------------------------------------------------- road layout */

export const LANE_W = 3.7;
export const LANES = [-LANE_W, 0, LANE_W]; // lane centres; lane 0 is the carpool lane
export const DOUBLE_LINE_X = -LANE_W / 2; // double solid line: crossing it is a violation
export const DASH_CYCLE = 12; // a 3 m dash every 12 m on the dashed lane line
export const ZONE = { start: 20, end: 60 }; // speed-measurement zone, metres from the camera
const EDGE = LANE_W * 1.5;
const NEAR = 6, FAR = 140;

const PLATE_LETTERS = "ABCDEFGHJKLMNPRSTUVWXYZ"; // no I, O, Q, as on real plates
export const PLATE_FONT = (px) => `700 ${px}px "JetBrains Mono", ui-monospace, Menlo, monospace`;

/** Plate in a common US layout: digit, 3 letters, 3 digits, e.g. 8KZM417. */
export function randomPlate(rnd = Math.random) {
  const d = () => String(Math.floor(rnd() * 10));
  const l = () => PLATE_LETTERS[Math.floor(rnd() * PLATE_LETTERS.length)];
  return String(1 + Math.floor(rnd() * 9)) + l() + l() + l() + d() + d() + d();
}

export const MPH = 0.44704; // m/s

/* ---------------------------------------------------------------- simulation */

export function createHighway({ seed = 1 } = {}) {
  let s = seed >>> 0 || 1;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-9)) * Math.cos(2 * Math.PI * rnd());

  const { W, H } = CAMERA;
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const background = drawBackground(rnd);

  const COLORS = ["#d8dde6", "#1f2430", "#9aa3b2", "#b3202a", "#1d4f91", "#f2f2f0", "#5d6573", "#6b7d5c", "#c9a227", "#5b2a86"];
  const cars = [];
  let nextId = 1, spawnIn = 0.5, time = 0;

  function spawn() {
    const lane = Math.floor(rnd() * 3);
    const last = cars.filter((c) => c.lane === lane).reduce((m, c) => Math.min(m, c.Z), Infinity);
    if (last < NEAR + 32) return false; // keep a safe gap; try again shortly
    const speeder = rnd() < 0.2;
    const mph = speeder ? 72 + rnd() * 18 : 58 + gauss() * 4;
    const tall = rnd() < 0.3;
    cars.push({
      id: nextId++,
      lane,
      X: LANES[lane],
      Z: NEAR,
      v: Math.max(45, mph) * MPH,
      w: tall ? 1.95 : 1.8,
      hgt: tall ? 1.75 : 1.42,
      color: COLORS[Math.floor(rnd() * COLORS.length)],
      plate: randomPlate(rnd),
      change: null,
      crossedDouble: false,
      willChange: rnd() < 0.35,
    });
    return true;
  }

  function step(dt) {
    time += dt;
    if ((spawnIn -= dt) <= 0) spawnIn = spawn() ? 0.9 + rnd() * 1.6 : 0.2;

    for (const c of cars) {
      // keep distance to the car ahead in the same lane
      const ahead = cars.filter((o) => o !== c && Math.abs(o.X - c.X) < 2 && o.Z > c.Z).sort((a, b) => a.Z - b.Z)[0];
      if (ahead && ahead.Z - c.Z < 30 && ahead.v < c.v) c.v += (ahead.v - c.v) * Math.min(1, dt * 2);

      // occasionally change lanes inside the zone; some cars cross the double line
      if (c.willChange && !c.change && c.Z > 16 && c.Z < 30) {
        const options = c.lane === 1 ? [0, 2] : [1];
        const to = options[Math.floor(rnd() * options.length)];
        const clear = !cars.some((o) => o !== c && Math.abs(o.X - LANES[to]) < 2.5 && Math.abs(o.Z - c.Z) < 28);
        if (clear) c.change = { from: c.X, to, t: 0 };
        c.willChange = false;
      }
      if (c.change) {
        c.change.t = Math.min(1, c.change.t + dt / 2.2);
        const k = c.change.t * c.change.t * (3 - 2 * c.change.t);
        const before = c.X;
        c.X = c.change.from + (LANES[c.change.to] - c.change.from) * k;
        if (Math.sign(before - DOUBLE_LINE_X) !== Math.sign(c.X - DOUBLE_LINE_X) && c.Z >= ZONE.start - 5 && c.Z <= ZONE.end + 15) c.crossedDouble = true;
        if (c.change.t >= 1) { c.lane = c.change.to; c.change = null; }
      }
      c.Z += c.v * dt;
    }
    for (let i = cars.length - 1; i >= 0; i--) if (cars[i].Z > FAR) cars.splice(i, 1);
  }

  /** Screen-space box of a car's body (for ground truth). */
  function boxOf(c) {
    const [l, b] = project(c.X - c.w / 2, c.Z, 0);
    const [r, t] = project(c.X + c.w / 2, c.Z, c.hgt);
    return { x0: l, y0: t, x1: r, y1: b };
  }

  function draw() {
    ctx.drawImage(background, 0, 0);
    // far to near, so nearer cars cover farther ones
    for (const c of [...cars].sort((a, b) => b.Z - a.Z)) drawCar(ctx, c, boxOf(c));
  }

  /** Advances the simulation (fixed sub-steps for stable physics) and redraws. */
  function tick(dt) {
    const n = Math.max(1, Math.ceil(dt / 0.02));
    for (let i = 0; i < n; i++) step(Math.min(dt / n, 0.05));
    draw();
  }

  draw();
  return {
    kind: "traffic", el: canvas, width: W, height: H, live: true, mirror: false,
    ctx, cars, boxOf,
    tick: (() => { let last = null; return (t) => { const dt = last == null ? 1 / 60 : Math.min(0.1, t - last); last = t; tick(dt); }; })(),
    advance: tick, // fixed-step use (tests)
    time: () => time,
    stop() {},
  };
}

/* ---------------------------------------------------------------- drawing */

function drawBackground(rnd) {
  const { W, H } = CAMERA;
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const x = c.getContext("2d");

  // verge
  x.fillStyle = "#4b5a3a"; x.fillRect(0, 0, W, H);
  for (let i = 0; i < 9000; i++) {
    x.fillStyle = `rgba(${30 + rnd() * 40},${50 + rnd() * 40},${20 + rnd() * 20},.35)`;
    x.fillRect(rnd() * W, rnd() * H, 2, 2);
  }
  const quad = (xl, xr, z0, z1, fill) => {
    const a = project(xl, z0), b = project(xr, z0), cc = project(xr, z1), d = project(xl, z1);
    x.fillStyle = fill; x.beginPath(); x.moveTo(...a); x.lineTo(...b); x.lineTo(...cc); x.lineTo(...d); x.fill();
  };
  // shoulders and asphalt
  quad(-EDGE - 2.5, EDGE + 2.5, 4, 400, "#6f6c66");
  quad(-EDGE, EDGE, 4, 400, "#3b3d42");
  for (let i = 0; i < 14000; i++) {
    const g = 50 + rnd() * 30;
    x.fillStyle = `rgba(${g},${g},${g + 4},.25)`;
    const Z = 5 + Math.pow(rnd(), 2) * 300, X = (rnd() * 2 - 1) * EDGE;
    const [px, py] = project(X, Z);
    if (py > 0 && py < H) x.fillRect(px, py, 1.5, 1.5);
  }
  // markings
  const solid = (X, width, color) => quad(X - width / 2, X + width / 2, 4, 400, color);
  solid(-EDGE + 0.15, 0.15, "#e9e6dc");
  solid(EDGE - 0.15, 0.15, "#e9e6dc");
  solid(DOUBLE_LINE_X - 0.12, 0.12, "#e7c349"); // double solid line (carpool lane)
  solid(DOUBLE_LINE_X + 0.12, 0.12, "#e7c349");
  for (let z = 4; z < 400; z += DASH_CYCLE) quad(LANE_W / 2 - 0.075, LANE_W / 2 + 0.075, z, z + 3, "#e9e6dc"); // dashed
  // carpool diamonds
  for (const z of [26, 70, 140]) {
    const p = [[0, z - 2], [0.5, z], [0, z + 2], [-0.5, z]].map(([dx, dz]) => project(LANES[0] + dx, dz));
    x.strokeStyle = "#e9e6dc"; x.lineWidth = 3; x.beginPath(); x.moveTo(...p[0]); p.slice(1).forEach((q) => x.lineTo(...q)); x.closePath(); x.stroke();
  }
  // speed zone marks on the shoulders
  for (const z of [ZONE.start, ZONE.end]) {
    quad(-EDGE - 2.3, -EDGE - 0.3, z - 0.25, z + 0.25, "#f2f2f2");
    quad(EDGE + 0.3, EDGE + 2.3, z - 0.25, z + 0.25, "#f2f2f2");
  }
  return c;
}

function drawCar(x, c, b) {
  const w = b.x1 - b.x0, h = b.y1 - b.y0;
  if (b.y0 > CAMERA.H || b.y1 < 0) return;
  const r = Math.min(w, h) * 0.12;
  // wheels (visible under the bumper, touching the road)
  x.fillStyle = "#111";
  x.fillRect(b.x0 + w * 0.04, b.y1 - h * 0.14, w * 0.17, h * 0.14);
  x.fillRect(b.x1 - w * 0.21, b.y1 - h * 0.14, w * 0.17, h * 0.14);
  // body
  x.fillStyle = c.color;
  roundRect(x, b.x0, b.y0 + h * 0.04, w, h * 0.86, r);
  x.fill();
  // roof highlight and rear window
  x.fillStyle = "rgba(255,255,255,.12)";
  roundRect(x, b.x0 + w * 0.1, b.y0, w * 0.8, h * 0.1, r * 0.6); x.fill();
  x.fillStyle = "#1b2430";
  roundRect(x, b.x0 + w * 0.13, b.y0 + h * 0.1, w * 0.74, h * 0.3, r * 0.5); x.fill();
  // tail lights
  x.fillStyle = "#e0262d";
  x.fillRect(b.x0 + w * 0.04, b.y0 + h * 0.46, w * 0.16, h * 0.1);
  x.fillRect(b.x1 - w * 0.2, b.y0 + h * 0.46, w * 0.16, h * 0.1);
  // bumper
  x.fillStyle = "rgba(0,0,0,.35)";
  x.fillRect(b.x0, b.y0 + h * 0.8, w, h * 0.1);
  // licence plate: 0.65 m × 0.33 m (stylised, larger than life so the demo camera can read it)
  const pw = w * (0.65 / c.w), ph = pw * 0.5;
  const px = (b.x0 + b.x1) / 2 - pw / 2, py = b.y1 - h * 0.14 - ph * 1.05;
  x.fillStyle = "#f7f7f2";
  x.fillRect(px, py, pw, ph);
  x.strokeStyle = "#1c2c5a"; x.lineWidth = Math.max(1, pw * 0.02);
  x.strokeRect(px + pw * 0.02, py + ph * 0.04, pw * 0.96, ph * 0.92);
  // small header text, like a state name: the reader has to ignore it
  x.fillStyle = "#b3202a";
  x.font = `700 ${Math.max(4, ph * 0.17)}px system-ui, sans-serif`;
  x.textAlign = "center"; x.textBaseline = "middle";
  x.fillText("HIGHWAY", px + pw / 2, py + ph * 0.17);
  // the plate number: fixed-pitch cells, like the embossed characters on a real plate
  x.fillStyle = "#1c2c5a";
  const fs = ph * 0.56, cell = (pw * 0.86) / c.plate.length;
  x.font = PLATE_FONT(fs);
  const sx = Math.min(1, (cell * 0.8) / x.measureText("W").width);
  for (let i = 0; i < c.plate.length; i++) {
    x.save();
    x.translate(px + pw * 0.07 + cell * (i + 0.5), py + ph * 0.6);
    x.scale(sx, 1);
    x.fillText(c.plate[i], 0, 0);
    x.restore();
  }
}

function roundRect(x, l, t, w, h, r) {
  x.beginPath();
  x.moveTo(l + r, t);
  x.arcTo(l + w, t, l + w, t + h, r);
  x.arcTo(l + w, t + h, l, t + h, r);
  x.arcTo(l, t + h, l, t, r);
  x.arcTo(l, t, l + w, t, r);
  x.closePath();
}
