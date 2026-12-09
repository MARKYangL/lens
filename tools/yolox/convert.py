"""
Converts YOLOX-Tiny (ONNX, Apache-2.0, github.com/Megvii-BaseDetection/YOLOX) into the format
Lens's own WebGL inference engine runs: a list of fused operations (JSON) and their weights (binary).

  conv (+ bias, + SiLU, + residual add)   every Conv, with the Sigmoid·Mul after it and an Add that follows
  focus                                    the space-to-depth input layer (four Slices and a Concat)
  maxpool, up2, concat                     the SPP pooling, the 2x nearest upsampling, channel concatenation
  heads                                    per stride: box (4), objectness (1) and the vehicle classes only

Conv weights are stored as int8 per output channel (one float scale each), except small layers,
which stay float32; biases are float32.
Usage: python3 convert.py yolox_tiny.onnx out_prefix
"""
import sys, json
import numpy as np
import onnx
from onnx import numpy_helper, helper

VEHICLES = [2, 3, 5, 7]  # COCO: car, motorcycle, bus, truck
MIN_QUANT = 1024        # conv weights with fewer elements stay float32

m = onnx.load(sys.argv[1]); g = m.graph
init = {i.name: numpy_helper.to_array(i) for i in g.initializer}
consts = {}
for n in g.node:
    if n.op_type == "Constant":
        consts[n.output[0]] = numpy_helper.to_array(helper.get_attribute_value(n.attribute[0]))
val = lambda name: init.get(name, consts.get(name))
users = {}
for n in g.node:
    for i in n.input: users.setdefault(i, []).append(n)
producer = {o: n for n in g.node for o in n.output}
attr = lambda n: {a.name: helper.get_attribute_value(a) for a in n.attribute}

# shapes, for the channel counts of every tensor
inferred = onnx.shape_inference.infer_shapes(m)
shape = {vi.name: [d.dim_value for d in vi.type.tensor_type.shape.dim] for vi in list(inferred.graph.value_info) + list(inferred.graph.input) + list(inferred.graph.output)}

ops, blob, done = [], bytearray(), set()
def put(arr):
    off = len(blob); blob.extend(arr.tobytes())
    while len(blob) % 4: blob.append(0)
    return off

# the per-stride heads: Concat(reg, Sigmoid(obj), Sigmoid(cls)) feeding the final Reshape
heads = []
for n in g.node:
    if n.op_type == "Concat" and len(n.input) == 3 and producer.get(n.input[1], None) is not None and producer[n.input[1]].op_type == "Sigmoid":
        reg, obj, cls = n.input[0], producer[n.input[1]].input[0], producer[n.input[2]].input[0]
        heads.append({"reg": reg, "obj": obj, "cls": cls, "size": shape[reg][2]})
        done.add(n.name)
head_cls = {h["cls"] for h in heads}

def silu_after(t):
    """If t feeds exactly Sigmoid(t) and Mul(t, sigmoid), the Mul's output; else None."""
    us = users.get(t, [])
    if len(us) != 2: return None
    sig = next((u for u in us if u.op_type == "Sigmoid"), None)
    mul = next((u for u in us if u.op_type == "Mul"), None)
    if not sig or not mul or set(mul.input) != {t, sig.output[0]}: return None
    done.update([sig.name, mul.name]); return mul.output[0]

