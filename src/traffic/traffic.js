/**
 * Traffic camera page: simulated highway → GPU motion detection → tracking, speed,
 * lane and plate reading → overlay, violation log and scores.
 */
import { createHighway, CAMERA, project, groundZ, groundX, ZONE, DOUBLE_LINE_X, LANE_W, MPH, PLATE_FONT } from "./scene.js";
import { createDetector } from "./detector.js";
import { components, createTracker, createAnalyzer, iou, readPlate, normalizeGlyph, DIGITS, LETTERS } from "./vision.js";
import { T_STRINGS } from "./strings.js";
import { detectLang } from "../i18n.js";

const $ = (s) => document.querySelector(s);
const params = new URLSearchParams(location.search);
const state = {
  lang: detectLang(),
  view: 0,
  limitMph: 65,
  paused: false,
  overlay: true,
  seed: Number(params.get("seed")) || ((Math.random() * 1e9) | 0),
};

/* ---------------- language ---------------- */
const tr = (k) => T_STRINGS[state.lang][k] ?? T_STRINGS.en[k] ?? k;
function applyLang() {
  document.documentElement.lang = state.lang === "zh" ? "zh-CN" : "en";
  document.title = tr("title");
  document.querySelectorAll("[data-t]").forEach((el) => (el.textContent = tr(el.dataset.t)));
  document.querySelectorAll("#lang [data-l]").forEach((s) => s.classList.toggle("on", s.dataset.l === state.lang));
  $("#pause").textContent = tr(state.paused ? "resume" : "pause");
  showLimit();
  renderLog();
}
$("#lang").addEventListener("click", () => {
  state.lang = state.lang === "en" ? "zh" : "en";
  try { localStorage.setItem("lens-lang", state.lang); } catch {}
  applyLang();
});

/* ---------------- units ---------------- */
const metric = () => state.lang === "zh";
const fmtSpeed = (ms) => (metric() ? `${Math.round(ms * 3.6)} km/h` : `${Math.round(ms / MPH)} mph`);
function showLimit() {
  $("#limit-out").textContent = metric() ? `${Math.round(state.limitMph * 1.609344)} km/h` : `${state.limitMph} mph`;
}
$("#limit").addEventListener("input", (e) => { state.limitMph = Number(e.target.value); showLimit(); });

/* ---------------- plate font templates ---------------- */
function buildTemplates() {
  const c = document.createElement("canvas");
  c.width = 80; c.height = 100;
  const x = c.getContext("2d", { willReadFrequently: true });
  const map = new Map();
  for (const ch of DIGITS + LETTERS) {
    x.fillStyle = "#fff"; x.fillRect(0, 0, 80, 100);
    x.fillStyle = "#000"; x.font = PLATE_FONT(64);
    x.textAlign = "center"; x.textBaseline = "middle";
    x.fillText(ch, 40, 52);
    const d = x.getImageData(0, 0, 80, 100).data;
    const ink = new Uint8Array(80 * 100);
    for (let i = 0; i < ink.length; i++) ink[i] = d[i * 4] < 128 ? 1 : 0;
    // the glyph's main body: the tallest component (0 has a separate inner dot)
    const box = components(ink, 80, 100).sort((a, b) => (b.y1 - b.y0) - (a.y1 - a.y0))[0];
    map.set(ch, normalizeGlyph(ink, 80, box));
  }
  return map;
}

/* ---------------- setup ---------------- */
const canvas = $("#view"), overlay = $("#overlay"), octx = overlay.getContext("2d");
overlay.width = CAMERA.W; overlay.height = CAMERA.H;
const det = createDetector(canvas, CAMERA.W, CAMERA.H);
if (!det) {
  $("#error").textContent = tr("noWebgl");
  $("#error").hidden = false;
}

let scene, tracker, analyzer, templates, records, log, stats;
function newScene() {
  scene = createHighway({ seed: state.seed });
  tracker = createTracker();
  analyzer = createAnalyzer({ groundZ, groundX, zone: ZONE, doubleLineX: DOUBLE_LINE_X, frameH: CAMERA.H, scale: det.scale });
  records = new Map(); // track id → everything we know about the vehicle
  log = [];
  det.reset();
  renderLog();
}

