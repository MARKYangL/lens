# Demo scenes and a showcase clip: design

## Why

The filters page has one demo scene (a lake). Visitors who have no camera, or who do not upload anything, see every filter on the same picture. On the owner's personal site, the Lens card shows that lake as a still image, so a visitor cannot tell what Lens does without opening it.

## What

1. **Three more demo scenes, drawn in code like the lake.** They must be original, not taken from or imitating an existing game or anime:
   - **pixel**: a pixel-art side-scrolling game level with a small original character running and jumping, coins, brick platforms and parallax hills;
   - **city**: an anime-style rainy city at night with neon signs, lit windows, rain and reflections on the wet street;
   - **sakura**: a street at dusk with falling cherry petals, a gradient sky and power-line silhouettes.

   Each scene is deterministic (seeded), 1280×720, animated, and loads no files. A scene picker sits next to the Demo scene button, and `?scene=<id>` opens one.
2. **A showcase tour (`?tour=1`).** It plays a fixed sequence of scene and preset pairs, about 2 s each. The before/after split sweeps back and forth, and a label names the scene and the effect. Any pointer, key or wheel input stops it for good. With reduced motion the split does not sweep. The page's default behaviour is unchanged: there is no tour without the parameter.
3. **A recorded clip of the tour for the personal site.** A script in `tools/` drives the tour on a manual clock (`?tour=1&clock=manual`) and screenshots the picture frame by frame. ffmpeg encodes about 14 s at 880×496 as WebM and MP4, under a few hundred KB, plus a poster. The clip carries no label, so it reads in either language. On the personal site it replaces the Lens card's still image, with the same rules as the traffic clip: it plays only while on screen, never with reduced motion, and opens the live demo when clicked.

## Not

- No real game or anime footage, and no video files in Lens.
- No live Lens embedded in the personal site: a second WebGL pipeline on every visit would slow the page, above all on phones.

## Tests

- **Unit:** the tour timeline (`tourAt`) covers step boundaries, wrap-around and the split staying inside the picture.
- **e2e:**
  - every scene renders, and each looks different from the others;
  - `?scene=` and the picker switch scenes;
  - the tour changes the scene and the preset, and moves the split;
  - a click stops the tour.
