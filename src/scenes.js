/**
 * Demo scenes for the filters page, drawn in code: nothing is loaded, and each scene is the same on
 * every visit (seeded). All are original drawings. scene.create(ctx, W, H) returns draw(t).
 */

/** Seeded pseudo-random numbers in [0, 1). */
const seeded = (seed) => () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

/* ---------- lake: hills, houses, a sailboat (the original demo scene) ---------- */
function lake(x, W, H) {
  const rnd = seeded(7); // the same scene every visit
  const ridge = (n, amp, base) => Array.from({ length: n + 1 }, () => base - rnd() * amp);
  // hills far → near; hazy blue to deep green (iOS-like flat colours, daylight)
  const layers = [
    { pts: ridge(14, 130, 420), color: "#A7BCD0", speed: 4 },
    { pts: ridge(20, 90, 452), color: "#7FA88C", speed: 9 },
    { pts: ridge(26, 60, 478), color: "#4E8B66", speed: 16 },
  ];
  const clouds = Array.from({ length: 5 }, (_, i) => [rnd() * W, 70 + rnd() * 160, 0.6 + rnd() * 0.7, 6 + i * 3]);
  const houses = Array.from({ length: 9 }, (_, i) => [180 + i * 46 + rnd() * 18, 22 + rnd() * 14, ["#FF3B30", "#FF9500", "#FFCC00", "#007AFF", "#5856D6", "#34C759"][i % 6]]);
  const trees = Array.from({ length: 14 }, (_, i) => [i * 34 + rnd() * 12 - 20, 60 + rnd() * 50]);
  const HZ = 488; // shoreline

  function drawRidge(L, t) {
    const seg = (W + 400) / (L.pts.length - 1), off = (t * L.speed) % seg;
    x.fillStyle = L.color;
    x.beginPath();
    x.moveTo(-200, HZ + 2);
    for (let i = 0; i < L.pts.length; i++) {
      const px = -200 + i * seg - off, py = L.pts[(i + Math.floor((t * L.speed) / seg)) % L.pts.length];
      x.lineTo(px, py);
    }
    x.lineTo(W + 200, HZ + 2);
    x.fill();
  }

  function cloud(cx, cy, k) {
    x.beginPath();
    for (const [dx, dy, r] of [[-60, 8, 34], [-20, -12, 46], [30, -4, 40], [70, 10, 28]]) x.moveTo(cx + dx * k + r * k, cy + dy * k), x.arc(cx + dx * k, cy + dy * k, r * k, 0, Math.PI * 2);
    x.roundRect(cx - 94 * k, cy + 4 * k, 192 * k, 34 * k, 17 * k);
    x.fill();
  }

  function tick(t) {
    // sky
    const sky = x.createLinearGradient(0, 0, 0, HZ);
    sky.addColorStop(0, "#6FB1EA"); sky.addColorStop(1, "#D9ECFA");
    x.fillStyle = sky; x.fillRect(0, 0, W, HZ);
    // sun
    const sx = W * 0.78, sy = 140;
    const halo = x.createRadialGradient(sx, sy, 40, sx, sy, 150);
    halo.addColorStop(0, "rgba(255,248,220,.75)"); halo.addColorStop(1, "rgba(255,248,220,0)");
    x.fillStyle = halo; x.fillRect(sx - 150, sy - 150, 300, 300);
    x.fillStyle = "#FFF7DC"; x.beginPath(); x.arc(sx, sy, 54, 0, Math.PI * 2); x.fill();
    // clouds drift right and wrap
    x.fillStyle = "#FFFFFF";
    for (const [cx, cy, k, v] of clouds) cloud(((cx + t * v) % (W + 300)) - 150, cy, k);
    layers.forEach((L) => drawRidge(L, t));
    // houses on the far shore
    for (const [hx, hh, roof] of houses) {
      x.fillStyle = "#F5F5F0"; x.fillRect(hx, HZ - hh, 30, hh);
      x.fillStyle = roof; x.beginPath(); x.moveTo(hx - 4, HZ - hh); x.lineTo(hx + 15, HZ - hh - 16); x.lineTo(hx + 34, HZ - hh); x.fill();
      x.fillStyle = "#3A4A5A"; x.fillRect(hx + 11, HZ - hh * 0.55, 8, hh * 0.55);
    }
    // lake with a soft reflection band and moving glints
    const lake = x.createLinearGradient(0, HZ, 0, H);
    lake.addColorStop(0, "#8FC3E6"); lake.addColorStop(1, "#2F75A8");
    x.fillStyle = lake; x.fillRect(0, HZ, W, H - HZ);
    x.fillStyle = "rgba(78,139,102,.35)"; x.fillRect(0, HZ, W, 18);
    x.fillStyle = "rgba(255,255,255,.45)";
    for (let k = 0; k < 18; k++) {
      const gy = HZ + 26 + ((k * 37) % (H - HZ - 40)), gx = ((k * 211 + t * (12 + (k % 5) * 6)) % (W + 120)) - 60;
      x.fillRect(gx, gy, 40 + (k % 4) * 18, 2);
    }
    // sailboat crossing the lake
    const bx = ((t * 40) % (W + 300)) - 150, by = 600 + Math.sin(t * 1.6) * 3;
    x.fillStyle = "#FFFFFF";
    x.beginPath(); x.moveTo(bx, by - 8); x.lineTo(bx, by - 120); x.lineTo(bx + 70, by - 8); x.fill();
    x.fillStyle = "#E9F1F7";
    x.beginPath(); x.moveTo(bx - 6, by - 8); x.lineTo(bx - 6, by - 92); x.lineTo(bx - 52, by - 8); x.fill();
    x.fillStyle = "#3A4A5A"; x.fillRect(bx - 2, by - 124, 4, 118);
    x.fillStyle = "#FF9500";
    x.beginPath(); x.moveTo(bx - 70, by - 8); x.lineTo(bx + 90, by - 8); x.lineTo(bx + 66, by + 16); x.lineTo(bx - 50, by + 16); x.fill();
    x.fillStyle = "rgba(20,60,90,.25)"; x.fillRect(bx - 50, by + 18, 116, 4);
    // near shore with pines (bottom left)
    x.fillStyle = "#3C7553";
    x.beginPath(); x.moveTo(0, H); x.lineTo(0, 650); x.quadraticCurveTo(220, 630, 470, H); x.fill();
    for (const [tx, th] of trees) {
      const base = 650 + (tx / 470) * 50;
      if (tx > 430) continue;
      x.fillStyle = "#6B4F3A"; x.fillRect(tx + 7, base - 10, 6, 14);
      x.fillStyle = "#2C5E44"; x.beginPath(); x.moveTo(tx - 6, base - 6); x.lineTo(tx + 10, base - th); x.lineTo(tx + 26, base - 6); x.fill();
    }
  }
  return tick;
}