/* ---------------- per-vehicle bookkeeping ---------------- */
function recordOf(id) {
  let r = records.get(id);
  if (!r) records.set(id, (r = { id, plate: null, plateConf: -1, plateDone: false, attempts: 0, carImg: null, plateImg: null, votes: new Map(), gtV: [], speed: null, crossed: false, violations: [] }));
  return r;
}
const toCam = (b) => ({ x0: b.x0 * det.scale, y0: b.y0 * det.scale, x1: (b.x1 + 1) * det.scale - 1, y1: (b.y1 + 1) * det.scale - 1 });

/** Ground truth for scoring only: which simulated car does this track overlap most? */
function vote(r, camBox) {
  let best = null, bestO = 0.3;
  for (const c of scene.cars) {
    const o = iou(camBox, scene.boxOf(c));
    if (o > bestO) { bestO = o; best = c; }
  }
  if (best) r.votes.set(best, (r.votes.get(best) || 0) + 1);
}
function truthOf(r) {
  let best = null, n = 0;
  for (const [c, k] of r.votes) if (k > n) { n = k; best = c; }
  return best;
}

function cropCanvas(src, b, scaleTo) {
  const w = Math.round(b.x1 - b.x0 + 1), h = Math.round(b.y1 - b.y0 + 1);
  const c = document.createElement("canvas");
  const k = scaleTo ? scaleTo / w : 1;
  c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
  const x = c.getContext("2d");
  x.imageSmoothingEnabled = !scaleTo || k < 1;
  x.drawImage(src, b.x0, b.y0, w, h, 0, 0, c.width, c.height);
  return c;
}

function tryPlate(r, box) {
  const x0 = Math.max(0, Math.floor(box.x0)), y0 = Math.max(0, Math.floor(box.y0));
  const x1 = Math.min(CAMERA.W - 1, Math.ceil(box.x1)), y1 = Math.min(CAMERA.H - 1, Math.ceil(box.y1));
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  if (w < 60 || h < 40) return;
  const img = scene.ctx.getImageData(x0, y0, w, h);
  const res = readPlate(img.data, w, h, templates);
  r.attempts++;
  if (res && res.text.length === 7 && res.confidence > r.plateConf) {
    r.plate = res.text;
    r.plateConf = res.confidence;
    r.carImg = cropCanvas(scene.el, { x0, y0, x1, y1 }, 112);
    const p = res.plate;
    r.plateImg = cropCanvas(scene.el, { x0: x0 + p.x0, y0: y0 + p.y0, x1: x0 + p.x1, y1: y0 + p.y1 }, 112);
  }
}

function addViolation(r, type, value) {
  if (r.violations.includes(type)) return;
  r.violations.push(type);
  log.unshift({ r, type, value, at: scene.time() });
  if (log.length > 40) log.pop();
  renderLog();
}

/* ---------------- main loop ---------------- */
let lastWall = null, fps = 0;
function frame(now) {
  requestAnimationFrame(frame);
  const wall = now / 1000;
  const dt = lastWall == null ? 1 / 60 : Math.min(1 / 30, wall - lastWall); // slow motion rather than skipped frames
  if (lastWall != null) fps = fps * 0.9 + (1 / Math.max(1e-3, wall - lastWall)) * 0.1;
  lastWall = wall;
  if (!state.paused) step(dt);
  det.present(state.view);
  drawOverlay();
}

