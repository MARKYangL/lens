/**
 * The showcase tour (?tour=1): a fixed sequence of demo scenes and presets, STEP_S seconds each,
 * with the before/after split sweeping back and forth. Pure, so the timeline is unit-tested.
 */
export const STEP_S = 2;
export const TOUR = [
  { scene: "lake", preset: "comic" },
  { scene: "pixel", preset: "neon" },
  { scene: "pixel", preset: "glitch" },
  { scene: "city", preset: "thermal" },
  { scene: "city", preset: "print" },
  { scene: "sakura", preset: "oil" },
  { scene: "sakura", preset: "canny" },
];
export const TOUR_S = TOUR.length * STEP_S;
const SWEEP_S = 4; // one full back-and-forth of the split

/** What the tour shows at time t (seconds since it started). */
export function tourAt(t, { sweep = true } = {}) {
  const u = ((t % TOUR_S) + TOUR_S) % TOUR_S;
  const index = Math.floor(u / STEP_S);
  const split = sweep ? 0.5 + 0.35 * Math.sin((2 * Math.PI * t) / SWEEP_S) : 0.5;
  return { index, ...TOUR[index], split };
}
