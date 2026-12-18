import { createEngine } from "./engine.js";
import { FILTERS, FILTER_ORDER, PRESETS, makeStep, encodePipeline, decodePipeline } from "./filters.js";
import { demoSource, cameraSource, fileSource } from "./sources.js";
import { SCENES } from "./scenes.js";
import { tourAt } from "./tour.js";
import { STRINGS, detectLang, LANG_KEY } from "./i18n.js";

const $ = (s) => document.querySelector(s);
const canvas = $("#view"), stage = $("#stage");
const params = new URLSearchParams(location.search);

/* ---------------- state ---------------- */
const state = {
  lang: detectLang(),
  steps: [],
  preset: null,
  split: 0.5,
  compare: true,
  maxSide: 1280,
  scene: SCENES.some((s) => s.id === params.get("scene")) ? params.get("scene") : "lake",
};
let source = null;
let dirty = true; // static images only re-render when something changed

/* ---------------- language ---------------- */
const tr = (k) => STRINGS[state.lang][k] ?? STRINGS.en[k] ?? k;
const L = (o) => o[state.lang] ?? o.en;
function applyLang() {
  document.documentElement.lang = state.lang === "zh" ? "zh-CN" : "en";
  document.title = tr("title");
  document.querySelectorAll("[data-t]").forEach((el) => (el.textContent = tr(el.dataset.t)));
  document.querySelectorAll("#lang [data-l]").forEach((s) => s.classList.toggle("on", s.dataset.l === state.lang));
  renderPresets();
  renderSteps();
  renderAddMenu();
  renderScenes();
}
/** The demo scene picker: shown while the demo is the source. */
function renderScenes() {
  const sel = $("#scene");
  sel.replaceChildren(...SCENES.map((s) => new Option(L(s.name), s.id, false, s.id === state.scene)));
  $("#scene-row").hidden = !source || source.kind !== "demo";
}
$("#lang").addEventListener("click", () => {
  state.lang = state.lang === "en" ? "zh" : "en";
  try { localStorage.setItem(LANG_KEY, state.lang); } catch {}
  applyLang();
});

/* ---------------- engine ---------------- */
const engine = createEngine(canvas);
if (!engine) {
  applyLang();
  showError(tr("noWebgl"));
  document.querySelectorAll(".panel button, .panel select, .panel input").forEach((el) => (el.disabled = true));
  throw new Error("WebGL2 not available");
}

let noteTimer = 0;
/** A message under the picture. A soft one (no camera: the page still works) is grey and goes away. */
function showError(msg, { soft = false } = {}) {
  const e = $("#error");
  clearTimeout(noteTimer);
  e.textContent = msg;
  e.hidden = !msg;
  e.classList.toggle("soft", soft);
  if (msg && soft) noteTimer = setTimeout(() => { e.hidden = true; }, 6000);
}

/** Fits the working resolution to the source (long side ≤ maxSide) and the canvas to the screen. */
function layout() {
  if (!source) return;
  const k = Math.min(1, state.maxSide / Math.max(source.width, source.height));
  engine.setSize(Math.max(1, Math.round(source.width * k)), Math.max(1, Math.round(source.height * k)));
  const aspect = source.width / source.height;
  const maxW = stage.parentElement.clientWidth;
  const w = Math.min(maxW, innerHeight * 0.72 * aspect);
  canvas.style.width = w + "px";
  canvas.style.margin = "0 auto";
  dirty = true;
}
addEventListener("resize", layout);

async function useSource(kind, file) {
  showError("");
  let next;
  try {
    if (kind === "demo") next = demoSource(state.scene);
    else if (kind === "camera") next = await cameraSource();
    else next = await fileSource(file);
  } catch (err) {
    console.warn(err);
    if (kind === "camera") showError(tr("camDenied"), { soft: true });
    else showError(tr("fileError"));
    return;
  }
  if (source) source.stop();
  source = next;
  document.querySelectorAll("#sources button").forEach((b) =>
    b.classList.toggle("on", b.dataset.src === (kind === "demo" || kind === "camera" ? kind : "file")));
  renderScenes();
  layout();
}

