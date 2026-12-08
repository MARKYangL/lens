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
  const layers = [
    { pts: ridge(16, 120, 430), color: "#3b2a6b", speed: 6 },
    { pts: ridge(22, 110, 500), color: "#25204d", speed: 14 },
    { pts: ridge(28, 90, 575), color: "#151532", speed: 28 },
  ];
  const stars = Array.from({ length: 140 }, () => [rnd() * W, rnd() * H * 0.55, rnd() * 1.6 + 0.3]);

  function drawRidge(L, t) {
    const seg = (W + 400) / (L.pts.length - 1), off = (t * L.speed) % seg;
    x.fillStyle = L.color;
    x.beginPath();
    x.moveTo(-200, H);
    for (let i = 0; i < L.pts.length; i++) {
      const px = -200 + i * seg - off, py = L.pts[(i + Math.floor((t * L.speed) / seg)) % L.pts.length];
      x.lineTo(px, py);
    }
    x.lineTo(W + 200, H);
    x.fill();
  }

  function tick(t) {
    // sky
    const sky = x.createLinearGradient(0, 0, 0, H);
    sky.addColorStop(0, "#0b1030"); sky.addColorStop(0.55, "#6a2c70"); sky.addColorStop(0.8, "#f08a5d"); sky.addColorStop(1, "#f9ed69");
    x.fillStyle = sky; x.fillRect(0, 0, W, H);
    for (const [sx, sy, r] of stars) {
      x.globalAlpha = 0.5 + 0.5 * Math.sin(t * 2 + sx);
      x.fillStyle = "#fff"; x.fillRect(sx, sy, r, r);
    }
    x.globalAlpha = 1;
    // sun with stripes
    const sunY = 400 + Math.sin(t * 0.4) * 12;
    const sun = x.createLinearGradient(0, sunY - 150, 0, sunY + 150);
    sun.addColorStop(0, "#fff3a8"); sun.addColorStop(1, "#ff4f8b");
    x.save();
    x.beginPath(); x.arc(W * 0.5, sunY, 150, 0, Math.PI * 2); x.clip();
    x.fillStyle = sun; x.fillRect(W * 0.5 - 150, sunY - 150, 300, 300);
    x.fillStyle = "#6a2c70";
    for (let i = 0; i < 7; i++) x.fillRect(W * 0.5 - 150, sunY + 10 + i * 20 + ((t * 18) % 20), 300, 3 + i * 1.2);
    x.restore();
    layers.forEach((L) => drawRidge(L, t));
    // perspective grid floor
    x.strokeStyle = "rgba(124,249,255,.55)"; x.lineWidth = 1.5;
    const hz = 590;
    for (let i = -20; i <= 20; i++) { x.beginPath(); x.moveTo(W / 2 + i * 18, hz); x.lineTo(W / 2 + i * 160, H); x.stroke(); }
    for (let k = 0; k < 9; k++) {
      const f = ((k + (t * 0.6) % 1) / 9) ** 2, y = hz + f * (H - hz);
      x.beginPath(); x.moveTo(0, y); x.lineTo(W, y); x.stroke();
    }
    // spinning wireframe cube
    const cx = W * 0.8, cy = 250, s = 105, a = t * 0.7, b = t * 0.45;
    const V = [-1, 1].flatMap((i) => [-1, 1].flatMap((j) => [-1, 1].map((k) => [i, j, k])));
    const P = V.map(([px, py, pz]) => {
      let X = px * Math.cos(a) - pz * Math.sin(a), Z = px * Math.sin(a) + pz * Math.cos(a);
      let Y = py * Math.cos(b) - Z * Math.sin(b); Z = py * Math.sin(b) + Z * Math.cos(b);
      const k = 3.2 / (Z + 4.2);
      return [cx + X * s * k, cy + Y * s * k];
    });
    x.strokeStyle = "#7cf9ff"; x.lineWidth = 3;
    for (let i = 0; i < 8; i++) for (let j = i + 1; j < 8; j++) {
      const d = V[i].reduce((n, v, q) => n + (v !== V[j][q]), 0);
      if (d === 1) { x.beginPath(); x.moveTo(...P[i]); x.lineTo(...P[j]); x.stroke(); }
    }
    // orbiting rings on the left
    for (let k = 0; k < 3; k++) {
      x.strokeStyle = ["#ff5fa2", "#a46bff", "#7cf9ff"][k]; x.lineWidth = 3;
      x.beginPath();
      x.ellipse(W * 0.2, 280, 110 - k * 22, 40 + k * 14, t * (0.4 + k * 0.25) + k, 0, Math.PI * 2);
      x.stroke();
    }
    x.fillStyle = "#fff3a8"; x.beginPath(); x.arc(W * 0.2, 280, 14, 0, Math.PI * 2); x.fill();
    // title
    x.font = "700 120px 'Space Grotesk', system-ui, sans-serif";
    x.textAlign = "center"; x.textBaseline = "middle";
    x.fillStyle = "rgba(255,255,255,.92)";
    x.fillText("LENS", W * 0.5, 160);
    x.font = "400 24px 'JetBrains Mono', ui-monospace, monospace";
    x.fillStyle = "rgba(255,255,255,.75)";
    x.fillText("real-time GPU image processing", W * 0.5, 240);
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
