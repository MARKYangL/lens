/**
 * Traffic camera page. Two sources share one pipeline:
 *   simulation   procedural highway with ground truth: speed, lane and plate reading are scored
 *   real footage a fixed camera over a real freeway, calibrated with a homography from 4 points
 * GPU motion detection → tracking → speed (and lane, plate in the simulation) → overlay and log.
 */
import { createHighway, CAMERA, project, groundZ, groundX, ZONE, DASH_CYCLE, DOUBLE_LINE_X, LANE_W, MPH, PLATE_FONT } from "./scene.js";
import { createDetector } from "./detector.js";
import { components, createTracker, createAnalyzer, iou, readPlate, normalizeGlyph, homography, applyHomography, fitResidual, roadBlobs, stationary, splitTall, DIGITS, LETTERS } from "./vision.js";
import { T_STRINGS } from "./strings.js";
import { nextRate, parseCameras, viewCheck, blankFrame, isNight, wrongWay, refSize, liveThresholdMph, speedingDiff, hasMoved, cameraTime } from "./live.js";
import { autoCalibrate } from "./autocal.js";
import { detectLang, LANG_KEY } from "../i18n.js";

const $ = (s) => document.querySelector(s);
const params = new URLSearchParams(location.search);
const state = {
  lang: detectLang(),
  mode: ["video", "live"].includes(params.get("src")) ? params.get("src") : "sim",
  view: 0,
  limitMph: 65,
  paused: false,
  overlay: true,
  seed: Number(params.get("seed")) || ((Math.random() * 1e9) | 0),
};

/* ---------------- real footage: clip and calibration ---------------- */
// US standard markings: 12 ft lanes, 10 ft dashes every 40 ft
const US_LANE = 3.6576, US_CYCLE = 12.192; // federal; California freeways use 12 ft + 36 ft (see cameras.json)
// Four dash starts on two adjacent lane lines, 3 dash cycles apart, measured on a
// car-free median frame of the clip (see README). Pixel coordinates of the 960×540 video.
const CLIP = {
  // VP9 where supported (smaller), H.264 everywhere else
  src: document.createElement("video").canPlayType('video/webm; codecs="vp9"') ? "media/i495.webm" : "media/i495.mp4",
  points: [[620, 482], [727.5, 481], [540.5, 347], [487.5, 347]],
  cycles: 3,
  // per-pixel median of the clip: the empty road, as a camera that has been running a while knows it
  background: "media/i495-background.jpg",
  dashCycleM: US_CYCLE,
  laneM: US_LANE,
  postedMph: 55, // posted limit on this stretch of the Capital Beltway
  limitMph: 65, // demo threshold: most traffic here flows above the posted limit
};
/** The calibration in use, and the one "Reset points" returns to (the clip's or the live camera's). */
/** A blob wider than this many lanes at its base is several vehicles merged (or headlight glare). */
const MAX_VEHICLE_LANES = 1.25;
/** A blob taller than this many times its width is a column of vehicles in one lane. */
const MAX_VEHICLE_ASPECT = 1.6;
/** At night a box is the lit outline of a car (about 0.8 times as tall as wide); two in a row reach 1.4. */
const NIGHT_VEHICLE_ASPECT = 1.25;
/** Narrower than this at its base (a motorbike is about 0.8 m) is a lit lane marking or a fragment. */
const MIN_VEHICLE_M = 0.7;
/** Vehicles are boxed up to this far along the road (metres); beyond it they are a few pixels. */
const FAR_M = 250;
const cal = { points: null, cycles: 3, cycleM: US_CYCLE, laneM: US_LANE, roi: null, H: null, Hinv: null };
let calBase = CLIP;
function useCalibration(base) {
  calBase = base;
  Object.assign(cal, { points: base.points.map((p) => [...p]), cycles: base.cycles, cycleM: base.dashCycleM, laneM: base.laneM, roi: base.roi || null });
  $("#cycles").value = cal.cycles;
  calibrate();
}
function calibrate() {
  const L = cal.cycles * cal.cycleM;
  const road = [[0, 0], [cal.laneM, 0], [cal.laneM, L], [0, L]];
  cal.H = homography(cal.points, road);
  cal.Hinv = homography(road, cal.points);
  cal.zone = { start: 0, end: L };
}
useCalibration(CLIP);

/**
 * Other roads in a live camera's view (cameras.json "roads"), each calibrated like the main one.
 * Their vehicles are boxed and timed on screen, but only the main road feeds the statistics the
 * collector reads, so a camera's numbers keep meaning one carriageway.
 */
let extras = [];
function useExtraRoads(defs = []) {
  extras = defs.map((d, i) => {
    const L = d.cycles * d.dashCycleM;
    const road = [[0, 0], [d.laneM, 0], [d.laneM, L], [0, L]];
    return { name: d.name, laneM: d.laneM, roi: d.roi, H: homography(d.points, road), zone: { start: 0, end: L }, firstId: 1000 * (i + 1) + 1 };
  });
}

/* ---------------- live cameras ---------------- */
// Caltrans feeds from cameras.json. ?video= replaces the stream with a recorded file (the collector,
// tests); the camera's calibration and moved check still apply.
const videoParam = params.get("video");
let cams = null, cam = null, camRef = null;
const live = { seconds: 0, calibratedAt: 0, misses: 0, shown: 0, ok: false, nextCheck: 0, checked: false, night: false, moved: { value: false, reason: null, score: null, ever: false } };
async function loadCameras() {
  if (!cams) cams = parseCameras(await (await fetch("cameras.json")).json());
  return cams;
}
const real = () => state.mode !== "sim"; // recorded clip, upload or live camera
const liveStream = () => state.mode === "live" && !videoParam; // real time: playback cannot be slowed

/* ---------------- language ---------------- */
const tr = (k) => T_STRINGS[state.lang][k] ?? T_STRINGS.en[k] ?? k;
function applyLang() {
  document.documentElement.lang = state.lang === "zh" ? "zh-CN" : "en";
  document.title = tr("title");
  document.querySelectorAll("[data-t]").forEach((el) => (el.textContent = tr(el.dataset.t)));
  document.querySelectorAll("#lang [data-l]").forEach((s) => s.classList.toggle("on", s.dataset.l === state.lang));
  $("#pause").textContent = tr(state.paused ? "resume" : "pause");
  const ft = (m) => String(Math.round(m / 0.3048));
  $("#calib-hint").textContent = tr("calibHint").replace("{n}", cal.cycles).replace("{lane}", ft(cal.laneM)).replace("{cycle}", ft(cal.cycleM)).replace("{cycleM}", cal.cycleM.toFixed(2));
  $("#reset").textContent = tr({ sim: "reset", video: "restart", live: "reconnect" }[state.mode]);
  $("#log-empty").textContent = tr(real() ? "logEmptyVideo" : "logEmpty");
  if (cam) $("#cam-name").textContent = `${cam.route} · ${cam.place}` + (cam.district ? ` · Caltrans D${cam.district}` : "");
  renderHourly();
  showLimit();
  renderLog();
}
$("#lang").addEventListener("click", () => {
  state.lang = state.lang === "en" ? "zh" : "en";
  try { localStorage.setItem(LANG_KEY, state.lang); } catch {}
  applyLang();
});

/* ---------------- units ---------------- */
const metric = () => state.lang === "zh";
const fmtSpeed = (ms) => (metric() ? `${Math.round(ms * 3.6)} km/h` : `${Math.round(ms / MPH)} mph`);
/** The slider is the speeding threshold itself (a live camera starts it at the posted limit + 10 mph). */
const speedingMph = () => state.limitMph;
const fmtMph = (mph) => (metric() ? `${Math.round(mph * 1.609344)} km/h` : `${mph} mph`);
function showLimit() {
  $("#limit-out").textContent = fmtMph(state.limitMph);
  const note = $("#limit-note");
  if (note) note.textContent = state.mode === "live" && cam ? tr("postedLimit").replace("{v}", fmtMph(cam.postedMph)) : "";
}
/** A new threshold applies to the vehicles already measured, so the log matches the slider at once. */
function applyThreshold() {
  if (!records) return;
  const { add, remove } = speedingDiff([...records.values()], speedingMph() * MPH);
  for (const r of remove) {
    r.violations = r.violations.filter((v) => v !== "speeding");
    if (log) log = log.filter((e) => !(e.r === r && e.type === "speeding"));
  }
  for (const r of add) addViolation(r, "speeding", r.speed);
  if (remove.length) renderLog();
}
$("#limit").addEventListener("input", (e) => { state.limitMph = Number(e.target.value); showLimit(); applyThreshold(); });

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
const det = createDetector(canvas, CAMERA.W, CAMERA.H);
if (!det) {
  $("#error").textContent = tr("noWebgl");
  $("#error").hidden = false;
}