/* ---------------- sources UI ---------------- */
$("#sources").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.src === "file") $("#file").click();
  else useSource(b.dataset.src);
});
$("#file").addEventListener("change", (e) => {
  const f = e.target.files[0];
  if (f) useSource("file", f);
  e.target.value = "";
});
$("#scene").addEventListener("change", (e) => { state.scene = e.target.value; useSource("demo"); });
$("#quality").addEventListener("change", (e) => { state.maxSide = +e.target.value; layout(); });

// drag & drop and paste
["dragenter", "dragover"].forEach((t) => stage.addEventListener(t, (e) => { e.preventDefault(); stage.classList.add("dragging"); }));
["dragleave", "drop"].forEach((t) => stage.addEventListener(t, () => stage.classList.remove("dragging")));
stage.addEventListener("drop", (e) => {
  e.preventDefault();
  const f = [...e.dataTransfer.files].find((f) => /^(image|video)\//.test(f.type));
  if (f) useSource("file", f);
});
addEventListener("paste", (e) => {
  const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith("image/"));
  if (item) useSource("file", item.getAsFile());
});

/* ---------------- before / after split ---------------- */
function setSplitFromEvent(e) {
  const r = canvas.getBoundingClientRect();
  state.split = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  dirty = true;
}
let dragging = false;
stage.addEventListener("pointerdown", (e) => {
  if (!state.compare) return;
  dragging = true;
  stage.setPointerCapture(e.pointerId);
  setSplitFromEvent(e);
});
stage.addEventListener("pointermove", (e) => dragging && setSplitFromEvent(e));
stage.addEventListener("pointerup", () => (dragging = false));
stage.addEventListener("pointercancel", () => (dragging = false));
$("#compare").addEventListener("change", (e) => {
  state.compare = e.target.checked;
  stage.classList.toggle("nosplit", !state.compare);
  dirty = true;
});

/* ---------------- presets ---------------- */
function renderPresets() {
  const box = $("#presets");
  box.innerHTML = "";
  for (const p of PRESETS) {
    const b = document.createElement("button");
    b.textContent = L(p.name);
    b.classList.toggle("on", state.preset === p.id);
    b.addEventListener("click", () => {
      state.steps = p.steps.map(([id, v]) => makeStep(id, v));
      state.preset = p.id;
      changed();
    });
    box.appendChild(b);
  }
}

/* ---------------- pipeline editor ---------------- */
function renderAddMenu() {
  const sel = $("#add");
  sel.innerHTML = `<option value="">${tr("addFilter")}</option>` +
    FILTER_ORDER.map((id) => `<option value="${id}">${L(FILTERS[id].name)}</option>`).join("");
}
$("#add").addEventListener("change", (e) => {
  if (!e.target.value) return;
  state.steps.push(makeStep(e.target.value));
  state.preset = null;
  e.target.value = "";
  changed();
});

function renderSteps() {
  const list = $("#steps");
  list.innerHTML = "";
  $("#empty").hidden = state.steps.length > 0;
  state.steps.forEach((step, i) => {
    const def = FILTERS[step.id];
    const li = document.createElement("li");
    li.className = "step" + (step.enabled ? "" : " off");
    const head = document.createElement("div");
    head.className = "step-head";
    head.innerHTML = `
      <strong></strong>
      <input type="checkbox" ${step.enabled ? "checked" : ""} aria-label="${tr("on")}" />
      <button data-a="up" aria-label="${tr("up")}" ${i === 0 ? "disabled" : ""}>↑</button>
      <button data-a="down" aria-label="${tr("down")}" ${i === state.steps.length - 1 ? "disabled" : ""}>↓</button>
      <button data-a="rm" aria-label="${tr("remove")}">✕</button>`;
    head.querySelector("strong").textContent = L(def.name);
    head.querySelector("input").addEventListener("change", (e) => { step.enabled = e.target.checked; li.classList.toggle("off", !step.enabled); edited(); });
    head.addEventListener("click", (e) => {
      const a = e.target.closest("button")?.dataset.a;
      if (!a) return;
      if (a === "rm") state.steps.splice(i, 1);
      if (a === "up") [state.steps[i - 1], state.steps[i]] = [state.steps[i], state.steps[i - 1]];
      if (a === "down") [state.steps[i + 1], state.steps[i]] = [state.steps[i], state.steps[i + 1]];
      state.preset = null;
      changed();
    });
    li.appendChild(head);

    for (const p of def.params) {
      const isToggle = p.min === 0 && p.max === 1 && p.step === 1;
      const row = document.createElement("label");
      row.className = "param" + (isToggle ? " switch" : "");
      const name = document.createElement("span");
      name.textContent = L(p.label);
      row.appendChild(name);
      const input = document.createElement("input");
      input.setAttribute("aria-label", L(p.label)); // the name beside it is a plain span, which a screen reader does not tie to the control
      if (isToggle) {
        input.type = "checkbox";
        input.checked = !!step.params[p.id];
        input.addEventListener("change", () => { step.params[p.id] = input.checked ? 1 : 0; edited(); });
        row.appendChild(input);
      } else {
        const out = document.createElement("output");
        const fmt = (v) => (p.step >= 1 ? String(v) : (+v).toFixed(p.step < 0.01 ? 3 : 2));
        out.textContent = fmt(step.params[p.id]);
        Object.assign(input, { type: "range", min: p.min, max: p.max, step: p.step, value: step.params[p.id] });
        input.addEventListener("input", () => { step.params[p.id] = +input.value; out.textContent = fmt(input.value); edited(); });
        row.append(out, input);
      }
      li.appendChild(row);
    }
    list.appendChild(li);
  });
}

