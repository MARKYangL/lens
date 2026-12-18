// End-to-end check in a real browser (Playwright + Chromium).
//   1. every filter compiles and renders without errors
//   2. the GPU blur + Sobel output matches the CPU reference
//   3. the traffic camera reads plates and measures speeds against the simulator's ground truth
//   4. on real footage it measures plausible freeway speeds
//   5. the live source reads a registry camera, and refuses to measure a feed that does not match it
// Usage: serve the folder (npm run serve), then  BASE=http://localhost:8000 npm run e2e
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import { FILTER_ORDER } from "../src/filters.js";

const BASE = process.env.BASE || "http://localhost:8000";
const SHOTS = process.env.SHOTS; // optional folder for screenshots

const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
// the views Traffic Watch has learned, loaded by default from the same site (not served here)
await page.route("**/traffic-watch/data/presets.json", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
// and its hourly results, shown under a live camera at once (a made-up summary for the test camera)
await page.route("**/traffic-watch/data/summary.json", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
  updated: "2026-12-10T22:17:00.000Z",
  cams: { "test-i495": { latest: { t: "2026-12-10T22:17:00.000Z", status: "ok", reason: null, vehicles: 85, speedMph: { p50: 61.3 } }, last7: { p50Median: 63.2 } } },
}) }));

let failed = false;
const check = (ok, msg) => { console.log(`${ok ? "ok  " : "FAIL"} ${msg}`); if (!ok) failed = true; };

// one language across the owner's sites on this domain: a choice saved by any of them (key "lang")
// wins over the device language on both pages, and switching here saves it for the others
{
  const ctx = await browser.newContext({ locale: "zh-CN" });
  await ctx.addInitScript(() => { if (!sessionStorage.getItem("seeded")) { localStorage.setItem("lang", "en"); sessionStorage.setItem("seeded", "1"); } });
  const p = await ctx.newPage();
  for (const path of ["/", "/traffic.html"]) {
    await p.goto(BASE + path);
    await p.waitForTimeout(500);
    check((await p.evaluate(() => document.documentElement.lang)) === "en", `a Chinese device that chose English on another of the sites gets English (${path})`);
  }
  await p.click("#lang");
  await p.waitForTimeout(300);
  check((await p.evaluate(() => localStorage.getItem("lang"))) === "zh", "switching language saves it under the shared key");
  await ctx.close();
}

// no camera (headless has none): a quiet note, the demo scene stays, and the note goes away by itself
{
  await page.goto(`${BASE}/?lang=en`);
  await page.waitForTimeout(500);
  await page.click('#sources button[data-src="camera"]');
  await page.waitForSelector("#error:not([hidden])", { timeout: 10000 });
  const note = await page.evaluate(() => { const e = document.querySelector("#error"); return { text: e.textContent, soft: e.classList.contains("soft"), demo: document.querySelector('#sources button[data-src="demo"]').classList.contains("on") }; });
  check(note.soft && /demo scene/.test(note.text) && /upload/i.test(note.text) && note.demo, `no camera: a quiet note that points to the demo scene and uploads (${note.text})`);
  await page.waitForTimeout(9000);
  check(await page.evaluate(() => document.querySelector("#error").hidden), "the no-camera note goes away by itself");
  errors.length = 0; // the failed camera request is logged as a warning, not a page error
}

// the demo scenes: each renders, looks different from the others, and ?scene= / the picker pick one
{
  const thumb = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => {
    const c = document.createElement("canvas"), v = document.querySelector("#view");
    c.width = 32; c.height = 18;
    const x = c.getContext("2d");
    x.drawImage(v, 0, 0, 32, 18);
    resolve(Array.from(x.getImageData(0, 0, 32, 18).data));
  })));
  const shots = {};
  for (const id of ["lake", "pixel", "city", "sakura"]) {
    await page.goto(`${BASE}/?scene=${id}&lang=en#`);
    await page.click('#presets button:has-text("Original")');
    await page.waitForTimeout(400);
    shots[id] = await thumb();
    const spread = Math.max(...shots[id]) - Math.min(...shots[id]);
    check(spread > 60 && (await page.locator("#scene").inputValue()) === id, `demo scene "${id}" renders (contrast ${spread})`);
  }
  const diff = (a, b) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length;
  for (const id of ["pixel", "city", "sakura"]) check(diff(shots[id], shots.lake) > 20, `scene "${id}" differs from the lake (${diff(shots[id], shots.lake).toFixed(1)})`);
  await page.selectOption("#scene", "city");
  await page.waitForTimeout(300);
  check(diff(await thumb(), shots.city) < 25, "the scene picker switches the demo scene");
}