let scene, video, tracker, analyzer, templates, records, log, stats;

/* ---------------- automatic calibration ---------------- */
// A live camera turned to another preset (or a feed of another size) calibrates itself from the
// empty road and the traffic (see autocal.js): AUTO.first seconds of tracks, retried at AUTO.retry,
// then after AUTO.wait or when the view changes. ?autocal=1 ignores the registry calibration (tests,
// and the simulator scored against ground truth).
// a busy freeway gives enough straight tracks in half a minute; quieter views get two more tries
const AUTO = { first: 30, retry: [60, 120], wait: 600, minBoxes: 5, presets: 3 };
const auto = { forced: params.get("autocal") === "1", phase: null, since: 0, attempt: 0, retryAt: 0, tracker: null, boxes: new Map(), nn: false, last: null, failThumb: null };
/** Where the calibration in use comes from: "registry" | "auto" | "calibrating" | null (hand or simulator). */
let calSource = null, calKey = null, flow = null;
const calibration = () => (auto.phase === "calibrating" ? "calibrating" : calSource);
const PRESET_KEY = "lens.presets";
const b64 = (a) => btoa(String.fromCharCode(...a));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
/** Calibrations learned for a camera, newest first: { size, ref (gray thumbnail), refSize, cal, flow }. */
// ?presets=<url>: learned views kept elsewhere ({ camId: [preset] }, as window.__traffic.preset
// publishes them), e.g. by a collector whose browser starts empty every run
// by default the views Traffic Watch has learned (published next to Lens on the same site), so a
// visitor rarely waits for a calibration: the hourly collector has usually made it already
const presetsParam = params.get("presets") || "../traffic-watch/data/presets.json";
let remotePresets = {}, presetsPending = false;
let presetCache = null;
function learnedPresets(id) {
  if (presetCache && presetCache.id === id) return presetCache.list;
  let stored = [];
  try { stored = JSON.parse(localStorage.getItem(PRESET_KEY) || "{}")[id] || []; } catch { /* blocked */ }
  const list = [];
  for (const p of [...stored, ...(remotePresets[id] || [])]) {
    if (list.some((q) => q.key === p.key) || !p.cal || typeof p.ref !== "string") continue;
    try { list.push({ ...p, ref: unb64(p.ref) }); } catch { /* not base64: skip */ }
  }
  presetCache = { id, list };
  return list;
}
function savePreset(id, p) {
  try {
    const all = JSON.parse(localStorage.getItem(PRESET_KEY) || "{}");
    all[id] = [{ ...p, ref: b64(p.ref) }, ...(all[id] || [])].slice(0, AUTO.presets);
    localStorage.setItem(PRESET_KEY, JSON.stringify(all));
    presetCache = null;
  } catch { /* storage full or blocked: the calibration still applies to this visit */ }
}
function startAuto(t) {
  Object.assign(auto, { phase: "calibrating", since: t, attempt: 0, tracker: createTracker(), boxes: new Map(), nn: false });
  if (nnTracking()) calibrateWithNetwork(t);
}
function stopAuto() { auto.phase = null; auto.tracker = null; auto.boxes = new Map(); }
/** One frame while calibrating: vehicles are tracked, nothing is measured. */
function calibratingFrame(t, source, adv = 1, srcFps = 15) {
  const mask = det.process(source); // the background model becomes the empty road
  if (!det.ready) return;
  // On real footage the network finds the vehicles here too, once it is known to run fast enough.
  // The background's blobs are a poor witness of dense traffic: on the I-105 camera neighbouring
  // vehicles merged, the boxes jumped from one to the next, and 2 minutes gave 4000 tracks of
  // which a few dozen were straight, most of them on the wrong road.
  const nn = real() && nnState !== "off";
  if (nn) nnFrame(t, source, adv, srcFps, (dets) => { if (auto.phase === "calibrating" && auto.nn) followVehicles(nnCalBlobs(dets), t); });
  if (!auto.nn) followVehicles(components(mask, det.maskWidth, det.maskHeight, state.mode === "sim" ? 40 : 12), t);
  // the first attempt waits until it is known which detector the tracks come from
  if (nn && nnState !== "on") return;
  const due = [AUTO.first, ...AUTO.retry][auto.attempt];
  if (t - auto.since >= due) tryAutoCalibration(t, source);
}
/** The calibration's tracks: each vehicle's boxes in frame pixels. */
function followVehicles(blobs, t) {
  for (const tr of auto.tracker.update(blobs, t).tracks) {
    if (tr.missed) continue;
    let b = auto.boxes.get(tr.id);
    if (!b) auto.boxes.set(tr.id, (b = []));
    b.push({ ...toCam(tr.box), t });
  }
}
/** From now on the calibration's tracks come from the network: the background's tracks are dropped. */
function calibrateWithNetwork(t) {
  Object.assign(auto, { nn: true, since: t, tracker: createTracker({ predict: true, maxMissed: 4 }), boxes: new Map() });
}
/** A recording that ends while calibrating is calibrated from what it showed; one calibrated only in
 *  its second half is played again from the start, so most of it is measured. */
function recordingEnded(v) {
  if (v !== video || state.mode !== "live") return;
  if (auto.phase === "calibrating") {
    tryAutoCalibration(v.currentTime, v, true);
    publishLive(v.currentTime); // no frame follows to report how that last attempt went
  }
  if (calSource === "auto" && live.calibratedAt > (v.duration || 0) / 2) {
    live.calibratedAt = 0; live.seconds = 0;
    v.currentTime = 0; v.play().catch(() => {});
  }
}
function tryAutoCalibration(t, source, last = false) {
  const tracks = [...auto.boxes.values()].filter((b) => b.length >= AUTO.minBoxes).map((boxes) => ({ boxes }));
  const laneM = state.mode === "sim" ? LANE_W : cam.laneM, cycleM = state.mode === "sim" ? DASH_CYCLE : cam.dashCycleM;
  const gray = det.readBackground();
  if (debugOn) window.__autocalInput = { gray: Array.from(gray), w: W(), h: Hh(), tracks, laneM, cycleM };
  let res;
  // an attempt that throws is a failed attempt: left uncaught it was made again on every frame,
  // and the page stayed on "calibrating" for good
  try {
    for (let i = 0; i < 3 && !(res && res.ok); i++) res = autoCalibrate({ gray, w: W(), h: Hh(), tracks, laneM, cycleM }); // a few random draws
  } catch (e) {
    res = { ok: false, reason: "error", checks: { error: String((e && e.message) || e) } };
  }
  auto.attempt++;
  auto.last = { ok: res.ok, reason: res.reason || null, checks: res.checks, attempts: auto.attempt };
  dbg(`automatic calibration ${auto.attempt}: ${res.ok ? "ok" : res.reason} ${JSON.stringify(res.checks)}`);
  if (res.ok) {
    stopAuto();
    calSource = "auto"; calKey = `auto:${Date.now()}`; flow = res.flow;
    live.seconds = 0; live.calibratedAt = t; // measured seconds count for the calibration in use
    useCalibration(res.cal);
    useExtraRoads([]);
    if (state.mode === "live") {
      const [rw, rh] = refSize(cam);
      const ref = grayThumb(source, rw, rh);
      autoRef = { key: calKey, size: [W(), Hh()], refSize: [rw, rh], ref, cal: res.cal, flow: res.flow };
      if (!(auto.forced && videoParam)) savePreset(cam.id, autoRef); // a test recording teaches nothing to keep
      live.moved = { value: false, reason: null, score: null, ever: true };
      live.checked = true;
      live.nextCheck = t + 30;
    }
    resetAnalysis(true);
  } else if (last || auto.attempt > AUTO.retry.length) {
    // three attempts failed: wait, unless the view changes
    stopAuto();
    auto.phase = "waiting"; auto.retryAt = t + AUTO.wait;
    if (state.mode === "live") { const [rw, rh] = refSize(cam); auto.failThumb = grayThumb(source, rw, rh); }
  }
}
/** The view the last automatic calibration was made on (also tried when localStorage is blocked). */
let autoRef = null;
const W = () => det.width, Hh = () => det.height;

