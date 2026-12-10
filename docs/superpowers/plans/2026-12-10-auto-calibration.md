# Automatic calibration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a live camera's view matches no calibration, Lens calibrates itself from the empty road and the traffic, checks the result, and measures again, labelled as automatic.

**Architecture:** Pure geometry in a new `src/traffic/autocal.js` (typed arrays in, plain objects out, unit-tested in node on synthetic pictures). `detector.js` gains a background read-back; `traffic.js` gains a "calibrating" state that feeds tracks and the background to `autocal.js` and installs the result through the existing `useCalibration`. Traffic Watch then carries learned presets and a `calibration` field.

**Tech Stack:** Plain ES modules, WebGL2 (existing), node:test, Playwright e2e (existing).

**Spec:** `docs/superpowers/specs/2026-12-10-auto-calibration-design.md`

## Global Constraints

- No real picture is ever written to disk or committed; 160 px gray thumbnails only.
- Output format = registry calibration: `points` (4 image points mapping to road `(0,0),(laneM,0),(laneM,L),(0,L)`, X to the right in the image, Z away from the camera), `cycles`, `dashCycleM`, `laneM`, `roi.x`.
- A calibration that fails any self-check is never used to measure.
- English-only comments and docs; README.md and README.zh-CN.md change together; page strings in en and zh.
- Commits as the repository owner, no AI mention.
- Zero dependencies, no build step (Lens).

## Review Focus

1. Camera roll: equal-depth points are assumed to share an image row (level camera). A tilted horizon must make the self-checks fail, not produce a skewed calibration.
2. A road with no dashed line in view: calibration must give up with a reason, never guess a scale.
3. Two carriageways in view (I-105): the chosen lane rays must all belong to the carriageway the tracks used.
4. Night: the background is dark and markings faint; low ridge contrast must fail the checks rather than lock onto headlight streaks.
5. A learned preset that later stops matching must not be used (the view check still runs every 30 s).

---

### Task 1: Vanishing point from tracks

**Files:** Create `src/traffic/autocal.js`; Test `tests/autocal.test.mjs`

**Interfaces:**
- Produces: `vanishingPoint(segments: {x0,y0,x1,y1}[], { iterations = 200, tolerance = 3, rnd = Math.random }) -> { x, y, inliers: number } | null` — RANSAC on pairs of segment lines, then least-squares refinement on inliers (distance of the point to each line under `tolerance` px). `null` with fewer than 6 segments or under 50 % inliers.

- [ ] Write tests: 20 synthetic segments through (640, 80) with ±1 px noise plus 6 random outliers → result within 4 px; 4 segments → null; parallel segments only → null.
- [ ] Run `node --test tests/autocal.test.mjs`, expect FAIL (no module).
- [ ] Implement; run, expect PASS. Commit.

### Task 2: Lane rays on the empty road

**Files:** Modify `src/traffic/autocal.js`; Test `tests/autocal.test.mjs`

**Interfaces:**
- Produces: `ridgeResponse(gray: Uint8Array, w, h) -> Float32Array` (thin bright stripe vs its horizontal neighbourhood, scale grows with y below the vanishing point is not needed: use 3 fixed widths, max response).
- Produces: `laneRays(ridge, w, h, vp, { region: [xMin, xMax] at the bottom row, minStrength }) -> { angle, x: bottom-row x, strength, dashed: boolean, profile: Float32Array }[]` sorted by `x`. A ray is dashed when its profile along the ray alternates (on-fraction between 0.15 and 0.6).
- Test helper (in the test file): `renderRoad({ f, h, y0, cx, lines: [{X, dash: [len, period] | null}], W, H })` draws a gray road from the scene's pinhole model.

- [ ] Tests: rendered road with lines at X = −5.55, −1.97, 1.85, 5.4 (one dashed) → 4 rays, right x within 3 px of projection, only the dashed one `dashed`; a road with no lines → [].
- [ ] FAIL, implement, PASS, commit.

### Task 3: Scale along a dashed line