/* ---------- pixel: a side-scrolling game level in pixel art ---------- */
/** A 3×5 pixel font for the digits: one bit mask (3 bits) per row. */
const DIGITS = { 0: [7, 5, 5, 5, 7], 1: [2, 6, 2, 2, 7], 2: [7, 1, 7, 4, 7], 3: [7, 1, 7, 1, 7], 4: [5, 5, 7, 1, 1], 5: [7, 4, 7, 1, 7], 6: [7, 4, 7, 5, 7], 7: [7, 1, 2, 2, 2], 8: [7, 5, 7, 5, 7], 9: [7, 5, 7, 1, 7] };
// Drawn at 320×180 and scaled up without smoothing, so every pixel is a crisp 4×4 block. The
// character (a small round explorer with a scarf), the tiles and the coins are original.
function pixel(x, W, H) {
  const PW = 320, PH = 180, S = W / PW;
  const c = document.createElement("canvas");
  c.width = PW; c.height = PH;
  const p = c.getContext("2d");
  const rnd = seeded(11);
  const GROUND = 148, SPEED = 46; // px per second at 320 wide
  const hills = (n, base, amp) => Array.from({ length: n }, () => base - Math.round(rnd() * amp));
  const far = hills(24, 112, 26), near = hills(18, 132, 18);
  const clouds = Array.from({ length: 5 }, () => [Math.round(rnd() * 400), 14 + Math.round(rnd() * 40), 1 + Math.round(rnd() * 2)]);
  // platforms and coins repeat every LEVEL pixels
  const LEVEL = 640;
  const platforms = [[60, 112, 5], [170, 96, 4], [300, 118, 6], [430, 100, 3], [520, 84, 5]];
  const coins = platforms.flatMap(([px, py, n]) => Array.from({ length: n - 1 }, (_, i) => [px + 8 + i * 8, py - 10]));
  const gaps = [[240, 24], [470, 32]]; // holes in the ground: [x, width]

  const px = (cx, cy, w, h, col) => { p.fillStyle = col; p.fillRect(Math.round(cx), Math.round(cy), w, h); };
  function hillLayer(pts, step, scroll, col, cap) {
    const off = scroll % (pts.length * step);
    for (let i = -1; i <= Math.ceil(PW / step) + 1; i++) {
      const k = ((i + Math.floor((scroll - off) / step)) % pts.length + pts.length) % pts.length;
      const h = pts[k], hx = i * step - (off % step);
      px(hx, h, step, GROUND - h, col);
      px(hx, h, step, 2, cap);
    }
  }
  function hero(hx, hy, frame) {
    // 12×14 sprite: round body, scarf, two-frame run cycle
    px(hx + 2, hy + 1, 8, 9, "#F4F1E8");       // body
    px(hx + 1, hy + 3, 10, 5, "#F4F1E8");
    px(hx + 3, hy + 2, 6, 3, "#2B2D42");       // visor
    px(hx + 4, hy + 3, 2, 1, "#8DE0FF");
    px(hx + 1, hy + 7, 10, 2, "#E63946");      // scarf
    px(hx - 2 + (frame ? 0 : 1), hy + 7, 3, 2, "#E63946"); // scarf tail, waving
    px(hx + (frame ? 2 : 3), hy + 10, 3, 3, "#2B2D42"); // legs
    px(hx + (frame ? 7 : 6), hy + 10, 3, 3, "#2B2D42");
  }

  return function tick(t) {
    const scroll = t * SPEED;
    // sky in flat bands (no gradients in pixel art)
    ["#5BC0EB", "#74CBEF", "#8ED6F2", "#A8E0F5", "#C2EAF8"].forEach((col, i) => px(0, i * 22, PW, 22, col));
    px(0, 110, PW, 70, "#C2EAF8");
    p.fillStyle = "#FFFFFF";
    for (const [cx, cy, k] of clouds) {
      const x0 = ((cx - scroll * 0.15) % 420 + 420) % 420 - 50;
      px(x0, cy, 18 * k, 4 * k, "#FFFFFF"); px(x0 + 4 * k, cy - 3 * k, 10 * k, 3 * k, "#FFFFFF");
    }
    hillLayer(far, 12, scroll * 0.25, "#7FB8A4", "#9CCDB9");
    hillLayer(near, 16, scroll * 0.5, "#4F9A6A", "#6DB585");
    const off = scroll % LEVEL;
    const inGap = (wx) => gaps.some(([gx, gw]) => wx >= gx && wx < gx + gw);
    // ground: grass top and dirt with a checker of darker blocks
    for (let i = 0; i < PW; i += 8) {
      const wx = (i + off) % LEVEL, sx = i - (off % 8);
      if (inGap(wx)) continue;
      px(sx, GROUND, 8, 4, "#5CC453");
      px(sx, GROUND + 4, 8, PH - GROUND - 4, "#B5703F");
      for (let r = 0; r < 4; r++) if ((Math.floor((i + off) / 8) + r) % 2) px(sx + 2, GROUND + 8 + r * 7, 4, 3, "#9A5A30");
    }
    // brick platforms and spinning coins, repeating every LEVEL
    for (const rep of [0, LEVEL]) {
      for (const [bx, by, n] of platforms) {
        const sx = bx + rep - off;
        if (sx > PW || sx + n * 8 < 0) continue;
        for (let k = 0; k < n; k++) { px(sx + k * 8, by, 8, 8, "#C8553D"); px(sx + k * 8, by, 8, 1, "#E8846E"); px(sx + k * 8 + 7, by, 1, 8, "#8E3B2A"); px(sx + k * 8, by + 4, 8, 1, "#8E3B2A"); }
      }
      for (const [cx, cy] of coins) {
        const sx = cx + rep - off, w = Math.max(1, Math.round(5 * Math.abs(Math.cos(t * 4 + cx))));
        if (sx < -8 || sx > PW) continue;
        px(sx + (5 - w) / 2, cy + Math.round(Math.sin(t * 3 + cx) * 1.5), w, 6, "#FFD23F");
      }
    }
    // the hero runs at a fixed place on screen and hops every 1.4 s
    const phase = (t % 1.4) / 1.4, jump = phase < 0.45 ? Math.sin((phase / 0.45) * Math.PI) * 34 : 0;
    hero(96, GROUND - 13 - Math.round(jump), jump > 0 ? 1 : Math.floor(t * 8) % 2);
    // coin counter, like a game's HUD, in a 3×5 pixel font
    px(5, 5, 34, 11, "rgba(0,0,0,.35)");
    px(8, 8, 5, 5, "#FFD23F");
    const score = String(Math.floor(t * 3) % 1000).padStart(3, "0");
    for (let d = 0; d < 3; d++) {
      const rows = DIGITS[score[d]];
      for (let ry = 0; ry < 5; ry++) for (let rx = 0; rx < 3; rx++) if (rows[ry] & (4 >> rx)) px(17 + d * 6 + rx, 8 + ry, 1, 1, "#FFFFFF");
    }

    x.imageSmoothingEnabled = false;
    x.drawImage(c, 0, 0, PW * S, PH * S);
  };
}