/** Structure changed (filters added, removed, reordered, preset picked). */
function changed() {
  renderSteps();
  renderPresets();
  edited();
}
/** Values changed. */
let hashTimer;
function edited() {
  dirty = true;
  clearTimeout(hashTimer);
  hashTimer = setTimeout(() => history.replaceState(null, "", "#" + encodePipeline(state.steps)), 250);
}

/* ---------------- view tools ---------------- */
const frameArgs = (time) => ({
  frame: source.el,
  steps: state.steps,
  split: state.compare ? state.split : 0,
  mirror: source.mirror,
  time,
});
$("#snap").addEventListener("click", async () => {
  if (!source) return;
  const blob = await engine.snapshot(frameArgs(performance.now() / 1000));
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `lens-${encodePipeline(state.steps).replace(/[^a-z0-9]+/gi, "-") || "original"}.png`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  dirty = true;
});
$("#share").addEventListener("click", async () => {
  const url = location.href.split("#")[0] + "#" + encodePipeline(state.steps);
  try { await navigator.clipboard.writeText(url); } catch {}
  const b = $("#share");
  b.textContent = tr("copied");
  setTimeout(() => (b.textContent = tr("share")), 1500);
});

/* ---------------- benchmark ---------------- */
$("#bench").addEventListener("click", () => {
  const btn = $("#bench");
  btn.disabled = true;
  btn.textContent = tr("benchRunning");
  // give the button a frame to repaint before the CPU work blocks the page
  setTimeout(() => {
    const r = engine.benchmark(20);
    btn.disabled = false;
    btn.textContent = tr("benchRun");
    $("#bench-out").hidden = false;
    $("#b-cpu-ms").textContent = r.cpuMs.toFixed(1) + " ms";
    $("#b-gpu-ms").textContent = r.gpuMs.toFixed(2) + " ms";
    requestAnimationFrame(() => {
      const max = Math.max(r.cpuMs, r.gpuMs);
      $("#b-cpu").style.width = (100 * r.cpuMs) / max + "%";
      $("#b-gpu").style.width = Math.max(0.5, (100 * r.gpuMs) / max) + "%";
    });
    const soft = r.speedup < 1.5;
    $("#b-speed").hidden = soft;
    $("#b-soft").hidden = !soft;
    $("#b-x").textContent = (r.speedup >= 10 ? Math.round(r.speedup) : r.speedup.toFixed(1)) + "×";
    const ok = r.diff.mean < 1 && r.diff.max <= 8;
    const m = $("#b-match");
    m.classList.toggle("bad", !ok);
    m.textContent = tr(ok ? "benchMatch" : "benchMismatch").replace("{mean}", r.diff.mean.toFixed(2)).replace("{max}", r.diff.max);
    window.__lensBenchmark = r; // read by the end-to-end test
    dirty = true;
  }, 30);
});

