"""
Writes tests/fixtures/yolox-tiny-pattern.json: the reference (reference.py) outputs of the converted
model for a synthetic picture that the tests can regenerate (no camera frame in the repository),
sampled at fixed positions. Usage: python3 fixture.py ../../media/models/yolox-tiny out.json
"""
import sys, json
import numpy as np
from reference import load, run

def pattern(S):
    """RGBA bytes: a smooth gradient with blocks, the same as patternRGBA() in tests/nn.test.mjs."""
    y, x = np.mgrid[0:S, 0:S]
    r = (x * 255 // (S - 1)); g = (y * 255 // (S - 1)); b = ((x // 32 + y // 32) % 2) * 200 + 20
    return np.stack([r, g, b, np.full_like(r, 255)], -1).astype(np.uint8)

if __name__ == "__main__":
    m = load(sys.argv[1]); S = m["input"]
    rgba = pattern(S).astype(np.float32)
    x = rgba[None, :, :, [2, 1, 0]].transpose(0, 3, 1, 2).copy()  # BGR, 1×3×S×S
    out = run(m, x); fix = {}
    for k, v in out.items():
        flat = v.reshape(-1); idx = np.linspace(0, flat.size - 1, 24).astype(int)
        fix[k] = {"size": int(flat.size), "at": idx.tolist(), "v": [float(f) for f in flat[idx]]}
    json.dump(fix, open(sys.argv[2], "w"))
