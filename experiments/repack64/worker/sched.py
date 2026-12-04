# sched.py: bucket schedule from plan's "bw <b> <count> <weight>" lines -> list of (path, weight), heaviest first.
# A bucket heavier than total/R is split into ceil(w / (total/R)) sub-ranges (<= 64); the rest are packed into
# contiguous ranges of about total/R each.
import math
def schedule(stdout, R=64):
    bw = {}
    for l in stdout.splitlines():
        p = l.split("\t")
        if p[0] == "bw": bw[int(p[1])] = int(p[3])
    assert len(bw) == 256, len(bw)
    tot = sum(bw.values()); tgt = max(1, tot / R); reqs = []; a = None; acc = 0
    def close(b):
        nonlocal a, acc
        if a is not None: reqs.append((f"bucket/{a}/{b}", acc)); a = None; acc = 0
    for b in range(256):
        w = bw[b]
        if w > tgt:
            close(b); n = min(64, math.ceil(w / tgt))
            reqs += [(f"bucket/{b}/sub/{k}/{n}", w / n) for k in range(n)]; continue
        if a is None: a = b
        acc += w
        if acc >= tgt: close(b + 1)
    close(256)
    return sorted(reqs, key=lambda r: -r[1])
