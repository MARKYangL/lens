/**
 * Minimal WebGL2 toolkit: programs, render targets and a fullscreen pass.
 *
 * Every image operation in Lens is a fragment shader drawn over one
 * fullscreen triangle into an offscreen texture (a "render target").
 * Chaining those passes is the whole rendering model.
 */

// One triangle that covers the viewport. Positions come from gl_VertexID,
// so no vertex buffer is needed.
const VERTEX = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

/** Shared prelude for every fragment shader. */
export const PRELUDE = `#version 300 es
precision highp float;
precision highp int;
in vec2 vUv;
out vec4 o;
uniform sampler2D uTex;    // output of the previous pass
uniform sampler2D uInput;  // input of the current filter (for multi-pass filters)
uniform sampler2D uSource; // the untouched frame
uniform vec2 uRes;         // render target size in pixels
uniform float uTime;       // seconds
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
ivec2 P() { return ivec2(gl_FragCoord.xy); }
// exact texel read with clamp-to-edge, so GPU and CPU results can be compared pixel for pixel
vec4 T(sampler2D s, ivec2 p) { return texelFetch(s, clamp(p, ivec2(0), textureSize(s, 0) - 1), 0); }
`;

export function createGL(canvas) {
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: false,
    powerPreference: "high-performance",
  });
  if (!gl) return null;

  gl.bindVertexArray(gl.createVertexArray()); // empty VAO: required for attribute-less drawing
  // half-float render targets, for values that accumulate slowly (e.g. a background model)
  const floatOK = !!gl.getExtension("EXT_color_buffer_float");
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true); // images are top-down, GL textures bottom-up

  /* ---------- programs ---------- */
  const programs = new Map();
  function compile(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(s);
      gl.deleteShader(s);
      throw new Error("Shader compile error:\n" + log);
    }
    return s;
  }
  const vs = compile(gl.VERTEX_SHADER, VERTEX);

  /** Compiles (once) and returns a program for a fragment shader body. */
  function program(fragment) {
    let p = programs.get(fragment);
    if (p) return p;
    const handle = gl.createProgram();
    gl.attachShader(handle, vs);
    gl.attachShader(handle, compile(gl.FRAGMENT_SHADER, PRELUDE + fragment));
    gl.linkProgram(handle);
    if (!gl.getProgramParameter(handle, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(handle));
    // cache uniform locations and types
    const uniforms = {};
    const n = gl.getProgramParameter(handle, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(handle, i);
      uniforms[info.name] = { loc: gl.getUniformLocation(handle, info.name), type: info.type };
    }
    p = { handle, uniforms };
    programs.set(fragment, p);
    return p;
  }

  /* ---------- textures & render targets ---------- */
  const FORMATS = {
    rgba8: () => [gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE],
    rgba16f: () => (floatOK ? [gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT] : [gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE]),
  };
  function texture(w = 1, h = 1, format = "rgba8") {
    const [internal, fmt, type] = FORMATS[format]();
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, fmt, type, null);
    return t;
  }

  /** An offscreen texture you can draw into. */
  function target(w, h, format = "rgba8") {
    const tex = texture(w, h, format);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { tex, fbo, w, h, format };
  }
  function resizeTarget(t, w, h) {
    if (t.w === w && t.h === h) return;
    const [internal, fmt, type] = FORMATS[t.format || "rgba8"]();
    gl.bindTexture(gl.TEXTURE_2D, t.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, fmt, type, null);
    t.w = w; t.h = h;
  }

  /** Uploads an image / video / canvas into a texture. */
  function upload(tex, source) {
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
  }

  /**
   * Runs one fullscreen pass.
   * @param fragment  shader body (PRELUDE is prepended)
   * @param out       render target, or null for the canvas
   * @param textures  { uTex, uInput, uSource, ... } → WebGLTexture
   * @param values    other uniforms: number, or array of 2–4 numbers
   */
  function pass(fragment, out, textures = {}, values = {}) {
    const p = program(fragment);
    gl.useProgram(p.handle);
    gl.bindFramebuffer(gl.FRAMEBUFFER, out ? out.fbo : null);
    const w = out ? out.w : gl.drawingBufferWidth, h = out ? out.h : gl.drawingBufferHeight;
    gl.viewport(0, 0, w, h);

    let unit = 0;
    for (const [name, tex] of Object.entries(textures)) {
      const u = p.uniforms[name];
      if (!u) continue; // unused by this shader (the compiler removed it)
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(u.loc, unit++);
    }
    const all = { uRes: [w, h], ...values };
    for (const [name, v] of Object.entries(all)) {
      const u = p.uniforms[name];
      if (!u) continue;
      if (u.type === gl.INT || u.type === gl.BOOL) gl.uniform1i(u.loc, v);
      else if (typeof v === "number") gl.uniform1f(u.loc, v);
      else if (v.length === 2) gl.uniform2fv(u.loc, v);
      else if (v.length === 3) gl.uniform3fv(u.loc, v);
      else if (v.length === 4) gl.uniform4fv(u.loc, v);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** Reads a render target back to the CPU (bottom row first). */
  function read(t, x = 0, y = 0, w = t.w, h = t.h) {
    const px = new Uint8Array(w * h * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
    gl.readPixels(x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return px;
  }

  /* ---------- GPU timer (where the browser exposes it) ---------- */
  const timerExt = gl.getExtension("EXT_disjoint_timer_query_webgl2");
  const pending = [];
  let gpuMs = null;
  const timer = {
    supported: !!timerExt,
    begin() {
      if (!timerExt || pending.length > 4) return null;
      const q = gl.createQuery();
      gl.beginQuery(timerExt.TIME_ELAPSED_EXT, q);
      return q;
    },
    end(q) {
      if (!q) return;
      gl.endQuery(timerExt.TIME_ELAPSED_EXT);
      pending.push(q);
    },
    /** Latest finished measurement in milliseconds, or null. */
    poll() {
      if (!timerExt) return null;
      const disjoint = gl.getParameter(timerExt.GPU_DISJOINT_EXT);
      while (pending.length && gl.getQueryParameter(pending[0], gl.QUERY_RESULT_AVAILABLE)) {
        const q = pending.shift();
        if (!disjoint) gpuMs = gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6;
        gl.deleteQuery(q);
      }
      return gpuMs;
    },
  };

  return { gl, program, texture, target, resizeTarget, upload, pass, read, timer, floatOK };
}