// the showcase tour (?tour=1): steps through scenes and presets with a sweeping split, and stops on a click
{
  await page.goto(`${BASE}/?tour=1&clock=manual&lang=en`);
  await page.waitForFunction(() => typeof window.__lensStep === "function");
  const now = () => page.evaluate(() => ({ scene: document.querySelector("#scene").value, preset: document.querySelector("#presets button.on")?.textContent, split: window.__lensSplit(), label: document.querySelector("#tour-label").hidden ? null : document.querySelector("#tour-label").textContent }));
  await page.evaluate(() => window.__lensStep(0.5));
  const a = await now();
  await page.evaluate(() => window.__lensStep(2));
  const b = await now();
  await page.evaluate(() => window.__lensStep(5));
  const c = await now();
  check(a.scene === "lake" && a.preset === "Comic" && b.scene === "pixel" && b.preset === "Neon edges" && c.scene === "city", `the tour steps through scenes and presets (${a.scene}/${a.preset} → ${b.scene}/${b.preset} → ${c.scene}/${c.preset})`);
  check(Math.abs(a.split - b.split) > 0.1 && /Lake · Comic/.test(a.label || ""), `the tour sweeps the split and names what is shown (${a.split.toFixed(2)} → ${b.split.toFixed(2)}, "${a.label}")`);
  await page.mouse.click(200, 200);
  await page.evaluate(() => window.__lensStep(4));
  const d = await now();
  check(d.scene === c.scene && d.label === null, "a click stops the tour for good");
  await page.goto(`${BASE}/?lang=en`);
  await page.waitForTimeout(400);
  check(await page.evaluate(() => document.querySelector("#tour-label").hidden), "no tour without ?tour=1");
}

for (const id of FILTER_ORDER) {
  await page.goto(`${BASE}/?f=${id}#${id}`); // the query forces a full reload
  await page.waitForTimeout(700);
  // the output must not be blank, and nothing may have thrown
  // read the canvas inside a frame callback, right after the app has drawn
  // (the drawing buffer is cleared once the frame is presented)
  const nonBlank = await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => {
    const c = document.createElement("canvas"), v = document.querySelector("#view");
    c.width = 64; c.height = 36;
    const x = c.getContext("2d");
    x.drawImage(v, 0, 0, 64, 36);
    const d = x.getImageData(0, 0, 64, 36).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
    resolve(sum > 0);
  })));
  check(nonBlank && errors.length === 0, `filter "${id}" renders` + (errors.length ? ": " + errors.join(" | ") : ""));
  if (SHOTS) await page.locator("#stage").screenshot({ path: `${SHOTS}/${id}.png` });
  errors.length = 0;
}

await page.goto(`${BASE}/?bench#canny`);
await page.waitForTimeout(800);
await page.click("#bench");
await page.waitForFunction(() => window.__lensBenchmark, null, { timeout: 60000 });
const r = await page.evaluate(() => window.__lensBenchmark);
console.log(`     ${r.width}×${r.height}: CPU ${r.cpuMs.toFixed(1)} ms, GPU ${r.gpuMs.toFixed(2)} ms, ${r.speedup.toFixed(1)}×`);
check(r.diff.mean < 1 && r.diff.max <= 8, `GPU matches CPU (mean ${r.diff.mean.toFixed(3)}, max ${r.diff.max})`);

