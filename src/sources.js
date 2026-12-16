/**
 * Frame sources. Each one exposes:
 *   el       the element to upload (canvas / video / image)
 *   width, height
 *   live     true if the picture changes every frame
 *   mirror   true for a selfie camera
 *   tick(t)  called before each frame (the demo scene draws itself here)
 *   stop()
 */
import { SCENES } from "./scenes.js";

/* ---------- procedural demo scene (no camera or file needed) ---------- */
export function demoSource(sceneId = "lake") {
  const W = 1280, H = 720;
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const scene = SCENES.find((s) => s.id === sceneId) || SCENES[0];
  const tick = scene.create(c.getContext("2d"), W, H);
  tick(0);
  return { kind: "demo", scene: scene.id, el: c, width: W, height: H, live: true, mirror: false, tick, stop() {} };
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