**Interfaces:**
- Produces: `dashScale(profile: Float32Array /* indexed by image distance s from the vp, 1 px steps */, cycleM: number) -> { k, phase, quality } | null` — resample in u = 1/s (linear in road distance), find the period by autocorrelation, `k = cycleM / periodU`, so `Z = k / s`. `quality` = normalised autocorrelation peak; null under 0.3.
- [ ] Tests: profile of dashes 3 m every 12 m seen from the scene camera → k within 2 % of truth; a solid line profile → null; noise → null.
- [ ] FAIL, implement, PASS, commit.

### Task 4: Calibration with self-checks

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces: `autoCalibrate({ gray, w, h, tracks: { boxes: {x0,y0,x1,y1,t}[] }[], laneM, cycleM }) -> { ok: true, cal: { points, cycles, dashCycleM, laneM, roi: { x: [a, b] } }, flow: "towards" | "away" | null, checks } | { ok: false, reason: "tracks" | "vanishing" | "lines" | "dashes" | "checks", checks }`.
- Checks (each recorded in `checks` with its value): lane spacings within 10 % of `laneM`; dash periods of two dashed lines within 5 % (only if two); median vehicle base width 1.5–2.2 m; median track angle to the nearest lane ray under 5°.
- [ ] Tests: full synthetic road + synthetic tracks → `ok`, points map to road coordinates within 2 % of road distance at 20–60 m; a camera rolled 4° → `ok: false`; lane width scaled ×1.3 by a wrong `laneM` → `ok: false, reason: "checks"`; no dashed line → `reason: "dashes"`.
- [ ] FAIL, implement, PASS, commit.

### Task 5: Calibrating state in the page

**Files:** Modify `src/traffic/detector.js` (add `readBackground(width) -> { gray, w, h }`), `src/traffic/traffic.js`, `src/traffic/strings.js`; Test `tests/e2e.mjs`

- Behaviour: on view check failure with reason `scene` or `size` (and in sim with `?autocal=1`), enter calibrating: detection and tracking run, nothing is measured; after 60 s of tracks (retry at 120 s and 180 s) call `autoCalibrate`; on success `useCalibration(result)`, `live.calibration = "auto"`, save a preset `{ cam, ref160, cal }` in localStorage, resume measuring. Learned presets are tried by the view check after the registry view. `window.__traffic.calibration` is `"registry" | "auto" | "calibrating" | null`. Notices `calibrating` ("Calibrating automatically… {n} s") and `autoCal` ("Automatic calibration") in en and zh.
- [ ] E2E (write first): sim `?autocal=1&seed=7` → calibration `auto` within 120 s and median speed error vs ground truth under 5 %; `?src=live&cam=test-i495&video=media/i495.webm&autocal=1` (ignores registry points and the bundled background) → `auto`, median speed within 5 % of the hand-calibrated run measured earlier in the same test file.
- [ ] Run the new e2e checks alone, expect FAIL; implement; PASS; full `npm test` and full e2e; commit.

### Task 6: README and live evidence

- [ ] One live run on the I-105 camera's current preset: record the checks and the resulting median speed (numbers only).
- [ ] README.md and README.zh-CN.md: an "Automatic calibration" section with method, measured accuracy (Task 5 numbers) and the I-105 run; strings already in Task 5. Commit and push; verify Pages and CI.

### Task 7: Traffic Watch

**Files (repo traffic-watch):** `collector/src/run.ts`, `collector/src/records.ts`, `collector/src/main.ts`, `web/src/*`, both READMEs.

- Lens accepts `?presets=<url>`; the collector writes learned presets from `window.__traffic.preset` to `data/presets.json` on the data branch and passes it on the next run. Record field `calibration: "registry" | "auto"`; new skip reason `calibrating`. Dashboard marks automatic windows and states their share; Methods page explains.
- [ ] Tests first (vitest: records with `calibration`, `calibrating` reason, presets round-trip); implement; tsc, vitest, build, e2e; commit and push.