// upload: a screenshot of the page itself is a handy test image (1440×1000)
const png = await page.screenshot();
await page.setInputFiles("#file", { name: "test.png", mimeType: "image/png", buffer: png });
await page.waitForTimeout(800);
const size = await page.evaluate(() => [document.querySelector("#view").width, document.querySelector("#view").height]);
check(size[0] === 1280 && size[1] === 889 && errors.length === 0, `image upload resizes the pipeline (${size.join("×")})`);

// traffic camera: fixed seed, about 12 s of simulated traffic
errors.length = 0;
await page.goto(`${BASE}/traffic.html?seed=11&lang=en`);
await page.waitForFunction(() => window.__traffic && window.__traffic.time > 12, null, { timeout: 300000, polling: 1000 });
const t = await page.evaluate(() => window.__traffic.stats);
console.log(`     plates ${t.platesOk}/${t.plates}, speed error ${(t.speedError * 100).toFixed(2)}% over ${t.measured} vehicles, crossings ${t.crossCaught}/${t.crossTruth}`);
check(errors.length === 0, "traffic page runs without errors" + (errors.length ? ": " + errors.join(" | ") : ""));
check(t.plates >= 4 && t.platesOk / t.plates >= 0.9, `plate reading ≥ 90% (${t.platesOk}/${t.plates})`);
check(t.measured >= 4 && t.speedError < 0.03, `speed error < 3% (${(t.speedError * 100).toFixed(2)}%)`);
if (SHOTS) await page.screenshot({ path: `${SHOTS}/traffic.png` });

// automatic calibration in the simulator: scored against ground truth
errors.length = 0;
await page.goto(`${BASE}/traffic.html?seed=7&autocal=1&lang=en`);
await page.waitForFunction(() => window.__traffic && window.__traffic.calibration === "auto" && window.__traffic.stats.measured >= 4, null, { timeout: 900000, polling: 1000 });
const sa = await page.evaluate(() => window.__traffic);
console.log(`     automatic calibration (simulator): speed error ${(sa.stats.speedError * 100).toFixed(2)}% over ${sa.stats.measured} vehicles, checks ${JSON.stringify(sa.autocal.checks)}`);
check(errors.length === 0, "automatic calibration in the simulator runs without errors" + (errors.length ? ": " + errors.join(" | ") : ""));
check(sa.stats.speedError < 0.05, `automatic calibration: speed error < 5% (${(sa.stats.speedError * 100).toFixed(2)}%)`);

// real footage: no ground truth, so check that speeds are plausible for a freeway
errors.length = 0;
await page.goto(`${BASE}/traffic.html?src=video&det=classic&lang=en`);
await page.waitForFunction(() => window.__traffic && window.__traffic.mode === "video" && window.__traffic.stats.measured >= 6, null, { timeout: 300000, polling: 1000 });
const v = await page.evaluate(() => window.__traffic.stats);
const mph = v.medianSpeed / 0.44704;
console.log(`     real footage: ${v.measured} vehicles, median ${mph.toFixed(1)} mph, ${v.towards} towards / ${v.away} away`);
check(errors.length === 0, "real footage runs without errors" + (errors.length ? ": " + errors.join(" | ") : ""));
check(mph > 45 && mph < 80, `median freeway speed is plausible (${mph.toFixed(1)} mph)`);
if (SHOTS) await page.screenshot({ path: `${SHOTS}/traffic-video.png` });

