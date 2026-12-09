/**
 * A convolutional network inference engine in WebGL2, written for Lens: no runtime library.
 *
 * Tensors live in textures: a C × H × W feature map is a (W · C/4) × H RGBA16F texture, four
 * channels per texel, the channel blocks side by side (block b of pixel (x, y) at texel (b·W + x, y)).
 * Every operation is one fragment-shader pass over its output tensor:
 *
 *   prep     the video frame → the network's square input (crop, letterbox, BGR 0–255)
 *   focus    space-to-depth: 2×2 pixel blocks → 12 channels
 *   conv     k×k convolution as 4×4 matrix products per channel block, + bias, SiLU, residual add
 *   maxpool  k×k, stride 1        up2  nearest 2× upsampling        concat  channel blocks side by side
 *
 * Weights are float32 textures, one per convolution: row = output block, and for every kernel tap
 * and input block four texels, the columns of the 4×4 matrix (the bias is the row's last texel).
 * Only the heads are read back, and decoded on the CPU (yolox.js).
 */
import { decodeHeads, nms, letterbox } from "./yolox.js";

const VERTEX = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;
const HEAD = `#version 300 es
precision highp float;
precision highp int;
out vec4 o;
`;

// frame → input: pixel (x, y) of the square input samples the crop, or is the letterbox grey
const PREP = HEAD + `
uniform sampler2D uFrame;
uniform vec4 uCrop;   // x0, y0, w, h in frame pixels
uniform vec3 uFit;    // scale, fitted width, fitted height
uniform vec2 uFrameSize;
void main() {
  vec2 p = gl_FragCoord.xy - 0.5;
  if (p.x >= uFit.y || p.y >= uFit.z) { o = vec4(114.0); return; }
  vec2 f = uCrop.xy + (p + 0.5) / uFit.x;
  vec3 c = texture(uFrame, f / uFrameSize).rgb * 255.0;
  o = vec4(c.b, c.g, c.r, 0.0);
}`;

// input (S×S, BGR in .rgb) → S/2 × S/2 × 12: channel 3·slice + colour; slice = order[i] (row, col)
const FOCUS = HEAD + `
uniform sampler2D uIn;
uniform int uW;        // output width
uniform ivec2 uOrder[4];
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  int b = p.x / uW, x = p.x - b * uW;
  vec4 r;
  for (int i = 0; i < 4; i++) {
    int ch = 4 * b + i, slice = ch / 3, col = ch - slice * 3;
    vec4 v = texelFetch(uIn, ivec2(2 * x + uOrder[slice].y, 2 * p.y + uOrder[slice].x), 0);
    r[i] = col == 0 ? v.r : col == 1 ? v.g : v.b;
  }
  o = r;
}`;

const CONV = HEAD + `
uniform sampler2D uIn, uW, uRes;
uniform int uInW, uInH, uOutW, uCin4, uK, uS, uPad, uAct, uHasRes;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  int ob = p.x / uOutW, x = p.x - ob * uOutW, y = p.y;
  int last = uK * uK * uCin4 * 4;
  vec4 acc = texelFetch(uW, ivec2(last, ob), 0);
  for (int ky = 0; ky < uK; ky++) {
    int iy = y * uS - uPad + ky;
    if (iy < 0 || iy >= uInH) continue;
    for (int kx = 0; kx < uK; kx++) {
      int ix = x * uS - uPad + kx;
      if (ix < 0 || ix >= uInW) continue;
      int wx = (ky * uK + kx) * uCin4 * 4;
      for (int ib = 0; ib < uCin4; ib++) {
        vec4 v = texelFetch(uIn, ivec2(ib * uInW + ix, iy), 0);
        int c = wx + ib * 4;
        acc += mat4(texelFetch(uW, ivec2(c, ob), 0), texelFetch(uW, ivec2(c + 1, ob), 0),
                    texelFetch(uW, ivec2(c + 2, ob), 0), texelFetch(uW, ivec2(c + 3, ob), 0)) * v;
      }
    }
  }
  if (uAct == 1) acc = acc / (1.0 + exp(-acc));
  if (uHasRes == 1) acc += texelFetch(uRes, p, 0);
  o = acc;
}`;

const MAXPOOL = HEAD + `
uniform sampler2D uIn;
uniform int uW, uH, uK;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  int b = p.x / uW, x = p.x - b * uW, r = uK / 2;
  vec4 m = vec4(-65504.0);
  for (int dy = -r; dy <= r; dy++) for (int dx = -r; dx <= r; dx++) {
    int ix = x + dx, iy = p.y + dy;
    if (ix < 0 || iy < 0 || ix >= uW || iy >= uH) continue;
    m = max(m, texelFetch(uIn, ivec2(b * uW + ix, iy), 0));
  }
  o = m;
}`;

