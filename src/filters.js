/**
 * Filter library.
 *
 * A filter is a list of passes. Each pass is a fragment shader (see PRELUDE in gl.js
 * for the inputs every shader gets). Parameters become uniforms named `u_<id>`;
 * a pass can map them differently through `uniforms(params)`.
 *
 * Inside one filter, pass k reads pass k-1 through `uTex`, and every pass can read
 * the filter's own input through `uInput` (used by unsharp mask, for example).
 */

/* ---------- shared shader bodies ---------- */

// Separable gaussian blur: run once with uDir = (1,0), then with (0,1).
// The kernel matches gaussianKernel() in cpu.js exactly.
const BLUR = `
uniform float u_sigma;
uniform vec2 uDir;
void main() {
  ivec2 p = P();
  float s = max(u_sigma, 0.01);
  int r = int(ceil(s * 3.0));
  vec3 acc = vec3(0.0);
  float wsum = 0.0;
  for (int i = -36; i <= 36; i++) {
    if (i < -r || i > r) continue;
    float w = exp(-float(i * i) / (2.0 * s * s));
    acc += T(uTex, p + ivec2(uDir) * i).rgb * w;
    wsum += w;
  }
  o = vec4(acc / wsum, 1.0);
}`;

// Sobel gradient of luminance. Returns vec2(gx, gy).
const SOBEL_FN = `
vec2 sobel(sampler2D s, ivec2 p) {
  float tl = luma(T(s, p + ivec2(-1,  1)).rgb), t = luma(T(s, p + ivec2(0,  1)).rgb), tr = luma(T(s, p + ivec2(1,  1)).rgb);
  float l  = luma(T(s, p + ivec2(-1,  0)).rgb),                                        r  = luma(T(s, p + ivec2(1,  0)).rgb);
  float bl = luma(T(s, p + ivec2(-1, -1)).rgb), b = luma(T(s, p + ivec2(0, -1)).rgb), br = luma(T(s, p + ivec2(1, -1)).rgb);
  return vec2((tr + 2.0 * r + br) - (tl + 2.0 * l + bl), (tl + 2.0 * t + tr) - (bl + 2.0 * b + br));
}
vec3 hue(float h) { return clamp(abs(mod(h * 6.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0); }
`;

const blurPasses = (sigmaOf) => [
  { fs: BLUR, uniforms: (p) => ({ u_sigma: sigmaOf(p), uDir: [1, 0] }) },
  { fs: BLUR, uniforms: (p) => ({ u_sigma: sigmaOf(p), uDir: [0, 1] }) },
];

/* ---------- the filters ---------- */

