// Accessibility checks in a real browser (Playwright + Chromium), on both pages and in both themes:
//   1. every visible piece of text has WCAG AA contrast against its background
//   2. every form control has an accessible name
// Usage: serve the folder (npm run serve), then  BASE=http://localhost:8000 npm run a11y
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import { lowContrast } from "./contrast.mjs";

const BASE = process.env.BASE || "http://localhost:8000";
const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
let failed = false;
const check = (ok, msg) => { console.log(`${ok ? "ok  " : "FAIL"} ${msg}`); if (!ok) failed = true; };

/** Controls a screen reader would announce without a name: no label, aria-label, aria-labelledby or title. */
const unnamed = (page) => page.evaluate(() => [...document.querySelectorAll("input:not([type=hidden]), select, textarea")]
  .filter((el) => el.checkVisibility?.() !== false)
  .filter((el) => !(el.labels?.length || el.getAttribute("aria-label")?.trim() || el.getAttribute("aria-labelledby") || el.title?.trim()))
  .map((el) => el.id || el.name || el.outerHTML.slice(0, 60)));

const PAGES = [
  ["filters", "/?lang=en", "canvas"],
  ["filters after a benchmark, with the CPU comparison shown", "/?lang=en#canny", "canvas", async (page) => { await page.click("#bench"); await page.waitForFunction(() => document.querySelector("#b-match")?.textContent.trim(), null, { timeout: 120_000 }); }],
  ["filters, Chinese", "/?lang=zh", "canvas"],
  // with entries in the violation log (speeding, a plate read) and the GPU/CPU comparison run
  ["traffic camera (simulated road)", "/traffic.html?seed=11&lang=en", "canvas", (page) => page.waitForSelector(".viol", { timeout: 120_000 })],
  ["traffic camera (recorded clip)", "/traffic.html?src=video&det=classic&lang=en", "canvas"],
  ["traffic camera (live source)", "/traffic.html?src=live&cam=test-i495&video=media/i495.webm&det=classic&lang=en", "canvas"],
];
for (const scheme of ["light", "dark"]) {
  for (const [name, path, ready, after] of PAGES) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, colorScheme: scheme });
    // Traffic Watch's published files are not served here
    await page.route("**/traffic-watch/data/**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
    await page.goto(BASE + path);
    await page.waitForSelector(ready);
    await page.waitForTimeout(1500); // the first frames and the panels they fill
    if (after) await after(page);
    const low = await lowContrast(page);
    check(low.length === 0, `${name}, ${scheme}: all text has AA contrast${low.length ? ` (${low.length}: ${low.slice(0, 5).join("; ")})` : ""}`);
    if (scheme === "light") { const bare = await unnamed(page); check(bare.length === 0, `${name}: every form control has a name${bare.length ? ` (${bare.join(", ")})` : ""}`); }
    await page.close();
  }
}
await browser.close();
process.exit(failed ? 1 : 0);
