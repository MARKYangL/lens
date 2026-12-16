# Demo scenes and showcase clip: plan

**Spec:** `docs/superpowers/specs/2026-12-16-demo-scenes-design.md`

## Tasks

1. **Tour timeline (pure).**
   - `src/tour.js` exports:
     - `TOUR`: a list of `{ scene, preset }`;
     - `STEP_S = 2`;
     - `TOUR_S`;
     - `tourAt(t, { sweep = true })`, which returns `{ index, scene, preset, split }`.
   - The split is `0.5 + 0.35·sin(2πt / 4)`, or 0.5 without the sweep.
   - Tests in `tests/tour.test.mjs`:
     - steps change every 2 s;
     - the timeline wraps after `TOUR_S`;
     - the split stays in [0.15, 0.85];
     - every scene and preset named in the tour exists.
2. **Scenes.**
   - `src/scenes.js` exports `SCENES`, a list of `{ id, name: {en, zh}, create(ctx, W, H) → draw(t) }`. The lake moves there unchanged, and pixel, city and sakura are added.
   - `demoSource(sceneId = "lake")` in `src/sources.js` uses them.
   - The scene picker (`#scene` select) and `?scene=` live in `index.html` and `src/main.js`.
   - The tests are e2e: each scene renders non-blank and differs from the lake.
3. **Tour mode in the page.**
   - `?tour=1` runs the tour from `src/tour.js` and shows its label in `#tour-label`.
   - Pointer, key or wheel input stops it.
   - `?clock=manual` exposes `window.__lensStep(dt)` for recording, and `&record=1` hides the label and the HUD.
   - The e2e checks that the tour switches the scene and the preset and moves the split, and that a click stops it.
4. **Recording.**
   - `tools/record-tour.mjs <outDir>` writes `lens.webm`, `lens.mp4` and `lens-poster.webp` at 880×495 and 15 fps.
   - Both Lens READMEs get a line on the scenes and the tour.
5. **Personal site.**
   - The Lens card's lower image becomes the clip.
   - `main.js` plays every `.demo-video` only while it is on screen.
   - Both READMEs update the demo clip line.
   - The page is checked in both languages, with and without reduced motion.