/* ---------- city: a rainy street at night, anime style ---------- */
function city(x, W, H) {
  const rnd = seeded(23);
  const HZ = 470; // street level
  const buildings = (n, minH, maxH, wMin, wMax) => {
    const out = []; let bx = -40;
    while (bx < W + 300) { const w = wMin + rnd() * (wMax - wMin); out.push({ x: bx, w, h: minH + rnd() * (maxH - minH), seed: rnd() }); bx += w + 6; }
    return out;
  };
  const far = buildings(0, 160, 330, 60, 120), near = buildings(0, 120, 260, 110, 190);
  const signs = near.filter((_, i) => i % 2 === 0).map((b, i) => ({ b, col: ["#FF3CAC", "#2BD2FF", "#FFE45E", "#7CFF6B", "#FF7A45"][i % 5], text: ["CAFE", "24H", "RAMEN", "HOTEL", "BAR", "ARCADE"][i % 6], dy: 30 + (i % 3) * 30 }));
  const stars = Array.from({ length: 70 }, () => [rnd() * W, rnd() * 220, rnd()]);
  const drops = Array.from({ length: 260 }, () => [rnd() * (W + 200), rnd() * H, 10 + rnd() * 18, 0.6 + rnd() * 0.6]);

  function windows(b, top, lit, rows, cols) {
    const cw = (b.w - 16) / cols, ch = 14;
    for (let r = 0; r < rows; r++) for (let k = 0; k < cols; k++) {
      const h = Math.abs(Math.sin(b.seed * 999 + r * 7.3 + k * 3.1));
      if (h > lit) continue;
      x.fillStyle = h < lit * 0.25 ? "#FFE9A8" : "#F7C873";
      x.fillRect(b.x + 8 + k * cw + 2, top + 10 + r * (ch + 8), cw - 5, ch);
    }
  }

  return function tick(t) {
    const sky = x.createLinearGradient(0, 0, 0, HZ);
    sky.addColorStop(0, "#0B0B2B"); sky.addColorStop(0.6, "#2A1B4E"); sky.addColorStop(1, "#5A2D6E");
    x.fillStyle = sky; x.fillRect(0, 0, W, HZ);
    for (const [sx, sy, s] of stars) { x.fillStyle = `rgba(255,255,255,${0.3 + 0.5 * Math.abs(Math.sin(t * 2 + s * 40))})`; x.fillRect(sx, sy, 2, 2); }
    // moon behind thin clouds
    x.fillStyle = "#FFF4D6"; x.beginPath(); x.arc(1040, 110, 46, 0, Math.PI * 2); x.fill();
    x.fillStyle = "#2A1B4E"; x.beginPath(); x.arc(1062, 98, 40, 0, Math.PI * 2); x.fill();
    // far skyline
    for (const b of far) { x.fillStyle = "#1E1840"; x.fillRect(b.x, HZ - b.h, b.w, b.h); windows(b, HZ - b.h, 0.25, Math.floor(b.h / 22) - 1, 3); }
    // near buildings with neon signs that glow and flicker
    for (const b of near) {
      x.fillStyle = "#141026"; x.fillRect(b.x, HZ - b.h - 40, b.w, b.h + 40);
      windows(b, HZ - b.h - 40, 0.4, Math.floor(b.h / 22), 4);
    }
    x.save();
    for (const s of signs) {
      const on = Math.sin(t * 13 + s.b.seed * 50) > -0.92; // an occasional flicker
      const sx = s.b.x + 14, sy = HZ - s.b.h - 40 + s.dy, sw = s.b.w - 28;
      x.shadowColor = s.col; x.shadowBlur = on ? 24 : 4;
      x.strokeStyle = on ? s.col : "rgba(120,120,140,.6)"; x.lineWidth = 4;
      x.strokeRect(sx, sy, sw, 40);
      x.fillStyle = on ? s.col : "rgba(120,120,140,.6)";
      x.font = "700 24px ui-sans-serif, system-ui, sans-serif"; x.textAlign = "center"; x.textBaseline = "middle";
      x.fillText(s.text, sx + sw / 2, sy + 21);
    }
    x.restore();
    // wet street: dark asphalt with the neon smeared into vertical reflections
    const road = x.createLinearGradient(0, HZ, 0, H);
    road.addColorStop(0, "#1A1530"); road.addColorStop(1, "#07060F");
    x.fillStyle = road; x.fillRect(0, HZ, W, H - HZ);
    for (const s of signs) {
      const sx = s.b.x + 14, sw = s.b.w - 28;
      const g = x.createLinearGradient(0, HZ, 0, H);
      g.addColorStop(0, s.col + "66"); g.addColorStop(1, s.col + "00");
      x.fillStyle = g;
      for (let y = HZ + 6; y < H; y += 6) {
        const ripple = Math.sin(y * 0.09 + t * 4 + s.b.seed * 9) * (2 + (y - HZ) * 0.03);
        x.fillRect(sx + sw * 0.15 + ripple, y, sw * 0.7, 3);
      }
    }
    // kerb, crossing stripes and a passing car's headlights
    x.fillStyle = "#3B3560"; x.fillRect(0, HZ, W, 6);
    x.fillStyle = "rgba(230,230,255,.18)";
    for (let k = 0; k < 9; k++) { const a = 300 + k * 78, b = 250 + k * 92; x.beginPath(); x.moveTo(a, 610); x.lineTo(a + 44, 610); x.lineTo(b + 58, 690); x.lineTo(b, 690); x.fill(); }
    const cx = ((t * 260) % (W + 600)) - 300;
    x.fillStyle = "#0E0C1C"; x.fillRect(cx, 520, 230, 60); x.fillRect(cx + 40, 488, 140, 40);
    x.fillStyle = "#FFF6C8"; x.fillRect(cx + 214, 534, 16, 12);
    const beam = x.createLinearGradient(cx + 230, 0, cx + 480, 0);
    beam.addColorStop(0, "rgba(255,246,200,.45)"); beam.addColorStop(1, "rgba(255,246,200,0)");
    x.fillStyle = beam; x.beginPath(); x.moveTo(cx + 230, 534); x.lineTo(cx + 480, 500); x.lineTo(cx + 480, 600); x.lineTo(cx + 230, 548); x.fill();
    x.fillStyle = "#FF3B30"; x.fillRect(cx, 536, 10, 10);
    // rain: slanted streaks falling and wrapping
    x.strokeStyle = "rgba(190,210,255,.45)"; x.lineWidth = 1.5;
    x.beginPath();
    for (const [rx, ry, len, sp] of drops) {
      const yy = (ry + t * 900 * sp) % (H + 40) - 20, xx = (rx - t * 180 * sp) % (W + 200) - 100 + (rx < 0 ? W : 0);
      x.moveTo(xx, yy); x.lineTo(xx - len * 0.2, yy + len);
    }
    x.stroke();
  };
}