// live source: a registry camera fed from a local file (as the collector does), calibration from cameras.json
errors.length = 0;
await page.goto(`${BASE}/traffic.html?src=live&cam=test-i495&video=media/i495.webm&det=classic&lang=en`);
await page.waitForFunction(() => window.__traffic && window.__traffic.mode === "live" && window.__traffic.stats.measured >= 6 && window.__traffic.mediaSeconds > 5, null, { timeout: 300000, polling: 1000 });
const lv = await page.evaluate(() => ({ ...window.__traffic, speeds: window.__traffic.vehicles().map((v) => v.speed) }));
const lmph = lv.stats.medianSpeed / 0.44704;
console.log(`     live (test camera): ${lv.stats.measured} measured of ${lv.stats.tracks} tracks, median ${lmph.toFixed(1)} mph, ${lv.mediaSeconds.toFixed(1)} s analysed, match ${lv.moved.score?.toFixed(2)}`);
check(errors.length === 0, "live source runs without errors" + (errors.length ? ": " + errors.join(" | ") : ""));
check(lv.moved.value === false && lv.streamOk === true, "live source: camera not moved, stream ok");
check(lv.moved.at && lv.moved.at.scale === 1 && Math.abs(lv.moved.at.dx) <= 2 && Math.abs(lv.moved.at.dy) <= 2 && lv.moved.at.score > 0.15 && lv.detectorNote == null, `the view check publishes where the picture lined up, for the collector's log (${JSON.stringify(lv.moved.at)})`);
check(lmph > 45 && lmph < 80, `live median speed is plausible (${lmph.toFixed(1)} mph)`);
check(lv.stats.tracks >= lv.stats.measured && lv.mediaSeconds > 5, "live source counts tracks and analysed seconds");
{
  // the slider is the speeding threshold: it starts at the posted limit + 10 mph and applies at once
  const posted = await page.evaluate(async () => (await (await fetch("cameras.json")).json()).cameras.find((c) => c.id === "test-i495").postedMph);
  const label = await page.locator(".param span[data-t=limit]").textContent();
  const start = Number(await page.locator("#limit").inputValue());
  check(label === "Speeding threshold" && start === Math.min(85, Math.max(50, posted + 10)), `the slider is the speeding threshold, starting 10 mph over the posted limit (${label}, ${start} for ${posted})`);
  const setLimit = (v) => page.evaluate((v) => { const el = document.querySelector("#limit"); el.value = String(v); el.dispatchEvent(new Event("input")); }, v);
  const speeding = () => page.evaluate(() => [...document.querySelectorAll("#log li")].filter((li) => /Speeding/i.test(li.textContent)).length);
  const over = (mph) => page.evaluate((mph) => window.__traffic.vehicles().filter((v) => v.speed > mph * 0.44704).length, mph);
  await setLimit(50);
  const low = await speeding(), lowWant = await over(50);
  await setLimit(85);
  const high = await speeding(), highWant = await over(85);
  check(lowWant > 0 && low === Math.min(lowWant, 40) && high === highWant, `moving the threshold re-checks vehicles already measured (50 mph: ${low} of ${lowWant}, 85 mph: ${high} of ${highWant})`);
  const how = await page.locator(".how").innerText();
  check(/neural network/.test(how) && !/plate OCR|Read the plate/.test(how) && /no plate is read/.test(how), "a live camera's How it works describes the network and says no plate is read");
}
{
  const hourly = page.locator("#hourly");
  const txt = (await hourly.isVisible()) ? await hourly.textContent() : "";
  check(/61\.3 mph/.test(txt) && /85 vehicles/.test(txt) && /63\.2 mph/.test(txt), `the camera's hourly results from Traffic Watch are shown without waiting (${txt.slice(0, 120)})`);
  check(/\(Dec 10, 2:17 PM PT\)/.test(txt), "their time is the camera's (Pacific), named as on Traffic Watch, not the visitor's");
}

// a calibration that throws (a stack overflow on a wide view, found on a live camera) must end as a
// failed attempt: it used to be tried again on every frame, with the page stuck on "calibrating"
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const p = await ctx.newPage();
  await p.route("**/traffic-watch/data/**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
  await p.route("**/src/traffic/autocal.js", (r) => r.fulfill({ status: 200, contentType: "text/javascript", body: "export function autoCalibrate() { throw new RangeError('Maximum call stack size exceeded'); }" }));
  await p.goto(`${BASE}/traffic.html?src=live&cam=d7-301&video=media/i495.webm&det=classic&lang=en`);
  await p.waitForFunction(() => window.__traffic && window.__traffic.notice === "camAutoFail", null, { timeout: 300000, polling: 500 }).catch(() => {}); // a slow machine plays the 30 s clip slowed down
  const t = await p.evaluate(() => ({ notice: window.__traffic?.notice, reason: window.__traffic?.autocal?.reason, ok: window.__traffic?.autocal?.ok }));
  check(t.notice === "camAutoFail" && t.reason === "error" && t.ok === false, `a calibration that throws ends as a failed attempt (${t.notice}, ${t.reason})`);
  await ctx.close();
}

