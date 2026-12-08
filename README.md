# Lens

**Real-time GPU image processing in the browser.** Point it at your camera, an image or a video and stack filters: edge detection, oil paint, cartoon, thermal, halftone and more. Everything runs locally on the GPU through WebGL2.

**Live demo: https://markyangl.github.io/lens/**

![Lens: original on the left, Sobel edges colored by direction on the right](og.png)

- **11 filters, freely stackable.** Reorder them, toggle them and tune each parameter live.
- **Sources:** procedural demo scene, webcam, image or video upload. You can also drag and drop or paste an image.
- **Before/after split view.** Drag the divider across the frame.
- **CPU vs GPU benchmark** on the current frame, with an automatic check that both produce the same pixels.
- **Live histogram and HUD:** FPS, GPU time (where the browser exposes timer queries), resolution and pass count.
- **Shareable pipelines.** The whole filter stack lives in the URL, e.g. [`#sobel(strength=2.2,color=1)|thermal`](https://markyangl.github.io/lens/#sobel(strength=2.2,color=1)|thermal).
- **Zero dependencies and no build step.** Plain ES modules, about 1,400 lines of JavaScript.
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

The e2e test loads every filter, checks that it renders without errors, runs the CPU/GPU comparison and exercises the image upload.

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

## License

MIT © 2026 Yang Li
