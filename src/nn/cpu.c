/*
 * The CPU half of Lens's network engine: the same layers as the WebGL shaders (net.js), in C for
 * WebAssembly with 128-bit SIMD. Built by tools/build-cpu.sh into cpu.wasm (one thread) and
 * cpu-mt.wasm (shared memory, for several workers).
 *
 * Tensors are H × W × CP floats, channels innermost, CP = channels rounded up to 4 (the padding
 * channels stay zero). Every function computes output rows [y0, y1), so workers can split a layer
 * by rows. Nothing here uses the stack or static data: every buffer, including a row of zeros for
 * the padding, is passed in by the caller, so several instances can share one memory.
 */
#include <wasm_simd128.h>

typedef v128_t f4;
#define LD(p) wasm_v128_load(p)
#define ST(p, v) wasm_v128_store(p, v)
#define SPLAT(x) wasm_f32x4_splat(x)
#define MUL wasm_f32x4_mul
#define ADD wasm_f32x4_add

/* e^x for SiLU: 2^n · e^r with |r| ≤ ln2/2, degree-6 polynomial (relative error about 1e-7) */
static inline float expf_(float x) {
  if (x > 88.f) x = 88.f;
  if (x < -88.f) x = -88.f;
  float n = __builtin_floorf(x * 1.44269504f + 0.5f);
  float r = x - n * 0.693145752f - n * 1.42860677e-6f;
  float p = 1.f + r * (1.f + r * (0.5f + r * (0.166666672f + r * (0.0416666679f + r * (0.00833333377f + r * 0.00138888892f)))));
  union { float f; int i; } u = { .f = 1.f };
  u.i = ((int)n + 127) << 23;
  return p * u.f;
}

static inline f4 silu4(f4 v) {
  float a = wasm_f32x4_extract_lane(v, 0), b = wasm_f32x4_extract_lane(v, 1), c = wasm_f32x4_extract_lane(v, 2), d = wasm_f32x4_extract_lane(v, 3);
  return wasm_f32x4_make(a / (1.f + expf_(-a)), b / (1.f + expf_(-b)), c / (1.f + expf_(-c)), d / (1.f + expf_(-d)));
}

static inline void finish(float *out, f4 acc, const float *res, int act) {
  if (act) acc = silu4(acc);
  if (res) acc = ADD(acc, LD(res));
  ST(out, acc);
}

/*
 * k×k convolution, stride s, zero padding pad, + bias, optional SiLU, optional residual add.
 * w: [k·k][CPin][CPout] (output channels innermost), b: [CPout]. zeros: CPin zero floats.
 * The inner loop holds 2 output pixels × 16 output channels in 8 vectors: per input channel it
 * loads 2 values and 4 weight vectors for 32 multiply-adds.
 */
__attribute__((export_name("conv")))
void conv(const float *in, int H, int W, int CPin, float *out, int OW, int CPout,
          const float *w, const float *b, int k, int s, int pad, int act, const float *res,
          const float *zeros, int y0, int y1) {
  for (int oy = y0; oy < y1; oy++) {
    int co = 0;
    for (; co + 16 <= CPout; co += 16) {
      for (int ox = 0; ox < OW; ox += 2) {
        int two = ox + 1 < OW;
        f4 a0 = LD(b + co), a1 = LD(b + co + 4), a2 = LD(b + co + 8), a3 = LD(b + co + 12);
        f4 c0 = a0, c1 = a1, c2 = a2, c3 = a3;
        for (int ky = 0; ky < k; ky++) {
          int iy = oy * s - pad + ky;
          if (iy < 0 || iy >= H) continue;
          for (int kx = 0; kx < k; kx++) {
            int ix0 = ox * s - pad + kx, ix1 = ix0 + s;
            const float *p0 = ix0 >= 0 && ix0 < W ? in + (iy * W + ix0) * CPin : zeros;
            const float *p1 = two && ix1 >= 0 && ix1 < W ? in + (iy * W + ix1) * CPin : zeros;
            const float *wp = w + (ky * k + kx) * CPin * CPout + co;
            for (int ci = 0; ci < CPin; ci++, wp += CPout) {
              f4 x0 = SPLAT(p0[ci]), x1 = SPLAT(p1[ci]);
              f4 w0 = LD(wp), w1 = LD(wp + 4), w2 = LD(wp + 8), w3 = LD(wp + 12);
              a0 = ADD(a0, MUL(x0, w0)); a1 = ADD(a1, MUL(x0, w1)); a2 = ADD(a2, MUL(x0, w2)); a3 = ADD(a3, MUL(x0, w3));
              c0 = ADD(c0, MUL(x1, w0)); c1 = ADD(c1, MUL(x1, w1)); c2 = ADD(c2, MUL(x1, w2)); c3 = ADD(c3, MUL(x1, w3));
            }
          }
        }
        int o = (oy * OW + ox) * CPout + co;
        const float *r = res ? res + o : 0;
        finish(out + o, a0, r, act); finish(out + o + 4, a1, r ? r + 4 : 0, act);
        finish(out + o + 8, a2, r ? r + 8 : 0, act); finish(out + o + 12, a3, r ? r + 12 : 0, act);
        if (two) {
          o += CPout; r = res ? res + o : 0;
          finish(out + o, c0, r, act); finish(out + o + 4, c1, r ? r + 4 : 0, act);
          finish(out + o + 8, c2, r ? r + 8 : 0, act); finish(out + o + 12, c3, r ? r + 12 : 0, act);
        }
      }
    }
    for (; co < CPout; co += 4) { /* the last 4–12 channels (heads with 4 or 1 outputs) */
      for (int ox = 0; ox < OW; ox++) {
        f4 a = LD(b + co);
        for (int ky = 0; ky < k; ky++) {
          int iy = oy * s - pad + ky;
          if (iy < 0 || iy >= H) continue;
          for (int kx = 0; kx < k; kx++) {
            int ix = ox * s - pad + kx;
            if (ix < 0 || ix >= W) continue;
            const float *p = in + (iy * W + ix) * CPin, *wp = w + (ky * k + kx) * CPin * CPout + co;
            for (int ci = 0; ci < CPin; ci++, wp += CPout) a = ADD(a, MUL(SPLAT(p[ci]), LD(wp)));
          }
        }
        int o = (oy * OW + ox) * CPout + co;
        finish(out + o, a, res ? res + o : 0, act);
      }
    }
  }
}