const UP2 = HEAD + `
uniform sampler2D uIn;
uniform int uW;   // output width
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  int b = p.x / uW, x = p.x - b * uW;
  o = texelFetch(uIn, ivec2(b * (uW / 2) + x / 2, p.y / 2), 0);
}`;

// copies a tensor into a channel offset of another (drawn with the viewport on that range)
const COPY = HEAD + `
uniform sampler2D uIn;
uniform int uOffset;
void main() { o = texelFetch(uIn, ivec2(gl_FragCoord.xy) - ivec2(uOffset, 0), 0); }`;

const c4 = (c) => Math.ceil(c / 4);

/**
 * @param model  the converted model (tools/yolox/convert.py): { input, ops, tensors, heads, classes }
 * @param blob   its weights (ArrayBuffer)
 * @param canvas optional canvas for the WebGL2 context (an offscreen one is made otherwise)
 */
export function createNet(model, blob, canvas = document.createElement("canvas")) {
  const gl = canvas.getContext("webgl2", { antialias: false, depth: false, alpha: false, premultipliedAlpha: false });
  if (!gl) throw new Error("WebGL2 is not available");
  if (!gl.getExtension("EXT_color_buffer_float")) throw new Error("float render targets are not available");
  gl.bindVertexArray(gl.createVertexArray());
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);

  /* ---------- programs ---------- */
  const vs = shader(gl.VERTEX_SHADER, VERTEX);
  function shader(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  }
  function program(src) {
    const h = gl.createProgram();
    gl.attachShader(h, vs); gl.attachShader(h, shader(gl.FRAGMENT_SHADER, src)); gl.linkProgram(h);
    if (!gl.getProgramParameter(h, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(h));
    const loc = {};
    for (let i = 0, n = gl.getProgramParameter(h, gl.ACTIVE_UNIFORMS); i < n; i++) {
      const u = gl.getActiveUniform(h, i);
      loc[u.name.replace(/\[0\]$/, "")] = { at: gl.getUniformLocation(h, u.name), type: u.type };
    }
    return { h, loc };
  }
  const P = { prep: program(PREP), focus: program(FOCUS), conv: program(CONV), maxpool: program(MAXPOOL), up2: program(UP2), copy: program(COPY) };

  /* ---------- textures ---------- */
  function tex(w, h, internal, format, type, data = null, filter = gl.NEAREST) {
    if (w > maxTex || h > maxTex) throw new Error(`tensor texture ${w}×${h} exceeds ${maxTex}`);
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, data);
    return t;
  }
  function target(w, h) {
    const t = tex(w, h, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    return { tex: t, fbo, w, h };
  }

  /* ---------- weights ---------- */
  const f32 = (off, n) => new Float32Array(blob.slice(off, off + n * 4));
  for (const op of model.ops) {
    if (op.op !== "conv") continue;
    const { k, cin, cout } = op, cin4 = c4(cin), cout4 = c4(cout), kk = k * k;
    let W;
    if (op.wq === "i8") {
      const q = new Int8Array(blob, op.w, cout * cin * kk), s = f32(op.scale, cout);
      W = new Float32Array(cout * cin * kk);
      for (let i = 0; i < W.length; i++) W[i] = q[i] * s[(i / (cin * kk)) | 0];
    } else W = f32(op.w, cout * cin * kk);
    const b = f32(op.b, cout);
    const width = kk * cin4 * 4 + 1, data = new Float32Array(width * cout4 * 4);
    for (let o = 0; o < cout; o++) {
      const row = (o >> 2) * width, lane = o & 3;
      for (let i = 0; i < cin; i++) for (let t = 0; t < kk; t++) {
        // tap t, input block i>>2, column i&3 of the 4×4 matrix; lane = output channel within the block
        const texel = row + t * cin4 * 4 + (i >> 2) * 4 + (i & 3);
        data[texel * 4 + lane] = W[(o * cin + i) * kk + t];
      }
      data[(row + width - 1) * 4 + lane] = b[o];
    }
    op.wtex = tex(width, cout4, gl.RGBA32F, gl.RGBA, gl.FLOAT, data);
  }

  /* ---------- tensor storage: textures reused once their last reader has run ---------- */
  const S = model.input;
  const shapeOf = (name) => model.tensors[name];
  const lastUse = new Map();
  model.ops.forEach((op, i) => {
    for (const n of [op.in, op.res, ...(op.ins || [])]) if (n) lastUse.set(n, i);
  });
  for (const h of model.heads) for (const n of [h.reg, h.obj, h.cls]) lastUse.set(n, Infinity);
  const pool = new Map(); // "w×h" → free targets
  function alloc(name) {
    const s = shapeOf(name), w = s.w * c4(s.c), key = `${w}x${s.h}`;
    const free = pool.get(key);
    return free && free.length ? free.pop() : Object.assign(target(w, s.h), { key });
  }
  function release(t) { if (!pool.has(t.key)) pool.set(t.key, []); pool.get(t.key).push(t); }

  const frameTex = tex(1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, null, gl.LINEAR);
  const input = Object.assign(target(S, S), { key: "input" });

  function draw(p, out, textures, ints = {}, floats = {}, viewport = [0, 0, out.w, out.h]) {
    gl.useProgram(p.h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, out.fbo);
    gl.viewport(...viewport);
    let unit = 0;
    for (const [name, t] of Object.entries(textures)) {
      if (!p.loc[name]) continue;
      gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t); gl.uniform1i(p.loc[name].at, unit++);
    }
    for (const [name, v] of Object.entries(ints)) if (p.loc[name]) Array.isArray(v) ? gl.uniform2iv(p.loc[name].at, v.flat()) : gl.uniform1i(p.loc[name].at, v);
    for (const [name, v] of Object.entries(floats)) {
      if (!p.loc[name]) continue;
      if (v.length === 2) gl.uniform2fv(p.loc[name].at, v);
      else if (v.length === 3) gl.uniform3fv(p.loc[name].at, v);
      else gl.uniform4fv(p.loc[name].at, v);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** Draws every layer on the input texture; returns the live tensors (the heads among them). */
  function encode() {
    const t = new Map();
    model.ops.forEach((op, i) => {
      if (op.op === "focus") {
        const out = alloc(op.out);
        draw(P.focus, out, { uIn: input.tex }, { uW: S / 2, uOrder: op.order });
        t.set(op.out, out);
      } else if (op.op === "conv") {
        const src = t.get(op.in), s = shapeOf(op.in), out = alloc(op.out);
        draw(P.conv, out, { uIn: src.tex, uW: op.wtex, uRes: op.res ? t.get(op.res).tex : src.tex },
          { uInW: s.w, uInH: s.h, uOutW: shapeOf(op.out).w, uCin4: c4(op.cin), uK: op.k, uS: op.s, uPad: op.pad, uAct: op.act === "silu" ? 1 : 0, uHasRes: op.res ? 1 : 0 });
        t.set(op.out, out);
      } else if (op.op === "maxpool") {
        const s = shapeOf(op.in), out = alloc(op.out);
        draw(P.maxpool, out, { uIn: t.get(op.in).tex }, { uW: s.w, uH: s.h, uK: op.k });
        t.set(op.out, out);
      } else if (op.op === "up2") {
        const out = alloc(op.out);
        draw(P.up2, out, { uIn: t.get(op.in).tex }, { uW: shapeOf(op.out).w });
        t.set(op.out, out);
      } else if (op.op === "concat") {
        const out = alloc(op.out), w = shapeOf(op.out).w;
        let off = 0;
        for (const n of op.ins) {
          const b = c4(shapeOf(n).c);
          draw(P.copy, out, { uIn: t.get(n).tex }, { uOffset: off * w }, {}, [off * w, 0, b * w, out.h]);
          off += b;
        }
        t.set(op.out, out);
      }
      for (const n of [op.in, op.res, ...(op.ins || [])]) {
        if (n && lastUse.get(n) === i && t.has(n)) { release(t.get(n)); t.delete(n); }
      }
    });
    return t;
  }

  const headNames = model.heads.flatMap((h) => [h.reg, h.obj, h.cls]);
  /** A head tensor's texels → channel-major planes (channel c of cell (x, y) at c·n·n + y·n + x). */
  function planes(name, px) {
    const s = shapeOf(name), n = s.w, w = n * c4(s.c), out = new Float32Array(s.c * n * n);
    for (let c = 0; c < s.c; c++) {
      const b = c >> 2, lane = c & 3;
      for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) out[c * n * n + y * n + x] = px[(y * w + b * n + x) * 4 + lane];
    }
    return out;
  }
  const texels = (name) => { const s = shapeOf(name); return s.w * c4(s.c) * s.h * 4; };
  function assemble(read) {
    return model.heads.map((h) => ({ stride: h.stride, n: shapeOf(h.reg).w, reg: read(h.reg), obj: read(h.obj), cls: read(h.cls) }));
  }

  /** Runs the network on the input texture and waits for the heads' raw outputs. */
  function forward() {
    const t = encode();
    const heads = assemble((name) => {
      const out = t.get(name), px = new Float32Array(texels(name));
      gl.bindFramebuffer(gl.FRAMEBUFFER, out.fbo);
      gl.readPixels(0, 0, out.w, out.h, gl.RGBA, gl.FLOAT, px);
      return planes(name, px);
    });
    for (const out of t.values()) release(out);
    return heads;
  }

  /*
   * The same without waiting: the heads are copied into a pixel buffer behind a fence, and the
   * page goes on (playing video, drawing) while the GPU works. The fence is polled; on a slow GPU
   * this costs the page nothing but latency.
   */
  const offsets = new Map();
  let bytes = 0;
  for (const n of headNames) { offsets.set(n, bytes); bytes += texels(n) * 4; }
  const pbo = gl.createBuffer();
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
  gl.bufferData(gl.PIXEL_PACK_BUFFER, bytes, gl.STREAM_READ);
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  let busy = false;
  function forwardAsync() {
    if (busy) return Promise.reject(new Error("a detection is already running"));
    busy = true;
    const t = encode();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
    for (const n of headNames) {
      const out = t.get(n);
      gl.bindFramebuffer(gl.FRAMEBUFFER, out.fbo);
      gl.readPixels(0, 0, out.w, out.h, gl.RGBA, gl.FLOAT, offsets.get(n));
    }
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    for (const out of t.values()) release(out); // later draws are queued after these copies
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    return new Promise((resolve, reject) => {
      const poll = () => {
        const r = gl.clientWaitSync(sync, 0, 0);
        if (r === gl.TIMEOUT_EXPIRED) { setTimeout(poll, 4); return; }
        gl.deleteSync(sync);
        busy = false;
        if (r === gl.WAIT_FAILED) { reject(new Error("the GPU did not finish")); return; }
        const all = new Float32Array(bytes / 4);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, all);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        resolve(assemble((name) => planes(name, all.subarray(offsets.get(name) / 4, offsets.get(name) / 4 + texels(name)))));
      };
      setTimeout(poll, 0);
    });
  }

  function prepare(source, crop) {
    const fw = source.videoWidth || source.naturalWidth || source.width, fh = source.videoHeight || source.naturalHeight || source.height;
    gl.bindTexture(gl.TEXTURE_2D, frameTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    const fit = letterbox(crop.w, crop.h, S);
    draw(P.prep, input, { uFrame: frameTex }, {}, { uCrop: [crop.x, crop.y, crop.w, crop.h], uFit: [fit.r, fit.w, fit.h], uFrameSize: [fw, fh] });
    return fit;
  }
  function boxes(heads, crop, fit, threshold) {
    return nms(decodeHeads(heads, threshold)).map((d) => ({
      ...d, x0: crop.x + d.x0 / fit.r, y0: crop.y + d.y0 / fit.r, x1: crop.x + d.x1 / fit.r, y1: crop.y + d.y1 / fit.r, label: model.classes[d.cls],
    }));
  }

  return {
    model, backend: "gpu",
    /** Detects vehicles in `crop` ({ x, y, w, h }) of a video frame, image or canvas. Boxes in frame pixels. */
    detect(source, crop, threshold = 0.3) {
      const fit = prepare(source, crop);
      return boxes(forward(), crop, fit, threshold);
    },
    /** The same, resolved when the GPU is done; the frame is read at once. One at a time. */
    detectAsync(source, crop, threshold = 0.3) {
      if (busy) return Promise.reject(new Error("a detection is already running"));
      const fit = prepare(source, crop);
      return forwardAsync().then((heads) => boxes(heads, crop, fit, threshold));
    },
    get busy() { return busy; },
    /** For tests: runs the network on a raw input (S·S·3 floats, HWC, BGR 0–255); returns the heads. */
    forwardRaw(hwc) {
      const data = new Float32Array(S * S * 4);
      for (let i = 0; i < S * S; i++) for (let c = 0; c < 3; c++) data[i * 4 + c] = hwc[i * 3 + c];
      gl.bindTexture(gl.TEXTURE_2D, input.tex);
      const half = tex(S, S, gl.RGBA32F, gl.RGBA, gl.FLOAT, data);
      draw(P.copy, input, { uIn: half }, { uOffset: 0 });
      gl.deleteTexture(half);
      return forward();
    },
    finish() { gl.finish(); },
  };
}