// the vehicle detector for real footage (see "neural network detector" below)
const detParam = params.get("det") || (params.get("nn") === "1" ? "nn" : null);
const NN_HZ = 10, NN_SLOW_MS = 500, NN_PROBE = 4;
let net = null, nnMs = null, nnHz = null;
let nnState = detParam === "classic" ? "off" : "idle"; // idle → loading → probing → on | off
let nnGen = 0, nnSince = Infinity, nnProbe = [], nnLastDone = null;
const nnTracking = () => real() && nnState === "on";
/** True while measurements count: the active detector is ready. */
const analysing = () => (real() && nnState !== "off" ? nnState === "on" : det.ready);
/** Fresh tracker, analyzer and records (the background model is kept). With keepLog, the
 *  previous log and results stay on screen until the new pass produces its own. */
let stalePass = false;
// ?debug=1: the pipeline's state, for diagnosing on a page
if (params.get("debug") === "1") window.__lensDebug = () => ({ tracker, analyzer, records, nnState, nnMs, cal });
function resetAnalysis(keepLog = false) {
  stalePass = keepLog;
  nnGen++; nnSince = Infinity; // a detection still running belongs to the previous pass
  tracker = createTracker(nnTracking() ? { predict: true, maxMissed: 4 } : {});
  analyzer = simGeometry()
    ? createAnalyzer({ groundZ, groundX, zone: ZONE, doubleLineX: DOUBLE_LINE_X, frameH: CAMERA.H, scale: det.scale })
    : createAnalyzer({ toRoad: (x, y) => applyHomography(cal.H, x, y), zone: cal.zone, frameH: Hh(), frameW: W(), scale: det.scale, minSamples: nnTracking() ? 3 : 5 });
  records = new Map(); // track id → everything we know about the vehicle
  for (const e of extras) {
    e.tracker = createTracker({ firstId: e.firstId });
    e.analyzer = createAnalyzer({ toRoad: (x, y) => applyHomography(e.H, x, y), zone: e.zone, frameH: Hh(), frameW: W(), scale: det.scale });
    e.records = new Map();
  }
  if (!keepLog) { log = []; renderLog(); }
}

function newScene() {
  scene = createHighway({ seed: state.seed });
  det.resize(CAMERA.W, CAMERA.H);
  setOverlaySize(CAMERA.W, CAMERA.H);
  calSource = null; flow = null; stopAuto(); auto.last = null;
  if (auto.forced) startAuto(0);
  resetAnalysis();
}
/** The simulator measures with its own camera model unless it calibrated itself (?autocal=1). */
const simGeometry = () => state.mode === "sim" && calSource !== "auto";
const simZone = () => (calSource === "auto" ? cal.zone : ZONE);

function setOverlaySize(w, h) {
  overlay.width = w; overlay.height = h;
}

/** Real footage: the bundled clip or a file. Plate reading stays off for real vehicles. */
let loadToken = null; // the most recent request wins
let hls = null;
// ?debug=1: playback events on the page, for phones where there is no console to read
const debugOn = params.get("debug") === "1";
function dbg(msg) {
  if (!debugOn) return;
  let el = $("#debug");
  if (!el) {
    el = document.createElement("pre");
    el.id = "debug";
    el.style.cssText = "white-space:pre-wrap;font:11px ui-monospace,monospace;color:#9ba4b8;background:#0c0e16;border:1px solid #333;border-radius:10px;padding:8px;margin:8px 0;max-height:40vh;overflow:auto";
    ($("#error") || document.body).after(el);
  }
  el.textContent += `${(performance.now() / 1000).toFixed(1)}s ${msg}\n`;
}
const BUILD = "2026-12-10g"; // shown in ?debug=1, to tell a cached script from the current one
if (debugOn) queueMicrotask(() => dbg("build " + BUILD));
const hostBox = document.createElement("div"); // keeps the video in the document: iOS will not decode a detached one
hostBox.style.cssText = "position:fixed;width:1px;height:1px;opacity:0;pointer-events:none;overflow:hidden;left:0;top:0";
document.body.appendChild(hostBox);

function loadVideo(src, background = null, { loop = true, hlsStream = false } = {}) {
  if (video) { video.pause(); if (video.src.startsWith("blob:")) URL.revokeObjectURL(video.src); video.remove(); }
  if (hls) { hls.destroy(); hls = null; }
  video = document.createElement("video");
  video.crossOrigin = "anonymous"; // live feeds and local recordings come from other origins; WebGL needs CORS
  Object.assign(video, { muted: true, loop, playsInline: true, preload: "auto", autoplay: true });
  video.setAttribute("playsinline", "");
  video.setAttribute("muted", "");
  video.disableRemotePlayback = true; // Safari's Managed Media Source refuses to attach without it (or an AirPlay source)
  hostBox.replaceChildren(video);
  const v = video;
  if (debugOn) for (const ev of ["loadstart", "loadedmetadata", "canplay", "playing", "waiting", "stalled", "error"]) v.addEventListener(ev, () => dbg(`video ${ev} ${v.videoWidth}x${v.videoHeight} t=${v.currentTime.toFixed(1)}${v.error ? " err=" + v.error.code + " " + (v.error.message || "") : ""}`));
  // iOS loads nothing until play() is called, so ask for playback straight away (muted inline is allowed)
  const kick = () => state.paused ? null : v.play().then(() => dbg("play() ok"), (e) => dbg("play() " + e.name + ": " + e.message));
  // Live streams go through hls.js wherever Media Source is available (iOS 17.1+ has Managed
  // Media Source): Safari's own HLS player plays the feed but its frames often cannot be read
  // into WebGL, so the page would show nothing. Native HLS is only the fallback.
  if (!hlsStream) { v.src = src; kick(); }
  else {
    import("../vendor/hls.light.min.mjs").then(({ default: Hls }) => {
      if (v !== video) return;
      dbg(`hls.js supported=${Hls.isSupported()} MSE=${"MediaSource" in window} MMS=${"ManagedMediaSource" in window} native=${v.canPlayType("application/vnd.apple.mpegurl") || "no"}`);
      if (!Hls.isSupported()) {
        if (v.canPlayType("application/vnd.apple.mpegurl")) { v.src = src; kick(); return; }
        return showError("liveError");
      }
      hls = new Hls({ liveSyncDurationCount: 2 });
      hls.on(Hls.Events.ERROR, (_, d) => { dbg(`hls error ${d.type} ${d.details}${d.fatal ? " FATAL" : ""}`); if (d.fatal) { live.ok = false; showError("liveError"); } });
      hls.on(Hls.Events.MANIFEST_PARSED, () => { dbg("hls manifest parsed"); kick(); });
      hls.loadSource(src);
      hls.attachMedia(v);
    }, (e) => { dbg("hls.js failed to load: " + e); showError("liveError"); });
    // never a silent blank: no picture within 20 s is reported as offline
    setTimeout(() => { if (v === video && !v.videoWidth) { dbg("no picture after 20 s"); showError("liveError"); } }, 20000);
  }
  // set up on the first event that knows the picture size: iOS reports 0x0 at loadedmetadata for
  // Media Source streams and only learns the size by canplay (or a resize event)
  let ready = false;
  const setup = () => {
    if (ready || v !== video || !v.videoWidth) return;
    ready = true;
    dbg(`setup ${v.videoWidth}x${v.videoHeight}`);
    det.resize(video.videoWidth, video.videoHeight);
    if (background && background.complete && background.naturalWidth === video.videoWidth) det.seedBackground(background);
    setOverlaySize(video.videoWidth, video.videoHeight);
    resetAnalysis();
    lastMedia = lastPresented = firstFrame = null;
    if (!state.paused) video.play().catch(() => {});
    scheduleVideoFrame();
  };
  for (const ev of ["loadedmetadata", "resize", "loadeddata", "canplay", "playing"]) video.addEventListener(ev, setup);
  video.addEventListener("error", () => { live.ok = false; showError(state.mode === "live" ? "liveError" : "videoError"); });
}
function showError(key) { $("#error").textContent = tr(key); $("#error").hidden = false; }

function setMode(mode, { clip = true } = {}) {
  state.mode = mode;
  document.body.classList.toggle("mode-video", mode !== "sim"); // .video-only: anything with real footage
  document.body.classList.toggle("mode-live", mode === "live");
  document.body.classList.toggle("mode-sim", mode === "sim");
  document.querySelectorAll("#sources button").forEach((b) => b.classList.toggle("on", b.dataset.src === mode));
  det.options.shadows = det.options.jitter = mode !== "sim";
  det.options.close = mode !== "sim" ? 2 : 3;
  state.limitMph = mode === "video" ? CLIP.limitMph : 65;
  if (mode !== "live") { stopAuto(); calSource = calKey = flow = null; }
  if (mode === "video" && calBase !== CLIP) useCalibration(CLIP);
  $("#limit").value = state.limitMph;
  $("#error").hidden = true;
  if (mode === "sim") {
    if (video) video.pause();
    newScene();
  } else if (mode === "live") {
    scene = null;
    startLive(params.get("cam"));
  } else {
    scene = null;
    if (clip) {
      const bg = new Image();
      bg.src = CLIP.background;
      const token = (loadToken = {});
      bg.decode().catch(() => {}).then(() => { if (token === loadToken) loadVideo(CLIP.src, bg); });
    }
  }
  applyLang();
}

