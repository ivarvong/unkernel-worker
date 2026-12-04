#!/usr/bin/env python3
# an.py [DIR]: per-run = (http wall R6 - R1)/5 for each k,n from timings.ndjson (last record per tag), medians; with isolates/codes
import json, os, statistics as st, sys
W = os.path.dirname(os.path.abspath(__file__))
t = {}
for l in open(os.path.join(W, "timings.ndjson")): r = json.loads(l); t[r["tag"]] = r
d = sys.argv[1] if len(sys.argv) > 1 else "raw"
for k in "CDQ":
    v = []
    for n in (1, 2, 3):
        a, b = f"{k}-R1-{n}", f"{k}-R6-{n}"
        if a in t and b in t and os.path.exists(os.path.join(W, d, b + ".json")):
            v.append(round((t[b]["http"] - t[a]["http"]) / 5, 3))
    if v: print(k, "per-run s", v, "median", st.median(v))