function step(dt) {
  scene.advance(dt);
  const t = scene.time();
  const mask = det.process(scene.el);
  if (!det.ready) return;

  const minArea = 40;
  const blobs = components(mask, det.maskWidth, det.maskHeight, minArea);
  const { tracks, ended } = tracker.update(blobs, t);
  const events = analyzer.update(tracks, t);

  for (const tr of tracks) {
    if (tr.missed) continue;
    const r = recordOf(tr.id), s = analyzer.get(tr.id), cam = toCam(tr.box);
    vote(r, cam);
    const truth = truthOf(r);
    if (truth && s.z >= ZONE.start && s.z <= ZONE.end) r.gtV.push(truth.v);
    // read the plate while the vehicle is close; keep the most confident reading
    if (r.near == null && s.firstZ != null) r.near = s.firstZ < 20;
    if (!r.plateDone && s.z != null && s.samples.at(-1)?.t === t) {
      if (s.z < 30) tryPlate(r, cam);
      if (r.plateConf > 0.8 || s.z >= 30) r.plateDone = true;
    }
  }
  for (const e of events) {
    const r = recordOf(e.id);
    if (e.type === "speed") {
      r.speed = e.speed;
      if (e.speed > state.limitMph * MPH) addViolation(r, "speeding", e.speed);
    } else if (e.type === "lane") {
      r.crossed = true;
      addViolation(r, "crossing");
    }
  }
  for (const tr of ended) {
    const r = records.get(tr.id);
    if (r) r.truth = truthOf(r);
    analyzer.forget(tr.id);
  }
  updateStats();
}

/* ---------------- overlay ---------------- */
function drawOverlay() {
  octx.clearRect(0, 0, CAMERA.W, CAMERA.H);
  if (!state.overlay || !scene) return;
  const x = octx;
  x.lineWidth = 2;
  x.font = "600 15px 'JetBrains Mono', monospace";
  x.textBaseline = "bottom";
  // measurement zone
  for (const z of [ZONE.start, ZONE.end]) {
    const a = project(-LANE_W * 1.5, z), b = project(LANE_W * 1.5, z);
    x.strokeStyle = "rgba(255,255,255,.55)"; x.setLineDash([8, 6]);
    x.beginPath(); x.moveTo(...a); x.lineTo(...b); x.stroke();
    x.setLineDash([]);
    const label = `${z} m`, lw = x.measureText(label).width + 12;
    x.fillStyle = "rgba(5,6,10,.7)";
    x.fillRect(a[0] - lw - 6, a[1] - 11, lw, 22);
    x.fillStyle = "rgba(255,255,255,.9)";
    x.fillText(label, a[0] - lw, a[1] + 8);
  }
  if (!det.ready) {
    x.fillStyle = "#7cf9ff";
    x.fillText(tr("learning"), 20, 40);
    return;
  }
  const limit = state.limitMph * MPH;
  for (const t of tracker.tracks) {
    if (t.missed || t.age < 3) continue;
    const s = analyzer.get(t.id), r = records.get(t.id);
    if (!s || !r) continue;
    const b = toCam(t.box);
    const bad = r.violations.length > 0 || (s.speed != null && s.speed > limit);
    const col = bad ? "#ff4d6a" : "#7cf9ff";
    x.strokeStyle = col;
    x.strokeRect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0);
    const label = [`#${t.id}`, s.speed != null ? fmtSpeed(s.speed) : null, r.plate].filter(Boolean).join("  ");
    const w = x.measureText(label).width + 10;
    x.fillStyle = bad ? "rgba(255,77,106,.9)" : "rgba(5,6,10,.75)";
    x.fillRect(b.x0 - 1, b.y0 - 22, w, 22);
    x.fillStyle = bad ? "#fff" : col;
    x.fillText(label, b.x0 + 4, b.y0 - 4);
  }
  x.fillStyle = "rgba(5,6,10,.6)";
  x.fillRect(12, CAMERA.H - 40, 150, 28);
  x.fillStyle = "#7cf9ff";
  x.fillText(`${fps.toFixed(0)} fps`, 22, CAMERA.H - 18);
}