/* ---------- sakura: a street at dusk with falling cherry petals ---------- */
function sakura(x, W, H) {
  const rnd = seeded(41);
  const HZ = 430;
  const petals = Array.from({ length: 140 }, () => [rnd() * W, rnd() * H, 0.5 + rnd(), rnd() * Math.PI * 2, 4 + rnd() * 5]);
  const trees = [[150, 330, 1.2], [330, 380, 0.9], [980, 350, 1.1], [1160, 300, 1.3]];
  const blossoms = trees.map(([tx, ty, k]) => Array.from({ length: 60 }, () => [tx + (rnd() - 0.5) * 260 * k, ty - 120 * k + (rnd() - 0.5) * 150 * k, (18 + rnd() * 26) * k, rnd()]));
  const ridge = Array.from({ length: 22 }, () => HZ - 40 - rnd() * 70);

  return function tick(t) {
    const sky = x.createLinearGradient(0, 0, 0, HZ);
    sky.addColorStop(0, "#3B2C6B"); sky.addColorStop(0.45, "#C9628E"); sky.addColorStop(0.8, "#F7A072"); sky.addColorStop(1, "#FFD6A0");
    x.fillStyle = sky; x.fillRect(0, 0, W, HZ);
    // low sun with a soft glow
    const sun = x.createRadialGradient(640, HZ - 30, 20, 640, HZ - 30, 260);
    sun.addColorStop(0, "rgba(255,236,190,.95)"); sun.addColorStop(0.25, "rgba(255,200,150,.5)"); sun.addColorStop(1, "rgba(255,200,150,0)");
    x.fillStyle = sun; x.fillRect(380, HZ - 290, 520, 290);
    x.fillStyle = "#FFF1D0"; x.beginPath(); x.arc(640, HZ - 30, 62, 0, Math.PI * 2); x.fill();
    // distant hills
    x.fillStyle = "#7A4E7E"; x.beginPath(); x.moveTo(0, HZ);
    ridge.forEach((ry, i) => x.lineTo((i * W) / (ridge.length - 1), ry));
    x.lineTo(W, HZ); x.fill();
    // road narrowing to the horizon
    x.fillStyle = "#3A2F4A"; x.fillRect(0, HZ, W, H - HZ);
    x.fillStyle = "#56465F"; x.beginPath(); x.moveTo(560, HZ); x.lineTo(720, HZ); x.lineTo(1120, H); x.lineTo(160, H); x.fill();
    x.fillStyle = "rgba(255,230,200,.7)";
    for (let k = 0; k < 7; k++) { const z = k / 7, y0 = HZ + Math.pow(z, 1.6) * (H - HZ), h = 6 + z * 28, w = 3 + z * 10; x.fillRect(640 - w / 2, y0, w, h); }
    // power poles and sagging wires, in silhouette
    x.strokeStyle = "#231A33"; x.fillStyle = "#231A33"; x.lineWidth = 2;
    const poles = [[420, 0.62], [560, 0.38]];
    for (const [ppx, k] of poles) { x.fillRect(ppx - 6 * k, HZ + 60 * k - 420 * k, 12 * k, 420 * k); x.fillRect(ppx - 50 * k, HZ + 60 * k - 400 * k, 100 * k, 8 * k); }
    for (let w = 0; w < 3; w++) {
      x.beginPath();
      for (let i = 0; i < poles.length - 1; i++) {
        const [a, ka] = poles[i], [b, kb] = poles[i + 1];
        const ya = HZ + 60 * ka - 396 * ka + w * 10 * ka, yb = HZ + 60 * kb - 396 * kb + w * 10 * kb;
        x.moveTo(a - 40 * ka + w * 40 * ka, ya); x.quadraticCurveTo((a + b) / 2, Math.max(ya, yb) + 40, b - 40 * kb + w * 40 * kb, yb);
      }
      x.stroke();
    }
    // cherry trees: dark trunks and clustered pink blossoms that sway a little
    trees.forEach(([tx, ty, k], i) => {
      x.fillStyle = "#3A2430";
      x.beginPath(); x.moveTo(tx - 14 * k, H); x.lineTo(tx - 6 * k, ty); x.lineTo(tx + 8 * k, ty); x.lineTo(tx + 16 * k, H); x.fill();
      for (const [bx, by, r, s] of blossoms[i]) {
        x.fillStyle = s < 0.3 ? "#F9C6D3" : s < 0.7 ? "#F3A6BE" : "#E9849F";
        x.beginPath(); x.arc(bx + Math.sin(t * 0.8 + s * 6) * 3, by, r, 0, Math.PI * 2); x.fill();
      }
    });
    // falling petals: drift down and sideways, turning as they fall
    for (const [ppx, py, sp, ph, size] of petals) {
      const yy = (py + t * 60 * sp) % (H + 20) - 10;
      const xx = (ppx + t * 40 * sp + Math.sin(t * sp * 2 + ph) * 30) % (W + 40) - 20;
      x.fillStyle = "rgba(255,200,215,.9)";
      x.beginPath(); x.ellipse(xx, yy, size, size * Math.abs(Math.sin(t * 2 * sp + ph)) * 0.6 + 1, ph + t, 0, Math.PI * 2); x.fill();
    }
  };
}

export const SCENES = [
  { id: "lake", name: { en: "Lake", zh: "湖景" }, create: lake },
  { id: "pixel", name: { en: "Pixel game", zh: "像素游戏" }, create: pixel },
  { id: "city", name: { en: "Rainy city", zh: "雨夜城市" }, create: city },
  { id: "sakura", name: { en: "Sakura dusk", zh: "黄昏樱花" }, create: sakura },
];