// a view that matches again while the page is calibrating (the check missed a few times in hard
// light, then passed) must be measured at once: the page used to go on calibrating for up to two
// minutes, and a collector's window lost that time ("playback stalled after 57 of 180 s")
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const p = await ctx.newPage();
  await p.addInitScript(() => { window.__forceMoved = true; });
  await p.route("**/traffic-watch/data/**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
  // the page's own view check, made to say "moved" while the test holds the flag
  await p.route("**/src/traffic/live.js", async (r) => {
    const src = await (await r.fetch()).text();
    if (!src.includes("export function viewCheck(")) throw new Error("live.js: viewCheck not found");
    const body = src.replace("export function viewCheck(", "function viewCheckReal(") +
      "\nexport function viewCheck(ref, cur, w, h) { const r = viewCheckReal(ref, cur, w, h); return globalThis.__forceMoved ? { ...r, moved: true } : r; }\n";
    await r.fulfill({ status: 200, contentType: "text/javascript", body });
  });
  await p.goto(`${BASE}/traffic.html?src=live&cam=test-i495&video=media/i495.webm&det=classic&lang=en`);
  await p.waitForFunction(() => window.__traffic && window.__traffic.calibration === "calibrating", null, { timeout: 180000, polling: 250 }).catch(() => {});
  const before = await p.evaluate(() => ({ cal: window.__traffic?.calibration, time: window.__traffic?.time }));
  const after = await p.evaluate(async () => {
    window.__forceMoved = false;
    window.__traffic.checkNow();
    await new Promise((r) => setTimeout(r, 4000));
    const t = window.__traffic;
    return { cal: t.calibration, moved: t.moved.value, notice: t.notice, calibratedAt: t.calibratedAt, time: t.time, media: t.mediaSeconds };
  });
  check(before.cal === "calibrating" && after.cal === "registry" && after.moved === false && after.notice === null && after.calibratedAt > 3 && after.media > 0 && after.media <= after.time - after.calibratedAt + 0.5,
    `a known view that matches again while calibrating is measured at once (${before.cal} at ${before.time?.toFixed(1)} s → ${after.cal}, measuring from ${after.calibratedAt?.toFixed(1)} s, ${after.media?.toFixed(1)} s measured by ${after.time?.toFixed(1)} s)`);
  await ctx.close();
}

