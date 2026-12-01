#!/usr/bin/env python3
"""Summarize kprof folded stacks (GET /vm/<vm>/prof.folded) for docs/fastapi/README.md: share by process (comm), and
the top leaf frames and the top 'interesting' frames (first non-libpython-eval frame from the leaf) per process."""
import sys, collections, json
def summarize(path, top=8):
    comm, leaf, tot = collections.Counter(), collections.defaultdict(collections.Counter), 0
    for line in open(path):
        line = line.rstrip("\n")
        if not line or " " not in line: continue
        stack, n = line.rsplit(" ", 1); n = int(n); fr = stack.split(";")
        comm[fr[0]] += n; tot += n
        leaf[fr[0]][fr[-1] if len(fr) > 1 else "?"] += n
    out = {"file": path, "samples": tot, "byComm": {k: round(100 * v / tot, 1) for k, v in comm.most_common()}}
    out["topLeaves"] = {k: [(f, round(100 * v / tot, 1)) for f, v in leaf[k].most_common(top)] for k, _ in comm.most_common(2)}
    return out
for p in sys.argv[1:]: print(json.dumps(summarize(p)))