/** Live camera: its calibration, reference view and stream (or the ?video= recording). */
async function startLive(id) {
  const token = (loadToken = {});
  const list = await loadCameras().catch(() => null);
  if (token !== loadToken) return;
  if (!list) return showError("liveError");
  const pick = list.find((c) => c.id === id) || list.find((c) => c.stream);
  cam = pick;
  const sel = $("#cam");
  sel.replaceChildren(...list.filter((c) => c.stream || c.id === pick.id).map((c) => new Option(c.name, c.id, false, c.id === pick.id)));
  useCalibration(cam);
  useExtraRoads(cam.roads);
  stopAuto(); auto.last = null; autoRef = null;
  [calSource, calKey, flow] = auto.forced ? [null, null, null] : ["registry", "registry", cam.flow];
  state.limitMph = liveThresholdMph(cam.postedMph);
  $("#limit").value = state.limitMph;
  showLimit();
  live.seconds = 0; live.shown = 0; live.ok = false; live.nextCheck = 0; live.calibratedAt = 0; live.misses = 0;
  recentRef.clear();
  if (presetsParam) {
    presetsPending = true;
    fetch(presetsParam).then((r) => (r.ok ? r.json() : {})).catch(() => ({}))
      .then((j) => { remotePresets = j && typeof j === "object" ? j : {}; presetCache = null; presetsPending = false; });
  }
  live.moved = { value: false, reason: null, score: null, ever: false };
  live.checked = false; // nothing is measured until the first view check has passed
  const [rw, rh] = refSize(cam);
  camRef = null;
  // without its reference the view cannot be checked, so the camera counts as moved: never measure blind
  fetch(cam.reference)
    .then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.arrayBuffer(); })
    .then((b) => { if (cam !== pick) return; if (b.byteLength !== rw * rh) throw new Error("size"); camRef = new Uint8Array(b); })
    .catch(() => { if (cam === pick) live.moved = { value: true, reason: "reference", score: null, ever: true }; });
  applyLang();
  if (videoParam) { loadVideo(videoParam, null, { loop: false }); const v = video; v.addEventListener("ended", () => recordingEnded(v)); }
  else if (cam.stream) loadVideo(cam.stream, null, { loop: false, hlsStream: true });
  else showError("liveError");
}

/*
 * Hourly results from Traffic Watch (published next to Lens on the same site): measured on a server
 * every hour whether or not anyone has this page open, so a visitor sees numbers at once. The live
 * analysis on the picture only runs while the page is open and visible.
 */
const TW = "../traffic-watch/";
let hourly = null; // the summary, once loaded
fetch(`${TW}data/summary.json`, { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)).catch(() => null)
  .then((j) => { hourly = j && j.cams ? j : null; renderHourly(); });
function renderHourly() {
  const box = $("#hourly"), c = hourly && cam ? hourly.cams[cam.id] : null, last = c && c.latest;
  box.hidden = !last;
  if (!last) return;
  const when = cameraTime(last.t, state.lang);
  const line = last.status === "ok" && last.speedMph
    ? tr("hourlyOk").replace("{p50}", `<b>${last.speedMph.p50} mph</b>`).replace("{n}", last.vehicles)
    : tr("hourlySkip").replace("{why}", tr("skip_" + (last.reason || "error")));
  const week = c.last7 && c.last7.p50Median != null ? ` · ${tr("hourly7").replace("{m}", `<b>${c.last7.p50Median} mph</b>`)}` : "";
  const head = state.lang === "zh" ? `${tr("hourlyTitle")}（${when}）：` : `${tr("hourlyTitle")} (${when}): `;
  box.innerHTML = `<div>${head}${line}${week} · <a href="${TW}#/cam/${encodeURIComponent(cam.id)}" target="_blank" rel="noopener">${tr("hourlyDash")} ↗</a></div><div class="note">${tr("hourlyNote")}</div>`;
}

/** The notice shown while a live camera is not measured: each reason says what actually happened. */
const NOTICE = { size: "camSize", reference: "camRef", blank: "camBlank", scene: "camMoved" };
const notice = () => (auto.phase === "calibrating" ? "calibrating" : auto.phase === "waiting" && live.moved.value ? "camAutoFail" : live.moved.value ? NOTICE[live.moved.reason] || "camMoved" : null);

/** A frame scaled to a w × h gray thumbnail, as the reference views are stored. */
const thumb = document.createElement("canvas");
function grayThumb(v, w, h) {
  thumb.width = w; thumb.height = h;
  const x = thumb.getContext("2d", { willReadFrequently: true });
  x.drawImage(v, 0, 0, w, h);
  const d = x.getImageData(0, 0, w, h).data, g = new Uint8Array(w * h);
  for (let i = 0; i < g.length; i++) g[i] = (d[i * 4] * 77 + d[i * 4 + 1] * 150 + d[i * 4 + 2] * 29) >> 8;
  return g;
}

/** The views this camera is known in: the registry's first (it wins), then the learned ones. */
function knownViews() {
  const views = [];
  if (camRef && !auto.forced) views.push({ source: "registry", key: "registry", ref: camRef, refSize: refSize(cam), size: cam.size, cal: cam, flow: cam.flow, roads: cam.roads });
  const learned = [...learnedPresets(cam.id)];
  if (autoRef && !learned.some((p) => p.key === autoRef.key)) learned.unshift(autoRef);
  for (const p of learned) views.push({ source: "auto", ...p });
  return views;
}
function useView(view, t) {
  const same = calKey === view.key;
  // the view in use, confirmed once more: nothing changes
  if (same && auto.phase == null && !live.moved.value) return;
  // a known view, new or the one in use after a spell away from it (the check missed it, or a
  // calibration of what looked like a new view was under way): measure it from now
  stopAuto();
  live.seconds = 0; live.calibratedAt = t;
  if (!same) {
    calSource = view.source; calKey = view.key; flow = view.flow || null;
    useCalibration(view.cal);
    useExtraRoads(view.roads);
  }
  resetAnalysis(true);
}

/** A view's thumbnail as confirmed earlier in this visit: the same light and shadows as now, where
 *  the stored reference may be from another time of day (an unmoved camera then scores lower). */
const recentRef = new Map();
/** A mismatch must repeat this many times, RECHECK_S apart, before the view counts as changed:
 *  light, shadows or a truck across the picture make a single check miss now and then. */
const MISSES = 3, RECHECK_S = 3;

/** Is the pan-tilt-zoom camera in one of its known views? Wrong size counts as another view. */
function checkView(v) {
  // a pixel of rounding is normal (display aspect), a different encoder resolution is not
  const off = (a, b) => Math.abs(a - b) > 0.02 * b;
  if ((!camRef && !auto.forced && live.moved.reason !== "reference") || presetsPending) return; // still loading: check on the next frame
  const t = v.currentTime || 0;
  let moved = null, match = null;
  for (const view of knownViews()) {
    if (off(v.videoWidth, view.size[0]) || off(v.videoHeight, view.size[1])) { moved = moved || { value: true, reason: "size", score: null }; continue; }
    const g = grayThumb(v, ...view.refSize);
    if (blankFrame(g)) { moved = { value: true, reason: "blank", score: null }; break; } // the browser hides the pixels: nothing to check
    live.night = det.options.night = isNight(g); // headlight glow is light, not vehicles
    let c = viewCheck(view.ref, g, ...view.refSize);
    const recent = recentRef.get(view.key);
    if (c.moved && recent) { const r = viewCheck(recent, g, ...view.refSize); if (!r.moved) c = r; }
    // where the picture lined up best, for a collector's log (numbers only)
    const at = { score: +c.best.score.toFixed(3), scale: c.best.scale, dx: c.best.dx, dy: c.best.dy };
    if (!c.moved) { moved = { value: false, reason: null, score: c.score, at }; match = view; recentRef.set(view.key, g); break; }
    if (!moved || moved.reason === "size") moved = { value: true, reason: "scene", score: c.score, at };
  }
  if (!moved) {
    if (!auto.forced) return; // no reference (moved stays "reference"): never measure blind
    const g = grayThumb(v, ...refSize(cam)); // forced calibration with nothing learned yet
    live.night = det.options.night = isNight(g);
    moved = blankFrame(g) ? { value: true, reason: "blank", score: null } : { value: true, reason: "scene", score: null };
  }
  // a first mismatch while measuring (or before the first check passed) is looked at again soon
  if (moved.reason === "scene" && !live.moved.value && !auto.forced && auto.phase !== "calibrating") {
    if (++live.misses < MISSES) { live.nextCheck = t + RECHECK_S; return; }
  }
  live.misses = 0;
  if (match) useView(match, t);
  else if (moved.value && !live.moved.value) resetAnalysis(true);
  live.moved = { ...moved, ever: live.moved.ever || moved.value };
  live.checked = true;
  // a blank picture is often a decoder still warming up (black first frames): look again soon
  live.nextCheck = t + (moved.reason === "blank" ? 2 : 30);
  // an unknown view: calibrate it (not a blank picture or a missing reference)
  if (moved.value && (moved.reason === "scene" || moved.reason === "size")) {
    if (auto.phase === "waiting") {
      const [rw, rh] = refSize(cam);
      const changed = auto.failThumb && viewCheck(auto.failThumb, grayThumb(v, rw, rh), rw, rh).moved;
      if (changed || t >= auto.retryAt) startAuto(t);
    } else if (auto.phase !== "calibrating") startAuto(t);
  }
}

