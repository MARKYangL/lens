# Lens

English | [简体中文](README.zh-CN.md)

**Real-time GPU image processing in the browser.** Point it at your camera, an image or a video and stack filters: edge detection, oil paint, cartoon, thermal, halftone and more. A second page turns the same engine into a **roadside traffic camera** that tracks vehicles, measures their speed and reads licence plates. Everything runs locally on the GPU through WebGL2.

**Live demo: https://markyangl.github.io/lens/** · **Traffic camera: https://markyangl.github.io/lens/traffic.html**

![Lens: the demo scene, original on the left and the cartoon filter on the right](og.png)

- **11 filters, freely stackable.** Reorder them, toggle them and tune each parameter live.
- **Sources:** four demo scenes drawn in code (a lake, a pixel-art game level, a rainy neon city, a sakura street at dusk; all original), webcam, image or video upload. You can also drag and drop or paste an image. `?scene=pixel` opens a scene.
- **Showcase tour.** `?tour=1` steps through the scenes and presets, 2 s each, with the before/after split sweeping, until you touch anything. `tools/record-tour.mjs` records it frame by frame on a manual clock into the 14 s clip the personal site plays.
- **Before/after split view.** Drag the divider across the frame.
- **CPU vs GPU benchmark** on the current frame, with an automatic check that both produce the same pixels.
- **Live histogram and HUD:** FPS, GPU time (where the browser exposes timer queries), resolution and pass count.
- **Shareable pipelines.** The whole filter stack lives in the URL, e.g. [`#sobel(strength=2.2,color=1)|thermal`](https://markyangl.github.io/lens/#sobel(strength=2.2,color=1)|thermal).
- **Zero dependencies and no build step.** Plain ES modules, about 4,900 lines of JavaScript. The one compiled piece, the network's WebAssembly kernels, is committed with its C source and build script. The live-camera page lazy-loads a vendored copy of hls.js, and only in browsers without native HLS.
- **Private by design.** Frames never leave the device.

## Filters

| Filter | Passes | Technique |
|---|---|---|
| Grayscale | 1 | Rec. 709 luminance |
| Gaussian blur | 2 | Separable convolution, kernel radius 3σ |
| Unsharp mask | 3 | Blur, then `orig + (orig − blur) · amount`, reading the filter input through a second sampler |
| Sobel edges | 1 | 3×3 gradient; optional hue from gradient direction |
| Canny edges | 5 | Blur → gradient magnitude and direction → non-maximum suppression → double threshold with hysteresis |
| Cartoon | 3 | Two bilateral passes (edge-preserving smoothing) → luminance posterization and ink lines |
| Oil paint | 1 | Kuwahara filter: mean of the lowest-variance quadrant |
| Pixelate | 1 | Block sampling |
| Halftone | 1 | Rotated 45° screen, dot radius from luminance |
| Thermal | 1 | Luminance mapped to an "iron" palette |
| RGB glitch | 1 | Time-varying band displacement and channel split |

## Traffic camera

[`traffic.html`](https://markyangl.github.io/lens/traffic.html) is a small speed and lane enforcement camera, written from scratch with no computer-vision library. It has two sources:

- **Simulation:** a procedurally generated highway with ground truth, so every answer (speed, lane, plate) is scored.
- **Real footage:** a freeway filmed from an overpass ([credits](media/CREDITS.md)), calibrated from its lane markings. You can also load your own video and drag the calibration points onto your road.

```
frame ──GPU──► background model ─► |frame − bg| > τ ─► 2× max-pool ─► opening ─► closing ─► readPixels
                                                                                              │
      ┌───────────────────────────────────────────CPU───────────────────────────────────────────┘
      ▼
connected components ─► IoU tracker ─► calibration: distance, speed, lane ─► violations
                              │
                              └─► vehicle crop ─► plate: locate ─► Otsu ─► segment ─► template match + syntax
```

- **Motion detection on the GPU.** A per-pixel running-average background lives in a half-float texture (`RGBA16F`). It adapts quickly where the pixel matches the road and almost not at all where something moves, so passing cars do not burn in. The difference mask is max-pooled to half resolution and cleaned with an opening and a closing: six shader passes per frame, then one readback.
- **Tracking.** 4-connected components give one box per vehicle. A greedy IoU tracker links boxes across frames.
- **Speed from a calibrated camera.** The simulator renders through a pinhole model (focal length 1500 px, mounted 5 m above the road). Inverting it maps the bottom edge of a box, where the tyres touch the road, to a distance: `Z = f·h / (y − y₀)`. Speed is the least-squares slope of distance over time inside the 20–60 m zone, which averages out per-frame jitter.
- **Lane violations.** The same model gives each vehicle's lateral position. A crossing of the double yellow line counts once the vehicle has been clearly on one side for 5 frames, then clearly on the other, so box jitter cannot fake one. Changing lanes across the dashed line is legal and is not flagged.
- **Plate reading.** When a vehicle is close, its crop is searched for the window with the densest vertical edges (plates have a standard size, so the window size follows from the vehicle's width). The plate is binarised with Otsu's method. Character-sized dark components on a shared baseline become the characters; the border and the small state header are rejected by size. Each character is resampled to 12×20 and matched against glyphs rendered in the plate font by normalised cross-correlation. The plate syntax (digit, 3 letters, 3 digits) restricts each position, which removes 0/O, 1/I, 8/B and 5/S confusions. The most confident of several reads is kept.
- **Scored against ground truth.** The simulator knows every car's true plate, speed and lane changes. The detector never reads them; the page only uses them to score its answers.

### Real footage

The bundled clip is 30 s of I-495 near Bethesda, Maryland, filmed from the Bradley Blvd overpass. Getting from a simulator to real video took several extra pieces:

- **Stabilisation (offline).** The clip was shot handheld and drifts by about 28 px over 30 s, enough to make every lane marking look like motion. It was stabilised with ffmpeg's vid.stab in tripod mode (every frame locked to the first) and cropped. Phase correlation on the static top of the frame confirms that the remaining drift is under 1 px.
- **Calibration from lane markings.** There is no focal length or mounting height to work from, so the road is calibrated the way a deployed camera is. Four points are marked on the starts of dashes on two adjacent lane lines, three dash cycles apart. US standard markings make that a 12 ft × 120 ft rectangle (3.66 m × 36.58 m), and a homography maps every pixel on the road to metres. The four points were measured on a car-free median frame. A cross-ratio check confirms that the dashes are consecutive. Two dash pairs that were not used for the fit land within 0.1–0.2 m of where they should be.
- **Real light.** In full sun a shadow is lit only by the blue sky, so it is much darker than the road, bluer, and smooth. Pixels matching all three are removed, so vehicles are not merged with their shadows. The background comparison uses the 3×3 range around each pixel, which absorbs the last pixel of camera shake.
- **Night.** Headlights and tail lights light up the road around every car, and that glow joined neighbouring cars into one box with a wrong speed. Light changes the brightness and colour of a smooth surface but leaves it smooth; a vehicle brings edges. When the picture is dark (median brightness below 118 of 255, checked every 30 s), only changes with edges count as motion.
- **One vehicle per box.** A blob counts only where its base stands on a calibrated roadway (up to 250 m away), and only if the base is 0.7 m to 1.25 lanes wide: narrower is a lit lane marking or a fragment, wider is vehicles side by side. A blob more than 1.6 times taller than wide (1.25 at night) is vehicles one behind the other: it is cut at its thinnest row, where a bumper or a streak of reflected light joins them. At night the mask is closed less and opened once more, so reflections on the road do not bridge neighbouring cars. A box that has not moved in its last 10 frames and never moved before is not drawn. The live view draws only the boxes; the speed zone and calibration points are shown when calibrating a clip.
- **More than one road.** A camera can list other roads in view (`roads` in `cameras.json`), each calibrated like the main one; their vehicles are boxed and timed on screen, and only the main road feeds the statistics. None is listed at present: the elevated ramp beside I-105 / Sepulveda was tried and dropped, because its oncoming headlights at night gave more wrong boxes than right ones. A one-way main road (`flow`) rejects any vehicle measured going the other way.
- **Rejecting bad tracks.** A real vehicle's distance over time is a straight line. When boxes merge or split, the line breaks. A speed is reported only when the zone samples fit a line with an RMS error under 1 m. Live labels follow the same rule.

There is no ground truth for real traffic, so these speeds are estimates. In one pass of the clip, 46 vehicles were measured in both directions with a median of 65 mph. That is plausible: the posted limit is 55 mph and traffic flows above it. The e2e test checks that the median falls between 45 and 80 mph. Cars in adjacent lanes sometimes merge into one box; the residual test keeps those out of the measurements, but it is a real limit of background subtraction, and the reason real footage now uses the [neural network detector](#neural-network-detector). The plate reader is never run on real vehicles.

Video frames are processed as they are decoded. If the GPU cannot keep up with about 15 frames a second of video, the playback rate drops instead of frames being skipped (counted with `requestVideoFrameCallback`'s presented frames, so 15, 25 and 50 fps cameras all work). Time stamps come from the media clock, so speeds stay correct at any rate.

### Neural network detector

Background subtraction cannot see a car that stops, and at night it sees light. Real footage is therefore searched by a neural network, [YOLOX-Tiny](https://github.com/Megvii-BaseDetection/YOLOX) (Apache 2.0), running on the page's own WebGL2 engine with no inference library. The background detector remains as the fallback.

- **Converted model.** `tools/yolox/convert.py` turns the ONNX export into 102 operations and a 4.9 MB weight file. Each convolution is fused with its SiLU activation and residual add, the space-to-depth stem becomes one pass, and larger layers are quantised to int8 per output channel. A NumPy reference (`tools/yolox/reference.py`) reproduces the ONNX outputs. The quantised model finds the same boxes on test frames: 28 of 28 by day, 7 of 8 at night.
- **Engine.** Tensors live in `RGBA16F` textures with four channels per texel. Each layer is one fragment-shader pass that computes a convolution as 4×4 matrix products. Textures are pooled and reused after their last reader. Only the three detection heads are read back, through a pixel buffer behind a fence, so the page keeps playing while the GPU works. Outputs match the reference to within half-float error.
- **On the CPU too.** Where WebGL is emulated in software (servers without a GPU, some low-end machines), shaders are slow: about 1.9 s per detection. There the same model and weights run through convolution kernels written in C for WebAssembly SIMD (`src/nn/cpu.c`, 7 KB compiled). Each kernel computes 2 pixels × 16 output channels per step, loading 2 values and 4 weight vectors for 32 multiply-adds. They run in Web Workers. A cross-origin-isolated page gets one worker per core (up to 4) sharing one memory. Each worker computes a band of rows of every layer, and the workers meet at an `Atomics` barrier between layers. Outputs match the NumPy reference to 1e-5. A detection takes about 300 ms on one thread and 130–240 ms on four, against 1.9 s through the emulated GPU. The page picks the CPU when the WebGL renderer is a software one; `?nnb=cpu` or `?nnb=gpu` chooses.
- **Only the road.** The network sees the crop of the frame that covers the calibrated roadway, letterboxed to 416×416. Cars, buses, trucks and motorcycles are kept, and only boxes standing on the road.
- **Same results on any device.** A recording is slowed down until the network sees about 10 frames per second of video, so a slow phone gives the same numbers as a fast laptop, only later. A live stream cannot wait. On the first detections the page measures how long each one takes. Above 500 ms it switches to the background detector, which had been learning the road in the meantime. The tracker predicts where each box should be from its edges' velocities, so a car that moves further than its own length between detections keeps its track. A speed then needs 3 samples in the zone instead of 5, and boxes are drawn where the car is now, not where it was detected. `?det=classic` or `?det=nn` picks a detector.
- **Effect.** On a 20 s night recording of I-105 the background detector measured 0 of 4 tracks. The network measured 6 of 7, at a plausible median of 51 mph. By day both measured the 10 cars that crossed the zone, with medians within 2 mph of each other.

### Live cameras

The **Live camera** source analyses public Caltrans freeway cameras ([CWWP2](https://cwwp2.dot.ca.gov), [conditions of use](https://dot.ca.gov/conditions-of-use)) while they play. Nothing is recorded or stored, and plates are never read.

- **Registry.** [`cameras.json`](cameras.json) lists each camera: stream, frame size, calibration, posted limit and a reference thumbnail.
- **California markings.** California freeways use 12 ft dashes every 48 ft (14.63 m), not the federal 10 ft every 40 ft ([CA MUTCD 2026](https://dot.ca.gov/programs/safety-programs/camutcd), Figure 3A-102(CA), Detail 12). Using the federal spacing would read every speed 17% low. Each camera therefore carries its own dash cycle and lane width.
- **Calibration from every dash.** A homography is fitted to every dash end on two adjacent lane lines, not to four points. On I-105 that is 12 points with 0.9 px mean reprojection error, and the dashes land within 0.1 m of their nominal stations. The along-lane offset between the two lines is a free shear, which does not change distances along a lane, so it is fixed at zero.
- **Moved camera check.** These are pan-tilt-zoom cameras that operators turn. Every 30 s the live view is aligned with the reference thumbnail: the Sobel edges of log brightness, centred by row and column, are correlated over shifts of up to ±8 px and zooms from 0.87× to 1.15×. An unmoved camera lines up best where it is, even at night (a dark frame scores only 0.46, but at the identity). A 5% pan, a tilt or a 1.15× zoom lines up best somewhere else. Measuring stops when the best alignment is not the identity, when nothing lines up at all (a best score under 0.15: unrelated pictures reach 0.10 at most, while the calibrated view scores 0.22 on a night frame one pixel off its reference, 0.3 to 0.4 on a busy day in hard light and 0.85 in the reference's own light), or when the feed's size changes. A single score against a fixed threshold, the first version, failed every night frame. The second version also required a best score of 0.3, which a very dark night (0.27 at the identity) failed on 4 checks out of 6. The third also required a sharp peak: the best alignment had to stand 3 standard deviations above the 315 tried. The calibrated view itself failed that in hard light or one pixel off its reference (2.5 to 2.9), while unrelated pictures reached 3.2. Over three days in December 2026 the collector measured only 51 of 88 windows, and a camera that sat on its calibrated view (confirmed from the lane markings) was being called moved. Where the best alignment falls and what it scores tell the views apart; how sharply it peaks does not, so the peak is reported but no longer required. While measuring is stopped the live picture stays on screen, and the notice gives the actual reason: the view moved, the feed's size changed, the reference thumbnail could not be loaded, or the browser plays the feed but will not let the page read its pixels (the thumbnail comes back flat), which is not reported as a moved camera. A flat thumbnail is checked again after 2 s instead of 30 s, because a decoder that is still warming up often hands over a few black frames first. A mismatch must repeat three times, 3 s apart, before the view counts as changed, and once a check has passed, the thumbnail it saw is used alongside the stored one for the rest of the visit: the stored reference may be from another time of day. A view that is really another one (or a feed of another size) is then calibrated automatically (below), and a known view that matches again while that calibration is under way is measured at once.
- **Volume and speed.** Volume counts every vehicle tracked through the zone. Speeds count only tracks that pass the line-fit test.
- **Preset repeatability, a known limit.** A camera that returns to its preset does not land on the same pixels. Measured from the lane markings on I-105 (where the calibrated dash positions fall best on the empty road), it sat 20 px right and 2 px up of its reference one morning and 16 px right and 10 px up that afternoon. The view check accepts such offsets (up to about 24 px), and the calibration is not shifted to follow them: a sideways offset hardly matters (0.7% at 24 px), but a vertical one of 10 px reads speeds about 4% high.
- **Speeding threshold.** The slider sets the threshold itself. A live camera starts it at the posted limit + 10 mph, as Traffic Watch counts speeding, and moving it re-checks the vehicles already measured, so the log follows the slider at once.
- **Scheduled numbers at once.** The live analysis runs in the visitor's browser, so it needs a minute to produce speeds and pauses when the page is left (browsers stop video and timers in background tabs). Under the picture, the page therefore shows the camera's latest scheduled result from Traffic Watch straight away: median speed, vehicles measured, the 7-day median and a link to the dashboard. Those are measured on a server on a schedule (about once an hour, started by an external scheduler), whether or not anyone has the page open. Their time is given in the camera's zone and says so ("Dec 10, 2:17 PM PT"), as on Traffic Watch, so a visitor elsewhere reads the same hour on both sites.

### Automatic calibration

When the camera shows a view the registry does not know, the page works out a calibration for it instead of only stopping. Nothing is clicked and no picture leaves the browser. `?autocal=1` ignores the registry calibration, to test it.

- **Vanishing point from the traffic, settled on the lane markings.** For 30 s vehicles are tracked, by the neural network once it runs (the background detector's blobs merge and jump in dense traffic) (orange boxes on the vehicles that travel, with the try number and the time to it; static things that flicker in the motion mask right after a view change get no box) but nothing is measured. A straight line is fitted through each track's base points, and tracks that wander or barely move are dropped. Where most lines meet is the road's vanishing point (RANSAC). A view with a bend or a second roadway has several, and they are tried in turn, the biggest group first; a second point within a tenth of the picture's width of an earlier one is the same road seen through leftover tracks (lane changes, merged boxes) and is not tried. The tracks only say roughly where the road points: boxes do not travel exactly along it, and on the bundled clip their lines meet 20 to 35 px from where the lane markings meet, a few pixels differently on every run. So the point is then moved, by at most 8% of the picture's width, to where rays from it separate the markings most sharply (a climb of the mean squared line strength, with a look around each summit, since real markings give several of almost the same height).
- **A road seen from the side, that bends further up.** The I-105 camera looks across the freeway at an angle; the road bends a little way up the picture, a ramp runs beside it and a lane joins it from the right. Four things are done for such views. Each track counts only for as far from its nearer end as it runs straight, and boxes cut by the picture's edge are left out (their base moves with the cut). Tracks that meet the bottom row far apart (more than four vehicle widths between neighbours) are different roads and get their own meeting points: on I-105, 30 ramp tracks had joined the 46 of the freeway. The markings are also searched over a fifth of the picture's width, from the sharpest point of a coarse look as well as from the tracks' point, since nearly parallel lines give a long ridge of sharpness with low summits along it; a ray counts for the share of the rows it is in the picture on, or a point close above the rows scores on whatever is bright where the rays crowd. And a dashed line's scale may come from the nearer part of its profile alone, when that repeats clearly better (beyond the bend the ray crosses other markings).
- **Scale from the dashes.** Lane lines are found as bright stripes along rays from the vanishing point, in the background model (the empty road). For a pinhole camera a point Z metres along a lane line lies k/Z pixels from the vanishing point, so a dashed line's brightness resampled in 1/distance repeats exactly. Its period gives k, and with the known dash cycle (48 ft in California), distances along the road. The scale is taken from a dashed line the traffic drives beside: one further away (the other carriageway) may lie on other ground, and nothing could check its scale. The lane width sets the scale across. Equal distances are taken on the same picture row, which holds for any pan as long as the camera is level.
- **The zone goes where the traffic is.** A vehicle is timed when it crosses most of the measurement zone (up to three dash cycles) and then leaves it. A zone at the nearest rows therefore times nobody if the vehicles leave the picture by its side, or are lost, before they get there: on the bundled clip that was 4 of some 70 tracks. So the zone is slid along the road to where the vehicles seen while calibrating would have been timed. Among the places that time at least three quarters as many of them as the best one, the longest zone wins, then the nearest (the sharpest rows). On the clip it moved from rows 348–490 to rows 308–362, and the automatic pass went from 3 to 5 vehicles timed in 30 s to about 21.
- **Self-checks.** The result is used only if most of the other lanes come out within 10% of the lane width (a lane half as wide again, such as a merge lane, is left out, and a lane counts only if vehicles drive along its middle), the lines are parallel on the road, a second dashed line agrees on the scale within 8%, the narrower quarter of the vehicles is 1.5 to 2.2 m wide (read on the nearer half of their boxes: far away the motion mask wears a vehicle down), and the tracks run along the lanes (within 5°, seen from each track's nearer end). A rolled camera or a wrong scale fails them.
- **Retries and memory.** Attempts at 30, 60 and 120 s. After three failures it waits 10 minutes, or less if the view changes again. A learned view is kept in the browser (localStorage) with its 160 px thumbnail and recognised next time; the registry's own view always wins. The page publishes a newly learned view in `window.__traffic.preset`, and `?presets=<url>` hands such views back: [traffic-watch](https://github.com/MARKYangL/traffic-watch), whose browser starts empty every hour, keeps them that way. By default the page loads the views Traffic Watch has learned, published on the same site, so a visitor seldom waits for a calibration the hourly collector has already made. A recording that ends while calibrating is calibrated from what it showed, then played again to measure.
- **Accuracy.** In the simulator, on three fixed seeds (11, 7 and 3, 30 vehicles each), every vehicle reads low: the mean error is −1.5%, −1.0% and −1.1%, against −0.0%, −0.5% and −0.1% for the hand calibration. Part of that was the vanishing point: each candidate used to be scored on rows chosen from its own height, so a lower point scored on fewer, nearer and brighter rows, and the point settled 3 px below where the markings meet (distances 0.55% short, speeds −2.4%, −1.2% and −1.3%). Every candidate is now scored on the same rows; the rest of the shortfall has not been traced. On the bundled I-495 clip, with the registry calibration ignored, the vanishing point settles at (341, 211) wherever the tracks put it (370 to 382 across, 225 to 231 down), and the hand calibration's 3 dash cycles (36.58 m) measure 36.0 to 36.4 m through the automatic one (0.6–1.5% short) and its lane 3.65 to 3.67 m instead of 3.66 m. Before the vanishing point was settled on the markings, the same clip failed its self-checks in about half the runs, came out up to 5.3% short in others, and once passed every check with distances along the road 3.5 times too long (a second meeting point of ten leftover tracks, with the scale taken from the other carriageway's line). That run's empty road and tracks are now a unit test, and nine recorded inputs replayed with twelve random draws each all give the same point. Speeds are a weaker test on a 30 s clip: the hand zone, low in the picture, times mostly the other carriageway (1 to 5 vehicles on this one), the automatic zone about 21 on the carriageway it calibrated (median 65.1 mph in one run, against 60.5 mph by hand over those other vehicles). Paired by lane and time, the same six vehicles read 1.8 to 5.8% lower in the automatic zone than in the hand one (median 3.2%); with both zones on the same rows, before the zone was moved, five pairs agreed within 2%. About 1.4 points of the gap is the two calibrations disagreeing on the hand zone's own rows (36.58 m there measures 36.1 m through the automatic one); they also place the far rows differently (the hand quadrilateral's sides meet at (362, 219), the markings at (341, 211)), which matters only when a zone is moved. With six pairs, the rest cannot be told from noise. The e2e test requires the geometry within 4%. The live I-105 camera was the hard case: it looks across the freeway at an angle, and every attempt failed on 10 and 19 December 2026 (the last time in the collector's environment, a 4-minute recording in headless Chrome: too few tracks at 30 s, no vanishing point at 60 s, no dash scale at 120 s). With the changes above, two 4-minute recordings made 10 minutes apart on 20 December 2026 (late morning, dense traffic) both calibrated themselves at the second attempt (66 and 67 s), at (608, −4) and (608, 1); the hand calibration's lines meet near (604, 16). Its 4 dash cycles (58.5 m) measure 3.6 to 4.4% short through the automatic calibrations and its lane 1.6 to 2.6% narrow: those are the 9 of 15 replays (the five recorded attempts, three random draws each) that passed. The other 6 were turned down by the checks or found no dash scale, and none passed with a wrong scale. In the page, the first recording measured 110 vehicles in the 180 s after calibrating, median 55.9 mph; with the hand calibration the same recording gave 137 vehicles over 242 s, median 58.4 mph, 4% higher, as the geometry says. A view that fails stays unmeasured, rather than being measured with a wrong calibration.

[traffic-watch](https://github.com/MARKYangL/traffic-watch) runs this page on a schedule and publishes the hourly results: **[dashboard](https://markyangl.github.io/traffic-watch/)**.

### Accuracy

Results on three fixed seeds (11, 7 and 3) in headless Chromium, one simulated minute each: every plate read correctly (35/35, 34/34 and 35/35), mean speed error 1.1%, 0.7% and 0.9% over 30 vehicles each, and 17 of 18 double-line crossings caught (7/7, 4/5 and 6/6) with no false alarms. The one missed crossing is in the first 12 seconds of its run. The e2e test requires at least 90% plate accuracy and a speed error under 3%.

| File | Role |
|---|---|
| `src/traffic/scene.js` | Highway simulation, camera model, procedural rendering, ground truth |
| `src/traffic/detector.js` | GPU background subtraction, shadow and night-glow suppression, shake tolerance, morphology |
| `src/traffic/vision.js` | Components, tracker, homography, speed and lane analysis, plate reader (pure functions, unit-tested in Node) |
| `src/traffic/autocal.js` | Automatic calibration: vanishing points from tracks, settled on the lane markings; lane lines and dash scale from the empty road; self-checks (pure functions, unit-tested on rendered roads and on one recorded run of the bundled clip) |
| `src/traffic/live.js` | Camera registry validation, the moved-camera view check (day and night), playback pacing (pure functions, unit-tested) |
| `src/nn/` | Inference engines: WebGL2 (`net.js`), WebAssembly SIMD in workers (`cpu.c` → `cpu.wasm`, `cpucore.js`, `cpu.js`, `cpu-worker.js`); YOLOX decoding, NMS, letterbox (`yolox.js`) |
| `tools/yolox/` | ONNX → Lens model converter, NumPy reference, test fixture (Python, offline) |
| `tools/build-cpu.sh` | Builds the WebAssembly kernels (clang, wasm-ld) |
| `src/traffic/traffic.js` | Page: simulation, video and live sources, calibration handles, overlay, violation log, scoring |
| `cameras.json`, `media/cams/` | Live camera registry and reference thumbnails |
| `media/` | The real-footage clip (WebM and MP4), its median background, the converted detector (`models/`), [credits](media/CREDITS.md) |
| `src/vendor/` | hls.js (Apache 2.0), loaded only for live cameras where the browser has no native HLS |

## Architecture

```
frame (camera / image / video / demo canvas)
  │  texImage2D
  ▼
ingest pass ──► target S: the frame at working resolution (also the "before" image)
  │
  ▼
filter passes, ping-ponging between targets A, B and C
  │
  ▼
present pass ──► canvas: before/after split, mirroring for selfie cameras
```

| File | Role |
|---|---|
| `src/gl.js` | Small WebGL2 layer: program cache with reflected uniforms, render targets, fullscreen pass, readback, GPU timer queries |
| `src/filters.js` | Filter definitions (GLSL plus parameters), presets, URL codec |
| `src/engine.js` | The render graph above, the benchmark and snapshots |
| `src/cpu.js` | JavaScript reference for blur and Sobel, plus histogram and image diff |
| `src/sources.js` | Demo scene, webcam, file sources |
| `src/scenes.js` | The four demo scenes, drawn in code and seeded |
| `src/tour.js` | The showcase tour's timeline (pure, unit-tested) |
| `src/main.js` | UI: pipeline editor, split view, HUD, histogram |

Some design decisions:

- **One fullscreen triangle, no vertex buffers.** Positions come from `gl_VertexID`, so every pass is a single `drawArrays(TRIANGLES, 0, 3)`.
- **Three render targets are enough for any filter.** A multi-pass filter needs its own input (exposed as `uInput`), the previous pass and somewhere to write. The engine always writes into the target that is neither of those. Nothing is allocated per frame. Targets are only reallocated when the resolution changes.
- **Exact texel reads.** Convolutions use `texelFetch` with clamp-to-edge instead of filtered `texture()` lookups, so results are deterministic and can be compared with the CPU pixel for pixel.
- **Uniforms by reflection.** `gl.js` reads each program's active uniforms once, so filters declare plain `uniform float u_<param>` and the engine binds the values by name.
- **Static images render on demand.** Animated sources and animated filters render every frame; a still image re-renders only when something changes.

## Correctness

`src/cpu.js` implements blur and Sobel in plain JavaScript with the same kernel, the same luminance weights, the same borders and the same 8-bit storage between passes. The in-page benchmark runs both on identical pixels. The end-to-end test asserts a mean difference below 1/255 and a maximum of 8/255. In practice the result is 0.00 mean and at most 2/255, which comes from rounding.

```bash
npm test                                       # unit tests (Node 20+, no install needed)
npm run serve                                  # then, in another terminal:
BASE=http://localhost:8000 npm run e2e         # browser test (needs Playwright; also a weekly workflow, and by hand)
BASE=http://localhost:8000 npm run a11y        # accessibility check in a browser (runs in CI with the unit tests)
```

The accessibility check opens both pages in the light and the dark theme, measures every visible piece of text against the background it is drawn on (WCAG AA: 4.5:1, or 3:1 for large text) and requires a name on every form control. Labels over the picture sit on a 60% black chip, so they pass even over a white frame.

The e2e test loads every filter, checks that it renders without errors, runs the CPU/GPU comparison, exercises the image upload, runs the traffic camera on a fixed seed and on the bundled clip, and runs the live source on a registry camera fed from a local file, including a feed whose size does not match its calibration. The unit tests cover the CPU reference, the URL codec and the traffic pipeline (tracking, calibration, lane logic and plate reading on synthetic vehicles).

## Run locally

```bash
python3 -m http.server 8000    # any static server works; ES modules need http://, not file://
```

Then open http://localhost:8000. The camera needs `localhost` or HTTPS.

## Browser support

Any browser with WebGL2: current Chrome, Edge, Firefox and Safari (15+), on desktop and mobile. GPU timings appear only where `EXT_disjoint_timer_query_webgl2` is available.

Vehicle detection model: YOLOX-Tiny by Megvii, Apache-2.0 ([credits](media/CREDITS.md)).

## License

MIT © 2026 Yang Li