/* k×k max pooling, stride 1, same size (padding never wins) */
__attribute__((export_name("maxpool")))
void maxpool(const float *in, int H, int W, int CP, float *out, int k, int y0, int y1) {
  int r = k / 2;
  for (int y = y0; y < y1; y++) for (int x = 0; x < W; x++) for (int c = 0; c < CP; c += 4) {
    f4 m = SPLAT(-3.4e38f);
    for (int dy = -r; dy <= r; dy++) {
      int iy = y + dy;
      if (iy < 0 || iy >= H) continue;
      for (int dx = -r; dx <= r; dx++) {
        int ix = x + dx;
        if (ix < 0 || ix >= W) continue;
        m = wasm_f32x4_pmax(m, LD(in + (iy * W + ix) * CP + c));
      }
    }
    ST(out + (y * W + x) * CP + c, m);
  }
}

/* nearest-neighbour 2× upsampling; OW = output width */
__attribute__((export_name("up2")))
void up2(const float *in, int CP, float *out, int OW, int y0, int y1) {
  int W = OW / 2;
  for (int y = y0; y < y1; y++) for (int x = 0; x < OW; x++) {
    const float *p = in + ((y / 2) * W + x / 2) * CP;
    float *q = out + (y * OW + x) * CP;
    for (int c = 0; c < CP; c += 4) ST(q + c, LD(p + c));
  }
}

/* copies a tensor into channels [off, off + CPin) of another of the same size (concatenation) */
__attribute__((export_name("place")))
void place(const float *in, int W, int CPin, float *out, int CPout, int off, int y0, int y1) {
  for (int y = y0; y < y1; y++) for (int x = 0; x < W; x++) {
    const float *p = in + (y * W + x) * CPin;
    float *q = out + (y * W + x) * CPout + off;
    for (int c = 0; c < CPin; c += 4) ST(q + c, LD(p + c));
  }
}

/*
 * The network's input from a letterboxed RGBA picture (S × S bytes, 4 per pixel), straight into
 * space-to-depth: output pixel (x, y) of the S/2 × S/2 × 12 tensor holds, for slice i, the BGR of
 * input pixel (2x + col_i, 2y + row_i), channel 3i + colour. order: 8 ints (row, col) × 4.
 */
__attribute__((export_name("focus")))
void focus(const unsigned char *rgba, int S, float *out, const int *order, int y0, int y1) {
  int OW = S / 2;
  for (int y = y0; y < y1; y++) for (int x = 0; x < OW; x++) {
    float *q = out + (y * OW + x) * 12;
    for (int i = 0; i < 4; i++) {
      const unsigned char *p = rgba + ((2 * y + order[2 * i]) * S + 2 * x + order[2 * i + 1]) * 4;
      q[3 * i] = p[2]; q[3 * i + 1] = p[1]; q[3 * i + 2] = p[0];
    }
  }
}
