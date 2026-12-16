// Records the filters page's showcase tour as a short looping clip, frame by frame on a manual clock:
//   python3 -m http.server 8000 &   then   node tools/record-tour.mjs <outDir> [baseUrl]
// Writes <outDir>/lens.webm (VP9), lens.mp4 (H.264) and lens-poster.webp at 880×496, 15 fps, one full
// tour. The page runs with &record=1, so the clip shows only the picture and reads in any language.
// Needs ffmpeg and Playwright.
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TOUR_S } from "../src/tour.js";

const { chromium } = createRequire(import.meta.url)("playwright"); // a global install works too, as for the tests

const out = resolve(process.argv[2] || ".");
const base = process.argv[3] || "http://localhost:8000";
const FPS = 15, W = 880, H = 496; // H.264 needs even dimensions
const frames = mkdtempSync(join(tmpdir(), "lens-tour-"));

const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
await page.goto(`${base}/?tour=1&clock=manual&record=1&lang=en`);
await page.waitForFunction(() => typeof window.__lensStep === "function");
await page.evaluate(() => window.__lensStep(0));
const view = await page.$("#view");
const n = Math.round(TOUR_S * FPS);
for (let i = 0; i < n; i++) {
  await view.screenshot({ path: join(frames, `f${String(i).padStart(4, "0")}.png`) });
  await page.evaluate((dt) => window.__lensStep(dt), 1 / FPS);
}
await browser.close();

const input = ["-y", "-loglevel", "error", "-framerate", String(FPS), "-i", join(frames, "f%04d.png"), "-vf", `scale=${W}:${H}:flags=lanczos`];
execFileSync("ffmpeg", [...input, "-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "42", "-row-mt", "1", "-pix_fmt", "yuv420p", "-an", join(out, "lens.webm")]);
execFileSync("ffmpeg", [...input, "-c:v", "libx264", "-crf", "30", "-preset", "veryslow", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", join(out, "lens.mp4")]);
// the poster: the pixel scene with the split near the middle (the tour's third second)
execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", join(frames, `f${String(Math.round(2.9 * FPS)).padStart(4, "0")}.png`), "-vf", `scale=${W}:${H}:flags=lanczos`, "-quality", "82", join(out, "lens-poster.webp")]);
rmSync(frames, { recursive: true, force: true });
console.log(`wrote lens.webm, lens.mp4 and lens-poster.webp to ${out} (${n} frames)`);