/* ---------------- per-vehicle bookkeeping ---------------- */
function recordOf(id) {
  let r = records.get(id);
  if (!r) records.set(id, (r = { id, plate: null, plateConf: -1, plateDone: false, attempts: 0, carImg: null, plateImg: null, carArea: 0, passed: false, votes: new Map(), gtV: [], speed: null, dir: 0, crossed: false, violations: [] }));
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
  if (!templates) return; // the reader is still being built (switched to the simulation during start-up)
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
  if (stalePass) { log = []; stalePass = false; }
  log.unshift({ r, type, value });
  if (log.length > 40) log.pop();
  renderLog();
}

/* ---------------- main loop ---------------- */
let lastWall = null, fps = 0;
function frame(now) {
  requestAnimationFrame(frame);
  const wall = now / 1000;
  if (state.mode === "sim") {
    const dt = lastWall == null ? 1 / 60 : Math.min(1 / 30, wall - lastWall); // slow motion rather than skipped frames
    if (lastWall != null) fps = fps * 0.9 + (1 / Math.max(1e-3, wall - lastWall)) * 0.1;
    if (!state.paused) {
      scene.advance(dt);
      if (auto.phase === "calibrating") { calibratingFrame(scene.time(), scene.el); updateStats(scene.time()); }
      else analyse(scene.time(), scene.el);
    }
  }
  lastWall = wall;
  det.present(state.view);
  drawOverlay();
}

/*
 * Video frames are processed one by one as they are decoded. If the pipeline cannot keep up,
 * the playback rate drops instead of frames being skipped, so the tracker always sees
 * consecutive frames. Time stamps are media time, so speeds stay correct at any rate.
 */
let lastMedia = null, lastProc = null;
/** Playback rate within what browsers accept (Chromium: 1/16 to 16). Slower than that, frames are skipped. */
function setRate(r) {
  if (video) video.playbackRate = Math.min(1, Math.max(0.0625, r));
}
function scheduleVideoFrame() {
  if (!video) return;
  const v = video;
  if (v.requestVideoFrameCallback) v.requestVideoFrameCallback((now, meta) => onVideoFrame(v, meta.mediaTime, meta.presentedFrames));
  else requestAnimationFrame(() => onVideoFrame(v, v.currentTime, null));
}
let lastPresented = null, firstFrame = null; // frame counter, and where the frame-rate estimate starts
function onVideoFrame(v, t, presented) {
  if (v !== video || !real()) return;
  scheduleVideoFrame();
  if (t === lastMedia) return;
  if (state.mode === "live") {
    live.ok = true;
    if (!camRef || t >= live.nextCheck || live.nextCheck - t > 60) checkView(v);
    // analysed media time: after the warm-up, while the view is the calibrated one
    if (analysing() && live.checked && !live.moved.value && lastMedia != null && t > lastMedia) live.seconds += Math.min(1, t - lastMedia);
  }
  // frames since the last one (decoders may skip), and the source frame rate
  let adv = 1, srcFps = 15;
  if (lastMedia != null) {
    if (presented != null && lastPresented != null) {
      if (firstFrame == null) firstFrame = { t: lastMedia, n: lastPresented };
      const span = t - firstFrame.t;
      srcFps = span > 1 ? (presented - firstFrame.n) / span : 15;
      adv = presented - lastPresented;
    } else adv = Math.round((t - lastMedia) * 15);
  }
  if (lastMedia != null && t < lastMedia - 0.5) { resetAnalysis(true); firstFrame = null; } // the clip looped: start a new pass
  // slow playback down until enough frames get processed (the network paces it itself)
  else if (lastMedia != null && !liveStream() && !(real() && nnState !== "off")) setRate(nextRate(v.playbackRate, adv, srcFps));
  lastMedia = t;
  lastPresented = presented;
  if (state.mode === "live" && auto.phase === "calibrating") {
    calibratingFrame(t, v, adv, srcFps);
    live.shown = t;
    publishLive(t);
    return;
  }
  if (state.mode === "live" && (live.moved.value || !live.checked)) {
    // not (yet) the calibrated view: measure nothing, but keep showing the picture so a viewer can see why
    det.show(v);
    live.shown = t;
    publishLive(t);
    return;
  }
  const now = performance.now();
  if (lastProc != null) fps = fps * 0.9 + (1000 / Math.max(1, now - lastProc)) * 0.1;
  lastProc = now;
  analyse(t, v, adv, srcFps);
}

function analyse(t, source, adv = 1, srcFps = 15) {
  if (real() && nnState !== "off") {
    // a neural network finds the vehicles: no background to learn. Until it is loaded and known to
    // be fast enough here, the background detector keeps learning, to take over at once if not.
    if (nnState === "on") det.show(source); else det.process(source);
    nnFrame(t, source, adv, srcFps);
    return;
  }
  const mask = det.process(source);
  if (!det.ready) return;
  let blobs = components(mask, det.maskWidth, det.maskHeight, state.mode === "sim" ? 40 : 12);
  if (real()) {
    // only blobs that can be one vehicle on a calibrated roadway (trees, poles, sky and roads not
    // calibrated are not; merged cars and headlight glare are too wide). The main road chooses first.
    // a column of vehicles one behind the other is cut apart first, then each part is judged
    let rest = splitTall(blobs, mask, det.maskWidth, det.options.night ? NIGHT_VEHICLE_ASPECT : MAX_VEHICLE_ASPECT);
    blobs = vehicleBlobs(rest, cal);
    rest = rest.filter((b) => !blobs.includes(b));
    for (const e of extras) {
      if (!e.tracker) continue; // set up by the next resetAnalysis
      const mine = vehicleBlobs(rest, e);
      rest = rest.filter((b) => !mine.includes(b));
      analyseExtra(e, mine, t);
    }
  }
  track(t, blobs, source);
}

/** Tracks, measures and logs the vehicles found in the frame at media time t. */
function track(t, blobs, source) {
  const { tracks, ended } = tracker.update(blobs, t);
  const events = analyzer.update(tracks, t);

  for (const tr of tracks) {
    if (tr.missed) continue;
    const r = recordOf(tr.id), s = analyzer.get(tr.id), cam = toCam(nnTracking() ? tracker.predictBox(tr, source.currentTime ?? t) : tr.box);
    if (state.mode === "sim") {
      vote(r, cam);
      const truth = truthOf(r);
      if (truth && s.z >= simZone().start && s.z <= simZone().end) r.gtV.push(truth.v);
      // read the plate while the vehicle is close; keep the most confident reading
      if (r.near == null && s.firstZ != null) r.near = s.firstZ < 20;
      if (!r.plateDone && s.z != null && s.samples.at(-1)?.t === t) {
        if (s.z < 30) tryPlate(r, cam);
        if (r.plateConf > 0.8 || s.z >= 30) r.plateDone = true;
      }
    } else if (s.samples.at(-1)?.t === t) {
      // keep the largest fully visible view of each vehicle for the log
      const area = (cam.x1 - cam.x0) * (cam.y1 - cam.y0);
      if (area > r.carArea) {
        r.carArea = area;
        const pad = 4;
        r.carImg = cropCanvas(source, { x0: Math.max(0, cam.x0 - pad), y0: Math.max(0, cam.y0 - pad), x1: Math.min(W() - 1, cam.x1 + pad), y1: Math.min(Hh() - 1, cam.y1 + pad) }, 112);
      }
      // direction of travel, fixed once the speed is measured (a track that later jumps to
      // another object must not flip a counted vehicle)
      if (s.samples.length >= 2 && r.speed == null) r.dir = Math.sign(s.samples.at(-1).z - s.samples[0].z);
    }
  }
  for (const e of events) {
    const r = recordOf(e.id);
    if (e.type === "pass") r.passed = true;
    else if (e.type === "speed") {
      // a one-way roadway: a vehicle "driving the other way" is a glare or a mis-joined track
      if (state.mode === "live" && wrongWay(flow, r.dir)) { r.passed = false; continue; }
      r.speed = e.speed;
      if (e.speed > speedingMph() * MPH) addViolation(r, "speeding", e.speed);
    } else if (e.type === "lane") {
      r.crossed = true;
      addViolation(r, "crossing");
    }
  }
  for (const tr of ended) {
    const r = records.get(tr.id);
    if (r && state.mode === "sim") r.truth = truthOf(r);
    analyzer.forget(tr.id);
  }
  updateStats(t);
}