export const FILTERS = {
  grayscale: {
    name: { en: "Grayscale", zh: "灰度" },
    params: [{ id: "amount", label: { en: "Amount", zh: "强度" }, min: 0, max: 1, step: 0.01, value: 1 }],
    passes: [{ fs: `
uniform float u_amount;
void main() { vec3 c = T(uTex, P()).rgb; o = vec4(mix(c, vec3(luma(c)), u_amount), 1.0); }` }],
  },

  blur: {
    name: { en: "Gaussian blur", zh: "高斯模糊" },
    params: [{ id: "sigma", label: { en: "Radius (σ)", zh: "半径 (σ)" }, min: 0.5, max: 12, step: 0.1, value: 3 }],
    passes: blurPasses((p) => p.sigma),
  },

  sharpen: {
    name: { en: "Unsharp mask", zh: "锐化（USM）" },
    params: [
      { id: "radius", label: { en: "Radius", zh: "半径" }, min: 0.5, max: 6, step: 0.1, value: 1.5 },
      { id: "amount", label: { en: "Amount", zh: "强度" }, min: 0, max: 4, step: 0.05, value: 1.5 },
    ],
    passes: [
      ...blurPasses((p) => p.radius),
      { fs: `
uniform float u_amount;
void main() {
  vec3 orig = T(uInput, P()).rgb, blurred = T(uTex, P()).rgb;
  o = vec4(clamp(orig + (orig - blurred) * u_amount, 0.0, 1.0), 1.0);
}` },
    ],
  },

  sobel: {
    name: { en: "Sobel edges", zh: "Sobel 边缘" },
    params: [
      { id: "strength", label: { en: "Strength", zh: "强度" }, min: 0.2, max: 4, step: 0.05, value: 1 },
      { id: "color", label: { en: "Color by direction", zh: "按方向着色" }, min: 0, max: 1, step: 1, value: 0 },
    ],
    passes: [{ fs: SOBEL_FN + `
uniform float u_strength, u_color;
void main() {
  vec2 g = sobel(uTex, P());
  float m = min(1.0, length(g) * u_strength);
  vec3 tint = mix(vec3(1.0), hue(atan(g.y, g.x) / 6.2831853 + 0.5), u_color);
  o = vec4(tint * m, 1.0);
}` }],
  },

  canny: {
    name: { en: "Canny edges", zh: "Canny 边缘" },
    params: [
      { id: "low", label: { en: "Low threshold", zh: "低阈值" }, min: 0.01, max: 0.5, step: 0.005, value: 0.06 },
      { id: "high", label: { en: "High threshold", zh: "高阈值" }, min: 0.02, max: 0.8, step: 0.005, value: 0.16 },
    ],
    passes: [
      // 1–2. smooth to suppress noise
      ...blurPasses(() => 1.4),
      // 3. gradient magnitude (r) and direction (g)
      { fs: SOBEL_FN + `
void main() {
  vec2 g = sobel(uTex, P());
  o = vec4(min(1.0, length(g) / 4.0), atan(g.y, g.x) / 6.2831853 + 0.5, 0.0, 1.0);
}` },
      // 4. non-maximum suppression: keep a pixel only if it is the peak across the edge
      { fs: `
void main() {
  ivec2 p = P();
  vec4 c = T(uTex, p);
  float a = (c.g - 0.5) * 6.2831853;
  ivec2 d = ivec2(round(cos(a)), round(sin(a)));
  float m = c.r;
  float keep = (m >= T(uTex, p + d).r && m >= T(uTex, p - d).r) ? m : 0.0;
  o = vec4(keep, 0.0, 0.0, 1.0);
}` },
      // 5. double threshold + one step of hysteresis (weak edges survive next to strong ones)
      { fs: `
uniform float u_low, u_high;
void main() {
  ivec2 p = P();
  float m = T(uTex, p).r * 4.0;
  float e = 0.0;
  if (m >= u_high) e = 1.0;
  else if (m >= u_low) {
    for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++)
      if (T(uTex, p + ivec2(x, y)).r * 4.0 >= u_high) e = 1.0;
  }
  o = vec4(vec3(e), 1.0);
}` },
    ],
  },

  cartoon: {
    name: { en: "Cartoon", zh: "卡通" },
    params: [
      { id: "smooth", label: { en: "Smoothing", zh: "平滑" }, min: 0.02, max: 0.4, step: 0.01, value: 0.12 },
      { id: "levels", label: { en: "Color levels", zh: "色阶数" }, min: 2, max: 12, step: 1, value: 5 },
      { id: "edge", label: { en: "Ink threshold", zh: "描边阈值" }, min: 0.05, max: 1, step: 0.01, value: 0.3 },
    ],
    passes: [
      // edge-preserving smoothing (bilateral filter), applied twice
      ...[0, 1].map(() => ({ fs: `
uniform float u_smooth;
void main() {
  ivec2 p = P();
  vec3 c0 = T(uTex, p).rgb, acc = vec3(0.0);
  float ws = 0.0, k = 2.0 * u_smooth * u_smooth;
  for (int y = -4; y <= 4; y++) for (int x = -4; x <= 4; x++) {
    vec3 c = T(uTex, p + ivec2(x, y)).rgb;
    vec3 d = c - c0;
    float w = exp(-float(x * x + y * y) / 18.0 - dot(d, d) / k);
    acc += c * w; ws += w;
  }
  o = vec4(acc / ws, 1.0);
}` })),
      // posterize luminance (keeps hue) + ink lines from the gradient
      { fs: SOBEL_FN + `
uniform float u_levels, u_edge;
void main() {
  ivec2 p = P();
  vec3 c = T(uTex, p).rgb;
  float l = luma(c);
  float q = (floor(l * u_levels) + 0.5) / u_levels;
  c = clamp(c * q / max(l, 1e-3), 0.0, 1.0);
  float m = length(sobel(uTex, p));
  c *= 1.0 - smoothstep(u_edge, u_edge * 1.6, m);
  o = vec4(c, 1.0);
}` },
    ],
  },

  kuwahara: {
    name: { en: "Oil paint (Kuwahara)", zh: "油画（Kuwahara）" },
    params: [{ id: "radius", label: { en: "Brush size", zh: "笔触大小" }, min: 2, max: 6, step: 1, value: 4 }],
    passes: [{ fs: `
uniform float u_radius;
void main() {
  ivec2 p = P();
  int r = int(u_radius);
  vec3 m0 = vec3(0.0), m1 = vec3(0.0), m2 = vec3(0.0), m3 = vec3(0.0);
  vec3 s0 = vec3(0.0), s1 = vec3(0.0), s2 = vec3(0.0), s3 = vec3(0.0);
  for (int y = -6; y <= 6; y++) for (int x = -6; x <= 6; x++) {
    if (abs(x) > r || abs(y) > r) continue;
    vec3 c = T(uTex, p + ivec2(x, y)).rgb, c2 = c * c;
    if (x <= 0 && y <= 0) { m0 += c; s0 += c2; }
    if (x >= 0 && y <= 0) { m1 += c; s1 += c2; }
    if (x <= 0 && y >= 0) { m2 += c; s2 += c2; }
    if (x >= 0 && y >= 0) { m3 += c; s3 += c2; }
  }
  // pick the quadrant with the lowest variance: flat regions, crisp borders
  float n = float((r + 1) * (r + 1));
  vec3 best = m0 / n; vec3 v = abs(s0 / n - best * best); float bv = v.r + v.g + v.b;
  vec3 mu; float sv;
  mu = m1 / n; v = abs(s1 / n - mu * mu); sv = v.r + v.g + v.b; if (sv < bv) { bv = sv; best = mu; }
  mu = m2 / n; v = abs(s2 / n - mu * mu); sv = v.r + v.g + v.b; if (sv < bv) { bv = sv; best = mu; }
  mu = m3 / n; v = abs(s3 / n - mu * mu); sv = v.r + v.g + v.b; if (sv < bv) { bv = sv; best = mu; }
  o = vec4(best, 1.0);
}` }],
  },

  pixelate: {
    name: { en: "Pixelate", zh: "像素化" },
    params: [{ id: "size", label: { en: "Block size", zh: "像素块大小" }, min: 2, max: 48, step: 1, value: 12 }],
    passes: [{ fs: `
uniform float u_size;
void main() {
  vec2 cell = (floor(gl_FragCoord.xy / u_size) + 0.5) * u_size;
  o = vec4(T(uTex, ivec2(cell)).rgb, 1.0);
}` }],
  },

  halftone: {
    name: { en: "Halftone", zh: "网点印刷" },
    params: [
      { id: "size", label: { en: "Dot size", zh: "网点大小" }, min: 3, max: 24, step: 0.5, value: 8 },
      { id: "color", label: { en: "Color ink", zh: "彩色油墨" }, min: 0, max: 1, step: 1, value: 0 },
    ],
    passes: [{ fs: `
uniform float u_size, u_color;
void main() {
  float a = 0.785398; // 45° screen, like print
  mat2 R = mat2(cos(a), -sin(a), sin(a), cos(a));
  vec2 q = R * gl_FragCoord.xy;
  vec2 cell = (floor(q / u_size) + 0.5) * u_size;
  vec3 c = T(uTex, ivec2(transpose(R) * cell)).rgb;
  float rad = u_size * 0.58 * sqrt(1.0 - luma(c));
  float ink = 1.0 - smoothstep(rad - 0.8, rad + 0.8, length(q - cell));
  vec3 paper = vec3(0.96, 0.94, 0.89);
  vec3 inkColor = mix(vec3(0.08), c * 0.85, u_color);
  o = vec4(mix(paper, inkColor, ink), 1.0);
}` }],
  },

  thermal: {
    name: { en: "Thermal camera", zh: "热成像" },
    params: [
      { id: "contrast", label: { en: "Contrast", zh: "对比度" }, min: 0.5, max: 3, step: 0.05, value: 1.3 },
      { id: "bias", label: { en: "Offset", zh: "偏移" }, min: -0.5, max: 0.5, step: 0.01, value: 0 },
    ],
    passes: [{ fs: `
uniform float u_contrast, u_bias;
// "iron" palette: black → indigo → magenta → orange → yellow → white
vec3 palette(float t) {
  vec3 c0 = vec3(0.0, 0.0, 0.02), c1 = vec3(0.2, 0.0, 0.45), c2 = vec3(0.75, 0.05, 0.5);
  vec3 c3 = vec3(1.0, 0.45, 0.0), c4 = vec3(1.0, 0.9, 0.2), c5 = vec3(1.0, 1.0, 1.0);
  t = clamp(t, 0.0, 1.0) * 5.0;
  if (t < 1.0) return mix(c0, c1, t);
  if (t < 2.0) return mix(c1, c2, t - 1.0);
  if (t < 3.0) return mix(c2, c3, t - 2.0);
  if (t < 4.0) return mix(c3, c4, t - 3.0);
  return mix(c4, c5, t - 4.0);
}
void main() {
  float l = luma(T(uTex, P()).rgb);
  o = vec4(palette((l - 0.5) * u_contrast + 0.5 + u_bias), 1.0);
}` }],
  },

  glitch: {
    name: { en: "RGB glitch", zh: "RGB 故障" },
    params: [{ id: "amount", label: { en: "Amount", zh: "强度" }, min: 0, max: 1, step: 0.01, value: 0.4 }],
    animated: true,
    passes: [{ fs: `
uniform float u_amount;
float hash(float n) { return fract(sin(n) * 43758.5453); }
void main() {
  ivec2 p = P();
  float t = floor(uTime * 12.0);
  float band = floor(gl_FragCoord.y / 18.0);
  float jump = step(0.92 - u_amount * 0.25, hash(band + t * 7.0)) * (hash(band * 3.1 + t) - 0.5) * 120.0 * u_amount;
  int s = int(6.0 + 18.0 * u_amount);
  ivec2 q = p + ivec2(int(jump), 0);
  o = vec4(T(uTex, q + ivec2(s, 0)).r, T(uTex, q).g, T(uTex, q - ivec2(s, 0)).b, 1.0);
}` }],
  },
};