/* ---------------- stats & log ---------------- */
function updateStats() {
  let measured = 0, speedErr = 0, plates = 0, platesOk = 0, crossTruth = 0, crossCaught = 0, viol = 0;
  for (const r of records.values()) {
    const truth = r.truth || truthOf(r);
    if (!truth) continue;
    if (r.speed != null && r.gtV.length) {
      const v = r.gtV.reduce((a, b) => a + b, 0) / r.gtV.length;
      measured++; speedErr += Math.abs(r.speed - v) / v;
    }
    // plates are scored for vehicles that came close to the camera after the model was ready
    if (r.plateDone && r.near) { plates++; if (r.plate === truth.plate) platesOk++; }
    if (truth.crossedDouble && r.speed != null) { crossTruth++; if (r.crossed) crossCaught++; }
    viol += r.violations.length;
  }
  stats = { measured, speedError: measured ? speedErr / measured : null, plates, platesOk, crossTruth, crossCaught, violations: viol };
  window.__traffic = {
    stats, seed: state.seed, time: scene.time(),
    // per-vehicle details, for tests and debugging
    vehicles: () => [...records.values()].map((r) => {
      const t = r.truth || truthOf(r);
      return { id: r.id, plate: r.plate, conf: r.plateConf, attempts: r.attempts, speed: r.speed, crossed: r.crossed,
        truth: t && { plate: t.plate, v: r.gtV.length ? r.gtV.reduce((a, b) => a + b, 0) / r.gtV.length : null, crossed: t.crossedDouble, id: t.id } };
    }),
  };
  const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : "–");
  $("#s-veh").textContent = measured;
  $("#s-plate").textContent = plates ? `${pct(platesOk, plates)} (${platesOk}/${plates})` : "–";
  $("#s-speed").textContent = stats.speedError == null ? "–" : `${(stats.speedError * 100).toFixed(1)}%`;
  $("#s-lane").textContent = crossTruth ? `${crossCaught}/${crossTruth}` : "–";
  $("#s-viol").textContent = viol;
}

function renderLog() {
  const ul = $("#log");
  if (!ul || !log) return;
  $("#log-empty").hidden = log.length > 0;
  ul.replaceChildren(...log.map(({ r, type, value }) => {
    const li = document.createElement("li");
    li.className = "viol";
    const imgs = document.createElement("div");
    imgs.className = "shots";
    for (const c of [r.carImg, r.plateImg]) {
      if (c) { const k = c.cloneNode(); k.getContext("2d").drawImage(c, 0, 0); imgs.append(k); }
    }
    const info = document.createElement("div");
    info.className = "info";
    const truth = r.truth || truthOf(r);
    const head = document.createElement("strong");
    head.className = "type " + type;
    head.textContent = tr(type) + (type === "speeding" ? ` · ${fmtSpeed(value)}` : "");
    const plate = document.createElement("p");
    plate.className = "plate";
    const ok = truth && r.plate === truth.plate;
    plate.innerHTML = `<span>${tr("read")}</span><code>${r.plate ?? tr("pending")}</code>` +
      (truth ? `<span class="${ok ? "ok" : "bad"}">${ok ? "✓" : "✗ " + truth.plate}</span>` : "");
    info.append(head, plate);
    if (type === "speeding" && r.gtV.length) {
      const v = r.gtV.reduce((a, b) => a + b, 0) / r.gtV.length;
      const p = document.createElement("p");
      p.className = "truth";
      p.textContent = `${tr("actual")} ${fmtSpeed(v)}`;
      info.append(p);
    }
    li.append(imgs, info);
    return li;
  }));
}

/* ---------------- controls ---------------- */
document.querySelectorAll("#views button").forEach((b) => b.addEventListener("click", () => {
  state.view = Number(b.dataset.view);
  document.querySelectorAll("#views button").forEach((o) => o.classList.toggle("on", o === b));
}));
$("#pause").addEventListener("click", () => { state.paused = !state.paused; $("#pause").textContent = tr(state.paused ? "resume" : "pause"); });
$("#reset").addEventListener("click", () => { state.seed = (Math.random() * 1e9) | 0; newScene(); });
$("#show-overlay").addEventListener("change", (e) => (state.overlay = e.target.checked));

/* ---------------- start ---------------- */
if (det) {
  // both the scene and the reader's templates need the plate font
  await document.fonts.load(PLATE_FONT(40)).catch(() => {});
  templates = buildTemplates();
  newScene();
  applyLang();
  requestAnimationFrame(frame);
} else applyLang();
