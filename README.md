# Lens

**Real-time GPU image processing in the browser.** Point it at your camera, an image or a video and stack filters: edge detection, oil paint, cartoon, thermal, halftone and more. A second page turns the same engine into a **roadside traffic camera** that tracks vehicles, measures their speed and reads licence plates. Everything runs locally on the GPU through WebGL2.

**Live demo: https://markyangl.github.io/lens/** · **Traffic camera: https://markyangl.github.io/lens/traffic.html**

![Lens: the demo scene, original on the left and the cartoon filter on the right](og.png)

- **11 filters, freely stackable.** Reorder them, toggle them and tune each parameter live.
- **Sources:** procedural demo scene, webcam, image or video upload. You can also drag and drop or paste an image.
- **Before/after split view.** Drag the divider across the frame.
- **CPU vs GPU benchmark** on the current frame, with an automatic check that both produce the same pixels.
- **Live histogram and HUD:** FPS, GPU time (where the browser exposes timer queries), resolution and pass count.
- **Shareable pipelines.** The whole filter stack lives in the URL, e.g. [`#sobel(strength=2.2,color=1)|thermal`](https://markyangl.github.io/lens/#sobel(strength=2.2,color=1)|thermal).
- **Zero dependencies and no build step.** Plain ES modules, about 3,300 lines of JavaScript. (The one compiled piece, the network's WebAssembly kernels, is committed with its C source and build script.) (The live-camera page lazy-loads a vendored copy of hls.js, only in browsers without native HLS.)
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

The bundled clip is 30 s of I-495 near Bethesda, Maryland, filmed from the Bradley Blvd overpass. Getting from a simulator to real video took four extra pieces:

- **Stabilisation (offline).** The clip was shot handheld and drifts by about 28 px over 30 s, enough to make every lane marking look like motion. It was stabilised with ffmpeg's vid.stab in tripod mode (every frame locked to the first) and cropped. Phase correlation on the static top of the frame confirms that the remaining drift is under 1 px.
- **Calibration from lane markings.** There is no focal length or mounting height to work from, so the road is calibrated the way a deployed camera is. Four points are marked on the starts of dashes on two adjacent lane lines, three dash cycles apart. US standard markings make that a 12 ft × 120 ft rectangle (3.66 m × 36.58 m), and a homography maps every pixel on the road to metres. The four points were measured on a car-free median frame. A cross-ratio check confirms that the dashes are consecutive. Two dash pairs that were not used for the fit land within 0.1–0.2 m of where they should be.
- **Real light.** In full sun a shadow is lit only by the blue sky, so it is much darker than the road, bluer, and smooth. Pixels matching all three are removed, so vehicles are not merged with their shadows. The background comparison uses the 3×3 range around each pixel, which absorbs the last pixel of camera shake.
- **Night.** Headlights and tail lights light up the road around every car, and that glow joined neighbouring cars into one box with a wrong speed. Light changes the brightness and colour of a smooth surface but leaves it smooth; a vehicle brings edges. When the picture is dark (median brightness below 118 of 255, checked every 30 s), only changes with edges count as motion.
- **One vehicle per box.** A blob counts only where its base stands on a calibrated roadway (up to 250 m away), and only if the base is 0.7 m to 1.25 lanes wide: narrower is a lit lane marking or a fragment, wider is vehicles side by side. A blob more than 1.6 times taller than wide (1.25 at night) is vehicles one behind the other: it is cut at its thinnest row, where a bumper or a streak of reflected light joins them. At night the mask is closed less and opened once more, so reflections on the road do not bridge neighbouring cars. A box that has not moved in its last 10 frames and never moved before is not drawn. The live view draws only the boxes; the speed zone and calibration points are shown when calibrating a clip.
- **More than one road.** A camera can list other roads in view (`roads` in `cameras.json`), each calibrated like the main one; their vehicles are boxed and timed on screen, and only the main road feeds the statistics. None is listed at present: the elevated ramp beside I-105 / Sepulveda was tried and dropped, because its oncoming headlights at night gave more wrong boxes than right ones. A one-way main road (`flow`) rejects any vehicle measured going the other way.
- **Rejecting bad tracks.** A real vehicle's distance over time is a straight line. When boxes merge or split, the line breaks. A speed is reported only when the zone samples fit a line with an RMS error under 1 m. Live labels follow the same rule.

There is no ground truth for real traffic, so these speeds are estimates. In one pass of the clip, 46 vehicles were measured in both directions with a median of 65 mph. That is plausible: the posted limit is 55 mph and traffic flows above it. The e2e test checks that the median falls between 45 and 80 mph. Cars in adjacent lanes sometimes merge into one box; the residual test keeps those out of the measurements, but it is a real limit of background subtraction. A trained detector would be the next step. The plate reader is never run on real vehicles.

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
- **Moved camera check.** These are pan-tilt-zoom cameras that operators turn. Every 30 s the live view is aligned with the reference thumbnail: the Sobel edges of log brightness, centred by row and column, are correlated over shifts of up to ±8 px and zooms from 0.87× to 1.15×. An unmoved camera lines up best where it is, even at night (a dark frame scores only 0.46, but at the identity). A 5% pan, a tilt or a 1.15× zoom lines up best somewhere else. Measuring stops when the best alignment is not the identity, when it is no clear peak among the 315 alignments tried (an unmoved camera stands 3.8 standard deviations above the rest on a dark night and 7.5 by day, while an unrelated scene stands at most 2.6), or when the feed's size changes. A single score against a fixed threshold, the first version, failed every night frame. The second version also required a best score of 0.3, which a very dark night (0.27 at the identity) failed on 4 checks out of 6.
- **Volume and speed.** Volume counts every vehicle tracked through the zone. Speeds count only tracks that pass the line-fit test.

[traffic-watch](https://github.com/MARKYangL/traffic-watch) runs this page on a schedule and publishes the hourly results: **[dashboard](https://markyangl.github.io/traffic-watch/)**.

### Accuracy

Typical results on fixed seeds in headless Chromium: 100% of plates read correctly (17/17 and 22/22), mean speed error 0.6–0.9%, and every double-line crossing caught (4/4 and 6/6) with no false alarms. The e2e test requires at least 90% plate accuracy and a speed error under 3%.

| File | Role |
|---|---|
| `src/traffic/scene.js` | Highway simulation, camera model, procedural rendering, ground truth |
| `src/traffic/detector.js` | GPU background subtraction, shadow and night-glow suppression, shake tolerance, morphology |
| `src/traffic/vision.js` | Components, tracker, homography, speed and lane analysis, plate reader (pure functions, unit-tested in Node) |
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
BASE=http://localhost:8000 npm run e2e         # browser test (needs Playwright)
```

The e2e test loads every filter, checks that it renders without errors, runs the CPU/GPU comparison, exercises the image upload, runs the traffic camera on a fixed seed and on the bundled clip, and runs the live source on a registry camera fed from a local file, including a feed whose size does not match its calibration. The unit tests cover the CPU reference, the URL codec and the traffic pipeline (tracking, calibration, lane logic and plate reading on synthetic vehicles).

## Run locally

```bash
python3 -m http.server 8000    # any static server works; ES modules need http://, not file://
```

Then open http://localhost:8000. The camera needs `localhost` or HTTPS.

## Browser support

Any browser with WebGL2: current Chrome, Edge, Firefox and Safari (15+), on desktop and mobile. GPU timings appear only where `EXT_disjoint_timer_query_webgl2` is available.

---

## 中文简介

Lens 是一个在浏览器里运行的实时 GPU 图像处理工具。输入可以是摄像头、图片或视频，上面能叠加多个滤镜：边缘检测、油画、卡通、热成像、网点印刷等。所有计算都通过 WebGL2 在本机 GPU 上完成，画面不会上传。

技术要点：
- 渲染图结构：输入 → 缩放 → 多个着色器 pass → 输出。
- 三个帧缓冲轮换，支持多 pass 滤镜，每帧不分配新内存。
- 用 `texelFetch` 精确读取像素，并用纯 JavaScript 实现的版本逐像素验证 GPU 结果。
- 零依赖，无构建步骤。

交通摄像头页面（traffic.html）用同一套引擎实现了一个道路违章抓拍摄像头，没有使用任何计算机视觉库，画面是程序生成的模拟高速公路：
- GPU：半精度浮点背景建模、前景掩码、最大池化、开闭运算。
- CPU：连通域、IoU 多目标跟踪；根据摄像头标定把目标框下边缘换算成距离，在 20–60 米区间内最小二乘拟合速度；判断压双黄线。
- 车牌识别：边缘密度定位、Otsu 二值化、字符分割、模板匹配，再用车牌格式约束排除形近字。
- 结果与模拟器的真实值对比：车牌识别正确率 100%，测速平均误差 1% 以内。
- 真实录像：一段在天桥上拍摄的 I-495 高速公路视频（CC BY 4.0）。先离线防抖，再用车道虚线（美国标准：车道宽 12 英尺，虚线周期 40 英尺）做四点单应标定；GPU 端加了阴影剔除和抗抖动的背景比较，测速时用直线拟合残差过滤合并或断开的目标框。也可以上传自己的视频，拖动标定点。
- 实时摄像头：接入加州交通局（Caltrans）公开的高速公路直播，边播放边分析，不录像、不存储、不识别车牌。加州高速公路的虚线是每 48 英尺一段 12 英尺长的线，和联邦标准的 40 英尺不同，所以每个摄像头单独记录虚线周期。标定时用两条车道线上的全部虚线端点拟合单应矩阵。这些摄像头可以被远程转动，页面每 30 秒把画面边缘与参考缩略图在小范围平移和缩放内做对齐搜索：没动的摄像头在原位对齐最好，夜里也一样；平移、俯仰或缩放后最佳位置会偏开，这时或分辨率变化时立即暂停测量。每小时的统计结果由 traffic-watch 采集，发布在 https://markyangl.github.io/traffic-watch/ 。
- 神经网络检测：真实画面改用 YOLOX-Tiny（Apache-2.0）检测车辆，跑在自己写的 WebGL2 推理引擎上，不依赖推理库。模型转换为 int8，大小 4.9 MB。只检测标定路面范围内的车，结果通过带 fence 的像素缓冲异步读回，检测时画面不卡。结果不随设备变化：录像会放慢到网络每秒能处理约 10 帧；直播没法等，页面先测几次检测耗时，超过 500 ms 就换回背景建模检测器。跟踪器按框的运动预测位置，所以检测帧率低时也跟得住快车。在 I-105 一段 20 秒的夜间录像上，背景检测器测到 0 辆（共 4 条轨迹），神经网络测到 6 辆（共 7 条），中位数 51 mph。
- CPU 推理：没有显卡、WebGL 靠软件模拟的设备（比如云服务器）上，着色器很慢，一次检测要 1.9 秒。这时同一个模型改用 C 写的 WebAssembly SIMD 卷积内核，在 Web Worker 里运行；页面开启跨源隔离时，最多 4 个线程共享内存，按行分工计算每一层，层与层之间用 Atomics 同步。结果和 NumPy 参考实现的差异在 1e-5 以内。单线程一次约 300 ms，四线程 130–240 ms。

Vehicle detection model: YOLOX-Tiny by Megvii, Apache-2.0 ([credits](media/CREDITS.md)).

## License

MIT © 2026 Yang Li