export const FILTER_ORDER = ["grayscale", "blur", "sharpen", "sobel", "canny", "cartoon", "kuwahara", "pixelate", "halftone", "thermal", "glitch"];

/** Ready-made pipelines. */
export const PRESETS = [
  { id: "original", name: { en: "Original", zh: "原图" }, steps: [] },
  { id: "neon", name: { en: "Neon edges", zh: "霓虹边缘" }, steps: [["sobel", { strength: 2.2, color: 1 }]] },
  { id: "canny", name: { en: "Edge detection", zh: "边缘检测" }, steps: [["canny", {}]] },
  { id: "comic", name: { en: "Comic", zh: "漫画" }, steps: [["cartoon", {}]] },
  { id: "oil", name: { en: "Oil painting", zh: "油画" }, steps: [["kuwahara", { radius: 5 }], ["sharpen", { radius: 1, amount: 0.8 }]] },
  { id: "thermal", name: { en: "Thermal", zh: "热成像" }, steps: [["blur", { sigma: 2 }], ["thermal", {}]] },
  { id: "print", name: { en: "Newsprint", zh: "报纸" }, steps: [["halftone", { size: 7 }]] },
  { id: "glitch", name: { en: "Glitch", zh: "故障风" }, steps: [["pixelate", { size: 4 }], ["glitch", { amount: 0.5 }]] },
];