/* ---------------- neural network detector ---------------- */
/*
 * Real footage is searched by YOLOX-Tiny (src/nn) when the device runs it fast enough, else by the
 * background detector. Results do not depend on the device: a recording is slowed down until the
 * network sees NN_HZ frames per second of video; a live stream cannot wait, so a device that needs
 * more than NN_SLOW_MS per detection uses the background detector instead. ?det=classic forces the
 * background detector, ?det=nn the network (no fallback, for tests).
 */
let nnWhy = null; // why the network is not the detector, once it has been given up
function nnOff(why) {
  if (nnState === "off") return;
  dbg("vehicle detector: background (" + why + ")");
  nnState = "off"; net = null; nnWhy = String(why);
  resetAnalysis(true);
  // a calibration that was following the network's vehicles starts again on the background's
  if (auto.phase === "calibrating" && auto.nn) Object.assign(auto, { nn: false, since: lastMedia ?? auto.since, tracker: createTracker(), boxes: new Map() });
}
/** True when WebGL is a software emulation (no GPU): the shader engine would crawl there. */
function softwareGL() {
  const gl = document.createElement("canvas").getContext("webgl2");
  if (!gl) return true;
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  const name = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : "";
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(name);
}
/*
 * The network runs on the GPU (net.js, WebGL2 shaders) or, where WebGL is emulated in software or
 * cannot run it, on the CPU (cpu.js, WebAssembly SIMD in workers). ?nnb=gpu or ?nnb=cpu chooses.
 */
function nnLoad() {
  nnState = "loading";
  const want = params.get("nnb") || (softwareGL() ? "cpu" : "gpu");
  const cpu = () => import("../nn/cpu.js").then(({ createCpuNet }) => createCpuNet(model, blob));
  let model, blob;
  Promise.all([fetch("media/models/yolox-tiny.json").then((r) => r.json()), fetch("media/models/yolox-tiny.bin").then((r) => r.arrayBuffer())])
    .then(([m, b]) => {
      model = m; blob = b;
      if (want === "cpu") return cpu();
      return import("../nn/net.js").then(({ createNet }) => createNet(model, blob)).catch((e) => { dbg("GPU network failed: " + e.message); return cpu(); });
    })
    .then((n) => {
      if (nnState !== "loading") { n.close?.(); return; }
      net = n;
      dbg(`network on the ${n.backend === "cpu" ? `CPU, ${n.threads} thread${n.threads > 1 ? "s" : ""}` : "GPU"}`);
      nnState = "probing";
    })
    .catch((e) => nnOff(e.message));
}
/** Called for every analysed video frame while the network may be the detector. */
function nnFrame(t, source, adv, srcFps, found = (dets) => track(t, nnBlobs(dets), source)) {
  if (nnState === "idle") nnLoad();
  if (!net) return;
  nnSince += adv;
  const k = Math.max(1, Math.round(srcFps / NN_HZ)); // frames per detection
  const pace = nnState === "on" && !liveStream();
  if (net.busy) {
    if (pace && nnSince > 2 * k) setRate(nextRate(video.playbackRate, nnSince / k)); // falling behind
    return;
  }
  if (nnSince < k) return;
  if (pace) setRate(nextRate(video.playbackRate, nnSince / k));
  nnSince = 0;
  const gen = nnGen, t0 = performance.now();
  // while calibrating, the roadway is not known yet: the whole picture
  const crop = auto.phase === "calibrating" ? { x: 0, y: 0, w: det.width, h: det.height } : nnCrop();
  net.detectAsync(source, crop).then((dets) => {
    if (gen !== nnGen || !net) return;
    const done = performance.now(), ms = done - t0;
    nnMs = nnMs == null ? ms : nnMs * 0.8 + ms * 0.2;
    if (nnLastDone != null) { const hz = 1000 / Math.max(1, done - nnLastDone); nnHz = nnHz == null ? hz : nnHz * 0.8 + hz * 0.2; }
    nnLastDone = done;
    if (nnState === "probing") {
      nnProbe.push(ms); // the first run also compiles the shaders: not counted
      if (nnProbe.length < NN_PROBE) return;
      const rest = nnProbe.slice(1).sort((a, b) => a - b), median = rest[rest.length >> 1];
      dbg(`network: ${rest.map((m) => m.toFixed(0)).join(", ")} ms per detection`);
      if (median > NN_SLOW_MS && detParam !== "nn") { nnOff(`${median.toFixed(0)} ms per detection`); return; }
      nnState = "on";
      resetAnalysis(true);
      if (auto.phase === "calibrating") calibrateWithNetwork(t);
      // a recording starts at the pace the network keeps, rather than settling there from 1×
      if (!liveStream()) setRate((0.9 * k * 1000) / (srcFps * median));
      return;
    }
    found(dets);
  }).catch((e) => nnOff(e.message));
}
/** Which detector the numbers come from: "nn", "classic", or null while undecided. */
function detectorName() { return nnState === "on" ? "nn" : nnState === "off" ? "classic" : null; }
/** Network boxes (frame pixels) → blobs in mask pixels on the calibrated roadway. */
function nnBlobs(dets) {
  const k = det.scale;
  const blobs = dets.map((d) => ({ x0: d.x0 / k, y0: d.y0 / k, x1: d.x1 / k - 1, y1: d.y1 / k - 1, area: ((d.x1 - d.x0) * (d.y1 - d.y0)) / (k * k), score: d.score }));
  return roadBlobs(blobs, (cx, cy) => applyHomography(cal.H, cx, cy), k, { z: [-30, FAR_M], x: cal.roi && cal.roi.x ? cal.roi.x : [-Infinity, Infinity], maxWidth: Infinity });
}
/** Network boxes → blobs in mask pixels, anywhere in the picture (while calibrating). */
function nnCalBlobs(dets) {
  const k = det.scale;
  return dets.map((d) => ({ x0: d.x0 / k, y0: d.y0 / k, x1: d.x1 / k - 1, y1: d.y1 / k - 1, area: ((d.x1 - d.x0) * (d.y1 - d.y0)) / (k * k), score: d.score }));
}
/** The part of the frame the network looks at: the calibrated roadway, from near to far. */
function nnCrop() {
  const [xa, xb] = cal.roi && cal.roi.x ? cal.roi.x : [-14, 12];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const z of [-10, 0, 25, 50, 100, 150, FAR_M]) for (const X of [xa - 2, xb + 2]) {
    const [px, py] = applyHomography(cal.Hinv, X, z);
    if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
    x0 = Math.min(x0, px); x1 = Math.max(x1, px); y0 = Math.min(y0, py); y1 = Math.max(y1, py);
  }
  const W0 = det.width, H0 = det.height;
  x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0 - 40)); x1 = Math.min(W0, Math.ceil(x1)); y1 = Math.min(H0, Math.ceil(y1));
  return x1 - x0 < 64 || y1 - y0 < 64 ? { x: 0, y: 0, w: W0, h: H0 } : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** The blobs that can be one vehicle on a calibrated road ({ H, laneM, roi }). */
function vehicleBlobs(blobs, road) {
  return roadBlobs(blobs, (cx, cy) => applyHomography(road.H, cx, cy), det.scale, {
    minWidth: MIN_VEHICLE_M,
    maxWidth: MAX_VEHICLE_LANES * road.laneM,
    maxAspect: det.options.night ? NIGHT_VEHICLE_ASPECT : MAX_VEHICLE_ASPECT,
    z: [-30, FAR_M], // the whole stretch of road the camera sees, not just the speed zone
    x: road.roi && road.roi.x ? road.roi.x : [-Infinity, Infinity],
  });
}