for n in g.node:
    if n.name in done: continue
    t = n.op_type
    if t == "Conv":
        a = attr(n); W = val(n.input[1]).astype(np.float32); b = val(n.input[2]).astype(np.float32) if len(n.input) > 2 else np.zeros(W.shape[0], np.float32)
        assert a.get("group", 1) == 1 and a["kernel_shape"][0] == a["kernel_shape"][1]
        out = n.output[0]
        if out in head_cls: W, b = W[VEHICLES], b[VEHICLES]
        act = None; res = None
        s = silu_after(out)
        if s: act, out = "silu", s
        us = users.get(out, [])
        if act and len(us) == 1 and us[0].op_type == "Add":
            add = us[0]; res = [i for i in add.input if i != out][0]; out = add.output[0]; done.add(add.name)
        op = {"op": "conv", "in": n.input[0], "out": out, "k": a["kernel_shape"][0], "s": a["strides"][0], "pad": a["pads"][0],
              "cin": int(W.shape[1]), "cout": int(W.shape[0]), "act": act, "res": res}
        if W.size >= MIN_QUANT:
            scale = np.abs(W.reshape(W.shape[0], -1)).max(1) / 127.0; scale[scale == 0] = 1e-12
            q = np.clip(np.round(W / scale[:, None, None, None]), -127, 127).astype(np.int8)
            op.update(wq="i8", w=put(q), scale=put(scale.astype(np.float32)))
        else:
            op.update(wq="f32", w=put(W))  # small layers (the heads' last convs) are sensitive and cheap to keep exact
        op["b"] = put(b)
        ops.append(op)
        if n.output[0] in head_cls:
            for h in heads:
                if h["cls"] == n.output[0]: h["cls"] = out
    elif t == "Concat" and all(producer.get(i) is not None and producer[i].op_type == "Slice" for i in n.input):
        # Focus: each input is x[:, :, r0::2, c0::2]; record (row, col) offsets in concat order
        order = []
        for i in n.input:
            sl = producer[i]; starts = val(sl.input[1]).tolist(); axes = val(sl.input[3]).tolist()
            src = producer.get(sl.input[0]); offs = dict(zip(axes, starts))
            if src is not None and src.op_type == "Slice":
                s2 = val(src.input[1]).tolist(); a2 = val(src.input[3]).tolist(); offs.update(dict(zip(a2, s2)))
            order.append([int(offs.get(2, 0)), int(offs.get(3, 0))])
        ops.append({"op": "focus", "out": n.output[0], "order": order})
    elif t == "Concat" and any(producer.get(i) is not None and producer[i].op_type == "Reshape" for i in n.input):
        continue  # the decoder's concatenation of the flattened heads
    elif t == "Concat":
        ops.append({"op": "concat", "ins": list(n.input), "out": n.output[0]})
    elif t == "MaxPool":
        a = attr(n); assert a["strides"] == [1, 1]
        ops.append({"op": "maxpool", "in": n.input[0], "out": n.output[0], "k": a["kernel_shape"][0]})
    elif t == "Resize":
        ops.append({"op": "up2", "in": n.input[0], "out": n.output[0]})
    elif t in ("Slice", "Constant", "Reshape", "Transpose", "Sigmoid", "Mul", "Add"):
        if t in ("Sigmoid", "Mul", "Add") and not any(o in head_cls or o in [h["obj"] for h in heads] for o in n.input):
            # only the heads' sigmoids, and the final reshape/transpose, are left to the decoder
            if t != "Sigmoid": raise SystemExit(f"unfused {t} {n.name}")
        continue
    else:
        raise SystemExit(f"unsupported op {t}")

# channels and size of every tensor the engine creates
size = int(shape[g.input[0].name][2])
tensors = {}
for o in ops:
    if o["op"] == "focus": tensors[o["out"]] = {"c": 12, "h": size // 2, "w": size // 2}
for o in ops:
    if o["op"] == "conv":
        src = tensors[o["in"]]; h = (src["h"] + 2 * o["pad"] - o["k"]) // o["s"] + 1
        tensors[o["out"]] = {"c": o["cout"], "h": h, "w": h}
    elif o["op"] in ("maxpool",): tensors[o["out"]] = dict(tensors[o["in"]])
    elif o["op"] == "up2": s = tensors[o["in"]]; tensors[o["out"]] = {"c": s["c"], "h": s["h"] * 2, "w": s["w"] * 2}
    elif o["op"] == "concat": s = [tensors[i] for i in o["ins"]]; tensors[o["out"]] = {"c": sum(x["c"] for x in s), "h": s[0]["h"], "w": s[0]["w"]}
for h in heads: h["stride"] = size // h["size"]
heads.sort(key=lambda h: h["stride"])
model = {"name": "YOLOX-Tiny", "license": "Apache-2.0", "source": "https://github.com/Megvii-BaseDetection/YOLOX", "input": size,
         "classes": ["car", "motorcycle", "bus", "truck"], "ops": ops, "tensors": tensors,
         "heads": [{"stride": h["stride"], "reg": h["reg"], "obj": h["obj"], "cls": h["cls"]} for h in heads]}
open(sys.argv[2] + ".json", "w").write(json.dumps(model, separators=(",", ":")))
open(sys.argv[2] + ".bin", "wb").write(bytes(blob))
print(len(ops), "ops,", len(blob), "bytes,", "heads", [(h["stride"], tensors[h["cls"]]) for h in heads])
