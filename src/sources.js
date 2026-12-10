/**
 * Frame sources. Each one exposes:
 *   el       the element to upload (canvas / video / image)
 *   width, height
 *   live     true if the picture changes every frame
 *   mirror   true for a selfie camera
 *   tick(t)  called before each frame (the demo scene draws itself here)
 *   stop()
 */

/* ---------- procedural demo scene (no camera or file needed) ---------- */
export function demoSource() {
  const W = 1280, H = 720;
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const x = c.getContext("2d");

  // fixed pseudo-random so the scene looks the same every visit
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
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
  tick(0);
  return { kind: "demo", el: c, width: W, height: H, live: true, mirror: false, tick, stop() {} };
}

/* ---------- webcam ---------- */
export async function cameraSource() {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" },
    audio: false,
  });
  const v = document.createElement("video");
  v.playsInline = true; v.muted = true; v.srcObject = stream;
  await v.play();
  await waitForSize(v);
  return {
    kind: "camera", el: v, width: v.videoWidth, height: v.videoHeight, live: true, mirror: true,
    tick() {},
    stop() { stream.getTracks().forEach((t) => t.stop()); },
  };
}

/* ---------- image or video file ---------- */
export async function fileSource(file) {
  const url = URL.createObjectURL(file);
  if (file.type.startsWith("video/")) {
    const v = document.createElement("video");
    v.playsInline = true; v.muted = true; v.loop = true; v.src = url;
    await v.play();
    await waitForSize(v);
    return {
      kind: "video", el: v, width: v.videoWidth, height: v.videoHeight, live: true, mirror: false,
      tick() {},
      stop() { v.pause(); URL.revokeObjectURL(url); },
    };
  }
  const img = new Image();
  img.src = url;
  await img.decode();
  return {
    kind: "image", el: img, width: img.naturalWidth, height: img.naturalHeight, live: false, mirror: false,
    tick() {},
    stop() { URL.revokeObjectURL(url); },
  };
}

function waitForSize(v) {
  return new Promise((resolve) => {
    if (v.videoWidth) return resolve();
    v.addEventListener("loadedmetadata", () => resolve(), { once: true });
  });
}