/** Tracks and times vehicles on another road in view: on screen only, not in the statistics. */
function analyseExtra(e, blobs, t) {
  const { tracks, ended } = e.tracker.update(blobs, t);
  for (const ev of e.analyzer.update(tracks, t)) {
    if (ev.type !== "speed") continue;
    let r = e.records.get(ev.id);
    if (!r) e.records.set(ev.id, (r = { speed: null }));
    r.speed = ev.speed;
  }
  for (const tr of ended) { e.analyzer.forget(tr.id); e.records.delete(tr.id); }
}

/* ---------------- overlay ---------------- */
function label(x, text, px, py, bg = "rgba(0,0,0,.55)", fg = "#fff") {
  const w = x.measureText(text).width + 12, fs = parseFloat(x.font.split("px")[0].split(" ").pop());
  x.fillStyle = bg; x.beginPath(); x.roundRect(px, py - fs - 4, w, fs + 8, Math.min(6, fs * 0.4)); x.fill();
  x.fillStyle = fg; x.fillText(text, px + 6, py);
}

function drawZoneSim(x) {
  for (const z of [ZONE.start, ZONE.end]) {
    const a = project(-LANE_W * 1.5, z), b = project(LANE_W * 1.5, z);
    x.strokeStyle = "rgba(255,255,255,.55)"; x.setLineDash([8, 6]);
    x.beginPath(); x.moveTo(...a); x.lineTo(...b); x.stroke();
    x.setLineDash([]);
    const t = `${z} m`;
    label(x, t, a[0] - x.measureText(t).width - 18, a[1] + 8);
  }
}

/** Real footage: the calibration quad, its handles and the measurement zone across the road. */
function drawZoneVideo(x, k) {
  const toImg = (X, Z) => applyHomography(cal.Hinv, X, Z);
  // across the calibrated roadway only (a camera's roi), so the lines sit on the lanes being measured
  const [x0, x1] = cal.roi && cal.roi.x ? cal.roi.x : [-14, 12];
  x.setLineDash([8 * k, 6 * k]);
  x.strokeStyle = "rgba(255,255,255,.55)";
  for (const z of [cal.zone.start, cal.zone.end]) {
    x.beginPath();
    for (let X = x0; X <= x1 + 1e-9; X += 0.5) { const [px, py] = toImg(X, z); X === x0 ? x.moveTo(px, py) : x.lineTo(px, py); }
    x.stroke();
  }
  x.setLineDash([]);
  // labels just outside the far end of each line, on the right side where the roadway ends
  const [sx, sy] = toImg(x1, cal.zone.start), [ex, ey] = toImg(x1, cal.zone.end);
  const W = x.canvas.width, H = x.canvas.height;
  const put = (text, px, py) => label(x, text, Math.min(px + 6 * k, W - x.measureText(text).width - 16 * k), Math.min(py + 6 * k, H - 8 * k));
  put(`${tr("zoneStart")} 0 m`, sx, sy);
  put(`${tr("zoneEnd")} ${cal.zone.end.toFixed(1)} m`, ex, ey);
  // calibration quad and handles
  x.strokeStyle = "#FFCC00"; x.lineWidth = 1.5 * k;
  x.beginPath(); cal.points.forEach((p, i) => (i ? x.lineTo(...p) : x.moveTo(...p))); x.closePath(); x.stroke();
  cal.points.forEach((p, i) => {
    x.fillStyle = i === drag ? "#fff" : "#FFCC00";
    x.beginPath(); x.arc(p[0], p[1], 5 * k, 0, Math.PI * 2); x.fill();
  });
}

function drawOverlay() {
  const ow = overlay.width, oh = overlay.height, k = ow / 1280;
  octx.clearRect(0, 0, ow, oh);
  if (!state.overlay || !tracker) return;
  const x = octx;
  x.lineWidth = 2 * Math.max(0.75, k);
  x.font = `600 ${Math.round(15 * Math.max(0.8, k))}px -apple-system, BlinkMacSystemFont, system-ui, sans-serif`;
  x.textBaseline = "alphabetic";
  // a live camera's calibration is fixed (cameras.json): no zone lines or handles over the picture.
  // A clip is calibrated by hand, so it shows the zone and the draggable points.
  if (simGeometry()) drawZoneSim(x); else if (state.mode === "video") drawZoneVideo(x, Math.max(0.8, k));
  if (auto.phase === "calibrating") {
    // the vehicles being followed, so the wait visibly does something, and the time to the next try
    // (only tracks that travel: right after a view change, static things flicker in the motion mask)
    x.strokeStyle = "rgba(255,159,10,.9)";
    for (const t of auto.tracker ? auto.tracker.tracks : []) {
      if (t.missed || t.age < 3 || !hasMoved(auto.boxes.get(t.id) || [])) continue;
      const b = toCam(t.box);
      x.strokeRect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0);
    }
    const now = state.mode === "sim" ? scene.time() : video ? video.currentTime : auto.since;
    const due = [AUTO.first, ...AUTO.retry][auto.attempt] ?? AUTO.first;
    const text = tr("calibrating").replace("{a}", Math.min(auto.attempt + 1, 1 + AUTO.retry.length)).replace("{n}", Math.max(0, Math.round(due - (now - auto.since))));
    label(x, text, 16, 40 * k + 10, "rgba(255,159,10,.92)", "#000");
    return;
  }
  if (state.mode === "live" && live.moved.value) {
    label(x, tr(notice()), 16, 40 * k + 10, "rgba(255,59,48,.92)", "#fff");
    return;
  }
  x.lineWidth = 2 * Math.max(0.75, k);
  if (real() && nnState !== "off" && nnState !== "on") {
    label(x, tr("nnLoading"), 16, 40 * k + 10);
    return;
  }
  if (!analysing()) {
    label(x, tr("learning"), 16, 40 * k + 10);
    return;
  }
  const limit = state.limitMph * MPH;
  const roads = [{ tracker, analyzer, records, zone: state.mode === "sim" ? simZone() : cal.zone }, ...(real() ? extras.filter((e) => e.tracker).map((e) => ({ ...e, extra: true })) : [])];
  const nn = nnTracking(), now = video ? video.currentTime : null; // network boxes: drawn where the vehicle is now
  for (const { tracker, analyzer, records, zone, extra } of roads) for (const t of tracker.tracks) {
    if (t.missed || t.age < (nn ? 2 : 3)) continue;
    const s = analyzer.get(t.id), r = records.get(t.id) || (extra ? { violations: [], speed: null } : null); // another road keeps only speeds
    if (!s || !r || stationary(s)) continue; // a patch of light or a leftover, not a vehicle
    const b = toCam(nn && now != null ? tracker.predictBox(t, now) : t.box);
    const bad = r.violations.length > 0 || (state.mode === "sim" && s.speed != null && s.speed > limit);
    const col = bad ? "#FF3B30" : "#34C759";
    x.strokeStyle = col;
    x.strokeRect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0);
    if (b.y1 - b.y0 < 22 * k && !r.violations.length) continue; // too small to label legibly
    // live speed only while the recent track is clean (merged or split boxes jump around)
    const nearZone = s.z != null && s.z > zone.start - 10 && s.z < zone.end + 15;
    const speed = r.speed ?? (nearZone && s.samples.length >= (nn ? 4 : 8) && fitResidual(s.samples) < 0.5 ? s.speed : null);
    const text = [`#${t.id}`, speed != null ? fmtSpeed(speed) : null, r.plate].filter(Boolean).join("  ");
    label(x, text, b.x0 - 1, b.y0 - 4, bad ? "rgba(255,59,48,.92)" : "rgba(0,0,0,.55)", "#fff");
  }
  label(x, `${fps.toFixed(0)} fps` + (nnTracking() && nnMs != null ? `  ·  NN${net && net.backend === "cpu" ? " CPU" : ""} ${nnMs.toFixed(0)} ms` + (liveStream() && nnHz != null ? ` ${nnHz.toFixed(0)}/s` : "") : "") + (real() && video && video.playbackRate < 0.99 ? `  ·  ${video.playbackRate.toFixed(2)}×` : "") + (calSource === "auto" ? `  ·  ${tr("autoCal")}` : ""), 12, oh - 14);
}