// automatic calibration on the same clip: the registry points and the bundled background are
// ignored. The clip is calibrated on its first pass and measured on a second one. The geometry is
// compared with the hand calibration directly (its 3 dash cycles and its lane, measured through
// the automatic one). Speeds are only checked for plausibility: on a 30 s clip the two passes
// time different vehicles (2 to 8 of them), and their medians differ by up to 13% with the same geometry
errors.length = 0;
await page.goto(`${BASE}/traffic.html?src=live&cam=test-i495&video=media/i495.webm&det=classic&autocal=1&lang=en`);
// The wait also ends when the clip has ended without a calibration: nothing more would happen then,
// and the check below says why (this used to hang for the full 15 minutes instead)
await page.waitForFunction(() => {
  const t = window.__traffic, v = document.querySelector("video");
  if (!t || !v) return false;
  if (t.calibration === "auto" && v.currentTime < 5) window.__replayed = true;
  // over several polls: the last attempt runs in the "ended" handler, a moment after the flag is set
  window.__gaveUp = v.ended && !window.__replayed && t.calibration !== "auto" ? (window.__gaveUp || 0) + 1 : 0;
  return (window.__replayed && v.ended) || window.__gaveUp >= 4;
}, null, { timeout: 900000, polling: 500 });
const ac = await page.evaluate(() => window.__traffic);
const amph = ac.stats.medianSpeed / 0.44704;
check(ac.calibration === "auto", `the clip is calibrated automatically on its first pass (${ac.calibration}${ac.autocal && !ac.autocal.ok ? `: ${ac.autocal.reason}, ${JSON.stringify(ac.autocal.checks)}` : ""})`);
if (ac.calibration === "auto") {
  const { homography, applyHomography } = await import("../src/traffic/vision.js");
  const L = ac.calibrationPoints.cycles * ac.calibrationPoints.dashCycleM, m = ac.calibrationPoints.laneM;
  const H = homography(ac.calibrationPoints.points, [[0, 0], [m, 0], [m, L], [0, L]]);
  const hand = [[620, 482], [727.5, 481], [540.5, 347], [487.5, 347]].map(([x, y]) => applyHomography(H, x, y)); // cameras.json test-i495
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const along = (dist(hand[0], hand[3]) + dist(hand[1], hand[2])) / 2, across = dist(hand[0], hand[1]);
  console.log(`     automatic calibration (test camera): hand 36.58 m → ${along.toFixed(2)} m, lane 3.66 m → ${across.toFixed(2)} m; median ${amph.toFixed(1)} mph (${ac.stats.measured}) vs ${lmph.toFixed(1)} by hand; checks ${JSON.stringify(ac.autocal.checks)}`);
  check(errors.length === 0, "automatic calibration runs without errors" + (errors.length ? ": " + errors.join(" | ") : ""));
  check(Math.abs(along / 36.576 - 1) < 0.04 && Math.abs(across / 3.6576 - 1) < 0.04, `automatic calibration agrees with the hand calibration within 4% (${along.toFixed(2)} m, ${across.toFixed(2)} m)`);
  check(ac.stats.measured >= 2 && amph > 45 && amph < 80, `automatic calibration measures plausible speeds (${amph.toFixed(1)} mph over ${ac.stats.measured})`);
  check(ac.calibratedAt === 0 && ac.preset && ac.preset.cal && typeof ac.preset.ref === "string", "the learned view is published for the collector to keep, and the replayed pass measures from the start");
  // handed back with ?presets=, the learned view is recognised at once: no second calibration
  errors.length = 0;
  await page.route("**/__presets.json", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ "test-i495": [ac.preset] }) }));
  await page.goto(`${BASE}/traffic.html?src=live&cam=test-i495&video=media/i495.webm&det=classic&autocal=1&presets=__presets.json&lang=en`);
  await page.waitForFunction(() => window.__traffic && window.__traffic.mode === "live" && window.__traffic.time > 8, null, { timeout: 120000, polling: 500 });
  const pr = await page.evaluate(() => window.__traffic);
  check(errors.length === 0 && pr.calibration === "auto" && !pr.autocal && pr.mediaSeconds > 4, `a learned view handed back with ?presets= is used at once (${pr.calibration}, ${pr.mediaSeconds.toFixed(1)} s analysed)`);
  await page.unroute("**/__presets.json");
}
if (SHOTS) await page.screenshot({ path: `${SHOTS}/traffic-live.png` });

// the neural network detector, forced (a slow machine would otherwise fall back): the recording is
// slowed to its pace, so the result does not depend on how fast this machine is. WebGL is emulated
// here, so the network runs on the CPU (WebAssembly)
errors.length = 0;
await page.goto(`${BASE}/traffic.html?src=live&cam=test-i495&video=media/i495.webm&det=nn&lang=en`);
// eight vehicles or the end of the clip, whichever comes first: the median of the first three alone
// swung between 62 and 82 mph from one machine to the next
await page.waitForFunction(() => {
  const t = window.__traffic, v = document.querySelector("video");
  return t && t.mode === "live" && t.detector === "nn" && (t.stats.measured >= 8 || (v && v.ended && t.stats.measured >= 1));
}, null, { timeout: 900000, polling: 2000 });
const nv = await page.evaluate(() => window.__traffic);
const nmph = nv.stats.medianSpeed / 0.44704;
console.log(`     network: ${nv.stats.measured} measured of ${nv.stats.tracks} tracks, median ${nmph.toFixed(1)} mph, ${nv.mediaSeconds.toFixed(1)} s analysed`);
check(errors.length === 0, "network detector runs without errors" + (errors.length ? ": " + errors.join(" | ") : ""));
check(nv.stats.measured >= 3 && nmph > 45 && nmph < 80, `network: median speed is plausible (${nmph.toFixed(1)} mph over ${nv.stats.measured})`);
if (SHOTS) await page.screenshot({ path: `${SHOTS}/traffic-nn.png` });

