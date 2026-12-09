"""
Runs a converted model (convert.py output) in numpy, operation by operation, exactly as the WebGL
engine is meant to: the reference the engine's outputs are checked against.
Usage: python3 reference.py model_prefix input.npy out.npz   (input: 1x3xSxS float32, BGR 0-255)
"""
import sys, json
import numpy as np

def load(prefix):
    m = json.load(open(prefix + ".json")); blob = open(prefix + ".bin", "rb").read()
    def arr(off, n, dt): return np.frombuffer(blob, dt, n, off)
    for o in m["ops"]:
        if o["op"] == "conv":
            k, ci, co = o["k"], o["cin"], o["cout"]
            if o["wq"] == "i8":
                q = arr(o["w"], co * ci * k * k, np.int8).reshape(co, ci, k, k).astype(np.float32)
                o["W"] = q * arr(o["scale"], co, np.float32)[:, None, None, None]
            else:
                o["W"] = arr(o["w"], co * ci * k * k, np.float32).reshape(co, ci, k, k).copy()
            o["B"] = arr(o["b"], co, np.float32)
    return m

def conv(x, W, B, s, pad):
    c, h, w = x.shape; co, ci, k, _ = W.shape
    xp = np.pad(x, ((0, 0), (pad, pad), (pad, pad)))
    ho = (h + 2 * pad - k) // s + 1
    cols = np.stack([xp[:, i:i + s * ho:s, j:j + s * ho:s] for i in range(k) for j in range(k)], 1)  # c, k*k, ho, ho
    return np.einsum("opq,pqhw->ohw", W.reshape(co, ci, k * k), cols) + B[:, None, None]

def run(m, x):
    t = {}
    for o in m["ops"]:
        if o["op"] == "focus":
            t[o["out"]] = np.concatenate([x[0][:, r::2, c::2] for r, c in o["order"]], 0)
        elif o["op"] == "conv":
            y = conv(t[o["in"]], o["W"], o["B"], o["s"], o["pad"])
            if o["act"] == "silu": y = y / (1 + np.exp(-y))
            if o["res"]: y = y + t[o["res"]]
            t[o["out"]] = y.astype(np.float32)
        elif o["op"] == "maxpool":
            k = o["k"]; p = k // 2; a = t[o["in"]]; ap = np.pad(a, ((0, 0), (p, p), (p, p)), constant_values=-np.inf)
            t[o["out"]] = np.max(np.stack([ap[:, i:i + a.shape[1], j:j + a.shape[2]] for i in range(k) for j in range(k)]), 0)
        elif o["op"] == "up2":
            t[o["out"]] = t[o["in"]].repeat(2, 1).repeat(2, 2)
        elif o["op"] == "concat":
            t[o["out"]] = np.concatenate([t[i] for i in o["ins"]], 0)
    return {f"s{h['stride']}_{k}": t[h[k]] for h in m["heads"] for k in ("reg", "obj", "cls")}

if __name__ == "__main__":
    m = load(sys.argv[1]); x = np.load(sys.argv[2])
    np.savez(sys.argv[3], **run(m, x))

def decode(m, out, thr=0.3, nms_iou=0.45):
    """Heads → [(x0, y0, x1, y1, score, class)] in input pixels: box = (grid + offset) * stride,
    size = exp(log size) * stride, score = sigmoid(obj) * sigmoid(best vehicle class); then NMS."""
    sig = lambda v: 1 / (1 + np.exp(-v))
    dets = []
    for h in m["heads"]:
        s = h["stride"]; reg, obj, cls = (out[f"s{s}_{k}"] for k in ("reg", "obj", "cls"))
        n = obj.shape[1]; ys, xs = np.mgrid[0:n, 0:n]
        c = sig(cls); best = c.argmax(0); score = sig(obj[0]) * c.max(0)
        cx, cy = (reg[0] + xs) * s, (reg[1] + ys) * s; w, hh = np.exp(reg[2]) * s, np.exp(reg[3]) * s
        for y, x in zip(*np.nonzero(score > thr)):
            dets.append((cx[y, x] - w[y, x] / 2, cy[y, x] - hh[y, x] / 2, cx[y, x] + w[y, x] / 2, cy[y, x] + hh[y, x] / 2, float(score[y, x]), int(best[y, x])))
    dets.sort(key=lambda d: -d[4]); keep = []
    for d in dets:
        if all(iou(d, k) < nms_iou for k in keep): keep.append(d)
    return keep

def iou(a, b):
    ix = max(0, min(a[2], b[2]) - max(a[0], b[0])); iy = max(0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy; return inter / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter + 1e-9)
