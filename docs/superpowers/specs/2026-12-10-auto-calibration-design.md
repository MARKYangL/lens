# Automatic calibration: design

## Intent

Live Caltrans cameras are pan-tilt-zoom. Operators move them between presets, and each
camera has one hand-made calibration, so the page (and Traffic Watch) stops measuring
whenever a camera is on another view. On 2026-12-10 the I-105 camera was zoomed out and
panned for hours: the picture was full of traffic and nothing was measured.

Goal: when the view does not match a known calibration, Lens works out a calibration from
the picture itself (the road's lane markings and the traffic on it), checks it, and
measures again, clearly marked as automatic. It is also a portfolio piece: recovering the
camera's road geometry from traffic is a real computer-vision problem.

## Goals

- Automatic calibration of one carriageway from about one to two minutes of live video,
  with no input from the viewer.
- Output in the existing calibration format (four image points on two adjacent lane lines,
  `cycles`, `dashCycleM`, `laneM`, `roi`), so the rest of the pipeline is unchanged.
- Self-checks that reject a doubtful calibration: then the camera stays "not measuring",
  as today. A wrong number is worse than no number.
- Measured accuracy, stated in the README:
  - simulation (ground truth known): median speed error under 5 %;
  - the bundled I-495 clip: auto-calibrated median speed within 5 % of the hand calibration;
  - the I-105 camera's current preset: a calibration that passes its self-checks.
- Measurements from an automatic calibration are labelled as such on the page, and in
  Traffic Watch records and dashboard.

## Non-goals

Several carriageways per view (v1 calibrates the one with the most traffic and clearest
markings), curved roads, cameras without visible dashed lane lines, focal-length or lens
distortion estimates, and automatic calibration of the "Real footage" clip in the UI
(it is used only as a test).

## Anti-goals

- Silently mixing automatic and hand calibrations in the statistics.
- Storing any real picture. Frames, the background model and thumbnails stay in memory;
  the only thing kept is, on the viewer's own device, a learned preset (a 160 px gray
  reference thumbnail plus the calibration points), the same kind of thumbnail the
  registry already holds. Plates are never read.

## Approach considered and chosen

Discussed in conversation: adding a hand-made second preset is quicker and exactly as
accurate, but only covers views seen before; automatic calibration covers any view at
some loss of accuracy. The user chose automatic calibration.

## How (decided)

All new logic in `src/traffic/autocal.js` as pure functions on typed arrays, unit-tested
with synthetic pictures rendered from known homographies.

1. **Calibrating state.** When the view check fails, the page enters "calibrating" instead
   of "not measuring": detection and tracking run, speeds are not computed or shown, and
   the notice says "Calibrating automatically… (n s)".
2. **Empty road.** The detector's background model, read back at reduced resolution, is
   the car-free picture the markings are found on.
3. **Vanishing point** of the road from vehicle tracks: each track is a line in the image;
   the point that most tracks pass near (RANSAC, then least squares) is where the lanes
   meet.
4. **Lane lines** are rays from the vanishing point. A ridge filter on the empty road
   picks out thin bright stripes; summing it along each ray gives a profile whose peaks
   are lane lines. Only rays inside the area the tracks swept count.
5. **Dash spacing.** Along a dashed lane line the image position maps to road distance by
   a 1-D projective map whose vanishing point is known, so one unknown scale remains.
   It is found by fitting a periodic dash pattern (period = `dashCycleM`, the state
   standard from the registry) to the brightness profile along the line.
6. **Four points** on two adjacent lane lines, some whole number of dash cycles apart, then
   go through the existing homography code. `roi` comes from the lateral extent of the
   tracks.
7. **Self-checks**, all of which must pass:
   - widths of all detected lanes within 10 % of `laneM`;
   - the dash period found on each of the two lines agrees within 5 %;
   - median vehicle width at the base 1.5–2.2 m;
   - the tracks run along the lanes (median angle under 5°).
   Otherwise the result is discarded and calibration retries after more video, up to
   three times, then the camera is "not measuring" with the reason.
8. **Presets learned.** A passed automatic calibration is saved on the device with the
   view's gray thumbnail as its reference, so returning to that preset matches at once
   instead of calibrating again.
9. **Labelling.** The notice shows "Automatic calibration"; `window.__traffic` reports
   `calibration: "auto" | "registry"`. Traffic Watch stores it per record, and the
   dashboard shows automatic windows distinctly (and the Methods page says how).

## Settled after the builder check (author's calls)

- **Start and stop.** Calibration starts when the view check fails on the scene or on the
  frame size, not when the reference is missing or the picture is unreadable (those are
  not a new view). After three failed attempts the camera is "not measuring" until the
  view check result changes, or for 10 minutes, then it tries again. If the registry view
  and a learned preset both match, the registry wins.
- **Lane lines.** A dashed line next to a solid line (edge, carpool or barrier line) is
  enough: the dashes give the scale along the road, `laneM` between the two rays gives it
  across. The "two dash periods agree" check applies only when two dashed lines are
  found.
- **Which carriageway and direction.** The carriageway with the most tracks crossing
  clear markings. Its direction of flow comes from the tracks (towards or away), not from
  the registry; the posted limit stays the camera's.
- **Traffic Watch.** Learned presets (a 160 px gray thumbnail plus points per camera,
  the same kind of data the registry already holds) are committed to the `data` branch
  and handed to Lens at the start of each run, so a preset is calibrated once, not every
  hour. A window that ends while still calibrating is recorded as skipped with a new
  reason, `calibrating`. Automatic windows are included in the charts and medians but
  marked (record field `calibration`), and the card and Methods page state the share and
  the accuracy.
- **Simulation test.** The existing simulator and its README figures stay as they are.
  A test hook (`?autocal=1`) makes the simulated camera ignore its built-in calibration
  and calibrate itself, with `dashCycleM` set to the simulator's own 12 m; one dashed
  line plus solid lines is exactly the dashed-plus-solid case above.
- **Evidence.** I-495: the automatic pipeline learns its own background from the clip
  (the bundled median image is not used), then is compared with the hand calibration.
  I-105: one live run, written up in the README as numbers only; Traffic Watch records
  then show it over time. No real footage is committed.

## Tests

- Unit (node): vanishing point from synthetic tracks with noise and outliers; lane rays
  from a rendered road; dash scale fit; full pipeline on a synthetic road from a known
  homography (recovered points within 2 % of road distance); every self-check rejecting
  a bad case.
- End-to-end: simulation with a deliberately wrong registry view, auto-calibrated speeds
  against ground truth; the I-495 clip, auto against hand calibration; the "calibrating"
  notice and the label.

## Left to the builder

Ridge filter, profile resolution, RANSAC parameters, how much video before the first
attempt (within one to two minutes), background read-back resolution, the storage key
and format of learned presets, and the dashboard's visual treatment of automatic windows.

## Delivery

Lens first (feature, tests, both READMEs and the page's English and Chinese strings),
then Traffic Watch (record field, dashboard, Methods page, both READMEs).