// the same network on the GPU engine (phones and computers with a GPU); slow here, where WebGL is emulated
errors.length = 0;
await page.goto(`${BASE}/traffic.html?src=live&cam=test-i495&video=media/i495.webm&det=nn&nnb=gpu&debug=1&lang=en`);
await page.waitForFunction(() => window.__traffic && window.__traffic.detector === "nn" && window.__lensDebug().tracker.tracks.length > 0, null, { timeout: 300000, polling: 2000 });
const gpu = await page.evaluate(() => document.querySelector("#debug").textContent);
check(errors.length === 0 && /network on the GPU/.test(gpu), "the GPU network engine runs and finds vehicles" + (errors.length ? ": " + errors.join(" | ") : ""));

// a camera whose calibrated size does not match the feed must refuse to measure
errors.length = 0;
await page.goto(`${BASE}/traffic.html?src=live&cam=d7-301&video=media/i495.webm&lang=en`);
await page.waitForFunction(() => window.__traffic && window.__traffic.mode === "live" && window.__traffic.moved.value, null, { timeout: 60000, polling: 500 });
await page.waitForTimeout(10000);
const mv = await page.evaluate(() => window.__traffic);
check(mv.moved.reason === "size" && mv.moved.ever && mv.stats.measured === 0 && mv.mediaSeconds === 0, `size mismatch counts as moved and measures nothing (${mv.moved.reason}, ${mv.stats.measured})`);
check(mv.notice === "calibrating" && mv.calibration === "calibrating" && mv.shown > 5, `an unknown view starts calibrating itself, says so, and the live picture keeps updating (${mv.notice}, shown ${mv.shown?.toFixed(1)} s)`);

// a camera whose reference thumbnail cannot be loaded must not measure blind
errors.length = 0;
await page.route("**/media/cams/test-i495.gray", (r) => r.fulfill({ status: 404, body: "" }));
await page.goto(`${BASE}/traffic.html?src=live&cam=test-i495&video=media/i495.webm&lang=en`);
await page.waitForFunction(() => window.__traffic && window.__traffic.mode === "live" && window.__traffic.time > 8, null, { timeout: 120000, polling: 500 });
const nr = await page.evaluate(() => window.__traffic);
check(nr.moved.reason === "reference" && nr.moved.ever && nr.stats.measured === 0 && nr.mediaSeconds === 0, `missing reference counts as moved and measures nothing (${nr.moved.reason}, ${nr.stats.measured})`);
check(nr.notice === "camRef", `a missing reference is reported as such, not as a turned camera (${nr.notice})`);
await page.unroute("**/media/cams/test-i495.gray");

// a browser that plays the feed but will not let the page read its pixels (some Safari
// versions): the thumbnail comes back blank. That is reported as unreadable, not as turned away.
errors.length = 0;
const blank = await browser.newPage();
await blank.addInitScript(() => {
  const get = CanvasRenderingContext2D.prototype.getImageData;
  CanvasRenderingContext2D.prototype.getImageData = function (...a) { const d = get.apply(this, a); if (this.canvas.width === 160) d.data.fill(0); return d; };
});
await blank.goto(`${BASE}/traffic.html?src=live&cam=test-i495&video=media/i495.webm&lang=en`);
await blank.waitForFunction(() => window.__traffic && window.__traffic.mode === "live" && window.__traffic.time > 8, null, { timeout: 120000, polling: 500 });
const bl = await blank.evaluate(() => window.__traffic);
check(bl.moved.reason === "blank" && bl.notice === "camBlank" && bl.stats.measured === 0 && bl.mediaSeconds === 0, `an unreadable picture is reported as such and measures nothing (${bl.moved.reason}, ${bl.notice})`);
await blank.close();