/** Creates a pipeline step with default parameters (overridden by `values`). */
export function makeStep(id, values = {}) {
  const def = FILTERS[id];
  const params = {};
  for (const p of def.params) params[p.id] = values[p.id] ?? p.value;
  return { id, enabled: true, params };
}

/* ---------- share links: pipeline ⇄ URL hash ---------- */
// e.g.  #sobel(strength=2.2,color=1)|thermal
export function encodePipeline(steps) {
  return steps
    .filter((s) => s.enabled)
    .map((s) => {
      const def = FILTERS[s.id];
      const changed = def.params.filter((p) => s.params[p.id] !== p.value).map((p) => `${p.id}=${+s.params[p.id].toFixed(3)}`);
      return changed.length ? `${s.id}(${changed.join(",")})` : s.id;
    })
    .join("|");
}

export function decodePipeline(str) {
  const steps = [];
  for (const part of decodeURIComponent(str).split("|")) {
    const m = part.match(/^([a-z]+)(?:\(([^)]*)\))?$/);
    if (!m || !FILTERS[m[1]]) continue;
    const values = {};
    for (const kv of (m[2] || "").split(",")) {
      const [k, v] = kv.split("=");
      const p = FILTERS[m[1]].params.find((x) => x.id === k);
      if (p && v !== undefined && !Number.isNaN(+v)) values[k] = Math.min(p.max, Math.max(p.min, +v));
    }
    steps.push(makeStep(m[1], values));
  }
  return steps;
}
