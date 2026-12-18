# Media credits

## i495.webm, i495.mp4, i495-background.jpg

Derived from **“I495 towards i270 spur from bradley blvd 20201123 171152609.webm”** by **G. Edward Johnson**,
licensed under [Creative Commons Attribution 4.0 International](https://creativecommons.org/licenses/by/4.0/).
Source: https://commons.wikimedia.org/wiki/File:I495_towards_i270_spur_from_bradley_blvd_20201123_171152609.webm

Changes: stabilised (vid.stab, tripod mode), cropped, scaled to 960×540, audio removed, re-encoded.
`i495-background.jpg` is the per-pixel median of the stabilised clip (the empty road).
These derived files are shared under the same CC BY 4.0 license.

`tests/fixtures/i495-road.gray.gz` and `tests/fixtures/i495-autocal.json.gz` are derived from the same clip: the empty road as the page's background model had it on one run (8-bit gray), and the boxes of the vehicles it tracked on that run (numbers only). They are the input of a unit test and are shared under the same license.

## models/yolox-tiny.json, models/yolox-tiny.bin

Converted from the **YOLOX-Tiny** COCO weights (`yolox_tiny.onnx`, release 0.1.1rc0) by Megvii,
licensed under the [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0).
Source: https://github.com/Megvii-BaseDetection/YOLOX

Changes: converted with `tools/yolox/convert.py` (batch-norm already folded in the ONNX export;
convolutions fused with their activation and residual add; larger layers quantised to int8 per output channel).