// a decoder that is still warming up hands over a few black frames first: the check must try
// again within seconds, not wait the usual 30 s, and then measure as normal
errors.length = 0;
const warm = await browser.newPage();
await warm.addInitScript(() => {
  let left = 2;
  const get = CanvasRenderingContext2D.prototype.getImageData;
  CanvasRenderingContext2D.prototype.getImageData = function (...a) { const d = get.apply(this, a); if (this.canvas.width === 160 && left > 0) { left--; d.data.fill(0); } return d; };
});
// (with the background detector: the network's download and warm-up would add its own delay, which
// depends on the machine and is not what this is about)
await warm.goto(`${BASE}/traffic.html?src=live&cam=test-i495&video=media/i495.webm&det=classic&lang=en`);
await warm.waitForFunction(() => window.__traffic && window.__traffic.mode === "live" && window.__traffic.moved.value === false && window.__traffic.mediaSeconds > 0.5, null, { timeout: 120000, polling: 250 });
const wm = await warm.evaluate(() => window.__traffic);
check(wm.moved.ever && wm.time < 15, `black frames while the decoder warms up are re-checked within seconds: measuring from ${wm.time.toFixed(1)} s (was 30+ s)`);
await warm.close();

// one view check that does not match (light, shadows, a passing truck) is not a moved camera: it
// is checked again within seconds, and only three misses in a row start a calibration
errors.length = 0;
const flick = await browser.newPage();
await flick.addInitScript(() => {
  window.__scramble = 0;
  const get = CanvasRenderingContext2D.prototype.getImageData;
  CanvasRenderingContext2D.prototype.getImageData = function (...a) {
    const d = get.apply(this, a);
    if (this.canvas.width === 160 && window.__scramble > 0) { window.__scramble--; let r = 7; for (let i = 0; i < d.data.length; i++) d.data[i] = (r = (r * 1103515245 + 12345) & 0x7fffffff) & 255; }
    return d;
  };
});
await flick.goto(`${BASE}/traffic.html?src=live&cam=test-i495&video=media/i495.webm&lang=en`);
await flick.waitForFunction(() => window.__traffic && window.__traffic.mode === "live" && window.__traffic.mediaSeconds > 1, null, { timeout: 120000, polling: 250 });
const once = await flick.evaluate(() => { window.__scramble = 1; return window.__traffic.checkNow(); });
await flick.waitForTimeout(5000);
const fl = await flick.evaluate(() => window.__traffic);
check(errors.length === 0 && once.value === false && fl.calibration === "registry" && !fl.moved.ever, `a single mismatched view check neither stops measuring nor starts a calibration (${fl.calibration}, moved ${fl.moved.ever})`);
await flick.evaluate(() => { window.__scramble = 99; window.__traffic.checkNow(); });
await flick.waitForFunction(() => window.__traffic.calibration === "calibrating", null, { timeout: 30000, polling: 250 }).catch(() => {});
check((await flick.evaluate(() => window.__traffic.calibration)) === "calibrating", "a view that keeps not matching starts the automatic calibration");
await flick.close();

// the collector asks for a last view check when its window ends
await page.goto(`${BASE}/traffic.html?src=live&cam=test-i495&video=media/i495.webm&lang=en`);
await page.waitForFunction(() => window.__traffic && window.__traffic.mode === "live" && window.__traffic.mediaSeconds > 1, null, { timeout: 120000, polling: 500 });
const now = await page.evaluate(() => window.__traffic.checkNow());
check(now && now.value === false && now.score > 0.3, `checkNow re-checks the view on demand (${now && now.score})`);

await browser.close();
process.exit(failed ? 1 : 0);