/* ---------------- histogram ---------------- */
const hc = $("#hist"), hx = hc.getContext("2d");
function drawHistogram(h) {
  const W = hc.width, H = hc.height, n = h.r.length;
  hx.clearRect(0, 0, W, H);
  // ignore the tallest bins (pure black / white) so the rest stays readable
  const peak = Math.max(1, [...h.r, ...h.g, ...h.b].sort((a, b) => b - a)[3]);
  hx.globalCompositeOperation = "lighter";
  for (const [arr, col] of [[h.r, "rgba(255,80,110,.55)"], [h.g, "rgba(80,255,160,.5)"], [h.b, "rgba(90,140,255,.6)"]]) {
    hx.fillStyle = col;
    hx.beginPath();
    hx.moveTo(0, H);
    for (let i = 0; i < n; i++) hx.lineTo((i / (n - 1)) * W, H - Math.min(1, arr[i] / peak) * H);
    hx.lineTo(W, H);
    hx.fill();
  }
  hx.globalCompositeOperation = "source-over";
}

/* ---------------- showcase tour (?tour=1) ---------------- */
// Steps through demo scenes and presets with the split sweeping, until the visitor does anything.
// ?clock=manual drives time from window.__lensStep(dt) (recording the clip frame by frame), and
// &record=1 hides everything but the picture, so the clip reads in either language.
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const tour = { on: params.get("tour") === "1", start: null, index: -1 };
const manualClock = params.get("clock") === "manual";
let manualT = 0;
if (params.get("record") === "1") document.body.classList.add("recording");
function stopTour() {
  if (!tour.on) return;
  tour.on = false;
  $("#tour-label").hidden = true;
}
for (const ev of ["pointerdown", "keydown", "wheel"]) addEventListener(ev, (e) => { if (e.isTrusted) stopTour(); }, { capture: true, passive: true });
function tourFrame(t) {
  if (tour.start == null) tour.start = t;
  const st = tourAt(t - tour.start, { sweep: !reducedMotion });
  if (st.index !== tour.index) {
    tour.index = st.index;
    if (state.scene !== st.scene || !source || source.kind !== "demo") {
      state.scene = st.scene;
      if (source) source.stop();
      source = demoSource(st.scene);
      renderScenes();
      layout();
    }
    const preset = PRESETS.find((p) => p.id === st.preset);
    state.steps = preset.steps.map(([id, v]) => makeStep(id, v));
    state.preset = preset.id;
    renderPresets(); renderSteps();
    const scene = SCENES.find((s) => s.id === st.scene);
    const label = $("#tour-label");
    label.textContent = `${L(scene.name)} · ${L(preset.name)} — ${tr("tourHint")}`;
    label.hidden = false;
  }
  state.split = st.split;
  dirty = true;
}
window.__lensSplit = () => state.split; // read by the end-to-end test
if (manualClock) window.__lensStep = (dt) => new Promise((resolve) => { manualT += dt; requestAnimationFrame(() => requestAnimationFrame(resolve)); });

/* ---------------- main loop ---------------- */
let frames = 0, fpsT = performance.now(), fps = 0, lastInfo = null;
function loop(now) {
  requestAnimationFrame(loop);
  if (!source) return;
  const t = manualClock ? manualT : now / 1000;
  if (tour.on) tourFrame(t);
  const animated = source.live || state.steps.some((s) => s.enabled && FILTERS[s.id].animated);
  if (!animated && !dirty) return;
  source.tick(t);
  if (source.kind === "video" && source.el.readyState < 2) return;
  lastInfo = engine.render({ ...frameArgs(t), upload: source.live || dirty });
  dirty = false;
  frames++;
  if (lastInfo.histogram) drawHistogram(lastInfo.histogram);
  if (now - fpsT > 500) {
    fps = Math.round((frames * 1000) / (now - fpsT));
    frames = 0; fpsT = now;
    const [w, h] = engine.size();
    const gpu = lastInfo.gpuMs != null ? `${lastInfo.gpuMs.toFixed(2)} ms GPU` : tr("gpuNa");
    $("#hud").textContent = `${animated ? fps + " fps · " : ""}${gpu} · ${w}×${h} · ${lastInfo.passes} pass${lastInfo.passes === 1 ? "" : "es"}`;
  }
}

/* ---------------- start ---------------- */
const fromHash = location.hash.length > 1 ? decodePipeline(location.hash.slice(1)) : null;
if (fromHash && fromHash.length) state.steps = fromHash;
else { state.steps = PRESETS.find((p) => p.id === "comic").steps.map(([id, v]) => makeStep(id, v)); state.preset = "comic"; }
applyLang();
useSource("demo");
requestAnimationFrame(loop);