/* ---------------- calibration handles (real footage) ---------------- */
let drag = -1;
const toCanvas = (e) => {
  const r = overlay.getBoundingClientRect();
  return [((e.clientX - r.left) / r.width) * overlay.width, ((e.clientY - r.top) / r.height) * overlay.height];
};
overlay.addEventListener("pointerdown", (e) => {
  if (!real()) return;
  const [px, py] = toCanvas(e), reach = (16 * overlay.width) / overlay.getBoundingClientRect().width;
  drag = cal.points.findIndex((p) => Math.hypot(p[0] - px, p[1] - py) < reach);
  if (drag >= 0) { overlay.setPointerCapture(e.pointerId); e.preventDefault(); }
});
overlay.addEventListener("pointermove", (e) => {
  if (drag < 0) return;
  cal.points[drag] = toCanvas(e);
  calibrate();
});
overlay.addEventListener("pointerup", () => {
  if (drag < 0) return;
  drag = -1;
  resetAnalysis(); // new calibration: measurements so far no longer apply
});

/* ---------------- stats & log ---------------- */
const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : "–");
function updateStats(t) {
  if (real()) return updateVideoStats(t);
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
    mode: "sim", stats, seed: state.seed, time: t, calibration: calibration(), autocal: auto.last,
    // per-vehicle details, for tests and debugging
    vehicles: () => [...records.values()].map((r) => {
      const tt = r.truth || truthOf(r);
      return { id: r.id, plate: r.plate, conf: r.plateConf, attempts: r.attempts, speed: r.speed, crossed: r.crossed,
        truth: tt && { plate: tt.plate, v: r.gtV.length ? r.gtV.reduce((a, b) => a + b, 0) / r.gtV.length : null, crossed: tt.crossedDouble, id: tt.id } };
    }),
  };
  $("#s-veh").textContent = measured;
  $("#s-plate").textContent = plates ? `${pct(platesOk, plates)} (${platesOk}/${plates})` : "–";
  $("#s-speed").textContent = stats.speedError == null ? "–" : `${(stats.speedError * 100).toFixed(1)}%`;
  $("#s-lane").textContent = crossTruth ? `${crossCaught}/${crossTruth}` : "–";
  $("#s-viol").textContent = viol;
}

function updateVideoStats(t) {
  const measured = [...records.values()].filter((r) => r.speed != null);
  const towards = measured.filter((r) => r.dir < 0).length, away = measured.filter((r) => r.dir > 0).length;
  const speeds = measured.map((r) => r.speed).sort((a, b) => a - b);
  const mean = speeds.length ? speeds.reduce((a, b) => a + b, 0) / speeds.length : null;
  const viol = measured.filter((r) => r.violations.length).length;
  if (stalePass && !measured.length && stats && stats.measured) return; // still showing the last pass
  // tracks: vehicles followed through the measurement zone, with or without an accepted speed (volume)
  const tracks = [...records.values()].filter((r) => r.passed).length;
  stats = { tracks, measured: measured.length, meanSpeed: mean, medianSpeed: speeds.length ? speeds[speeds.length >> 1] : null, towards, away, violations: viol };
  if (state.mode === "live") publishLive(t, measured);
  else window.__traffic = {
    mode: "video", detector: detectorName(), stats, time: t,
    vehicles: () => measured.map((r) => ({ id: r.id, speed: r.speed, dir: r.dir })),
  };
  $("#s-veh").textContent = measured.length;
  $("#s-mean").textContent = mean == null ? "–" : fmtSpeed(mean);
  $("#s-dir").textContent = `${towards} / ${away}`;
  $("#s-viol").textContent = viol;
}

/** window.__traffic for a live camera: read by the collector, which keeps only these numbers. */
function publishLive(t, measured = [...records.values()].filter((r) => r.speed != null)) {
  window.__traffic = {
    mode: "live", cam: cam.id, detector: detectorName(), detectorNote: nnState === "off" ? nnWhy : null, time: t, calibration: calibration(), autocal: auto.last, calibrationPoints: { points: cal.points, cycles: cal.cycles, dashCycleM: cal.cycleM, laneM: cal.laneM }, calibratedAt: live.calibratedAt,
    preset: calSource === "auto" && autoRef && calKey === autoRef.key ? { ...autoRef, ref: b64(autoRef.ref) } : null, // learned in this visit: worth keeping
    mediaSeconds: live.seconds, streamOk: live.ok, moved: { ...live.moved }, notice: notice(), shown: live.shown, night: live.night,
    stats: stats || { tracks: 0, measured: 0, meanSpeed: null, medianSpeed: null, towards: 0, away: 0, violations: 0 },
    vehicles: () => measured.map((r) => ({ id: r.id, speed: r.speed, dir: r.dir })),
    // a view check on the current frame, for the collector at the end of its window (a turn in
    // the last half minute would otherwise go unseen until the next scheduled check)
    checkNow: () => { if (video && video.readyState >= 2) checkView(video); return { ...live.moved }; },
  };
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
    const truth = state.mode === "sim" ? r.truth || truthOf(r) : null;
    const head = document.createElement("strong");
    head.className = "type " + type;
    head.textContent = tr(type) + (type === "speeding" ? ` · ${fmtSpeed(value)}` : "");
    info.append(head);
    if (state.mode === "sim") {
      const plate = document.createElement("p");
      plate.className = "plate";
      const ok = truth && r.plate === truth.plate;
      plate.innerHTML = `<span>${tr("read")}</span><code>${r.plate ?? tr("pending")}</code>` +
        (truth ? `<span class="${ok ? "ok" : "bad"}">${ok ? "✓" : "✗ " + truth.plate}</span>` : "");
      info.append(plate);
    } else {
      const p = document.createElement("p");
      p.className = "truth";
      p.textContent = `${tr("dirLabel")}: ${tr(r.dir < 0 ? "towards" : "away")} · #${r.id}`;
      info.append(p);
    }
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
document.querySelectorAll("#sources button").forEach((b) => b.addEventListener("click", () => {
  if (b.dataset.src === "file") return $("#file").click();
  if (b.dataset.src !== state.mode || b.dataset.src === "video") {
    if (b.dataset.src === "video") { useCalibration(CLIP); useExtraRoads(); applyLang(); }
    setMode(b.dataset.src);
  }
}));
$("#file").addEventListener("change", (e) => {
  const f = e.target.files[0];
  if (!f) return;
  setMode("video", { clip: false });
  loadToken = {};
  loadVideo(URL.createObjectURL(f)); // keeps the current calibration points: drag them onto your road
  document.querySelectorAll("#sources button").forEach((b) => b.classList.toggle("on", b.dataset.src === "file"));
});
$("#cycles").addEventListener("change", (e) => { cal.cycles = Number(e.target.value); calibrate(); resetAnalysis(); applyLang(); });
$("#calib-reset").addEventListener("click", () => { useCalibration(calBase); resetAnalysis(); applyLang(); });
$("#cam").addEventListener("change", (e) => {
  const u = new URL(location.href);
  u.searchParams.set("cam", e.target.value);
  history.replaceState(null, "", u);
  params.set("cam", e.target.value);
  startLive(e.target.value);
});
if (params.has("dev")) {
  // calibration helper: copy the current points as a cameras.json entry
  const b = document.createElement("button");
  b.textContent = "Export camera";
  b.style.gridColumn = "1/-1";
  b.addEventListener("click", () => {
    const entry = { id: cam?.id, size: video ? [video.videoWidth, video.videoHeight] : null, points: cal.points.map((p) => p.map((v) => Math.round(v * 10) / 10)), cycles: cal.cycles, dashCycleM: cal.cycleM, laneM: cal.laneM };
    const text = JSON.stringify(entry);
    console.log(text);
    navigator.clipboard?.writeText(text).catch(() => {});
  });
  $("#calib-reset").parentElement.append(b);
}
$("#pause").addEventListener("click", () => {
  state.paused = !state.paused;
  $("#pause").textContent = tr(state.paused ? "resume" : "pause");
  if (video && real()) state.paused ? video.pause() : video.play().catch(() => {});
});
$("#reset").addEventListener("click", () => {
  if (state.mode === "sim") { state.seed = (Math.random() * 1e9) | 0; newScene(); }
  else if (state.mode === "live") startLive(cam?.id);
  else { video.currentTime = 0; lastMedia = null; resetAnalysis(); }
});
$("#show-overlay").addEventListener("change", (e) => (state.overlay = e.target.checked));

/* ---------------- start ---------------- */
if (det) {
  // real footage reads no plates: start it at once. The simulation's scene and the plate reader's
  // templates need the plate font, so the simulation waits for it.
  if (state.mode !== "sim") { setMode(state.mode); requestAnimationFrame(frame); }
  await document.fonts.load(PLATE_FONT(40)).catch(() => {});
  templates = buildTemplates();
  if (state.mode === "sim") { setMode(state.mode); requestAnimationFrame(frame); }
  applyLang();
} else applyLang();
