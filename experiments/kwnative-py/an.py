#!/usr/bin/env python3
# an.py: per-run prod time per command from timings.ndjson (request pairs R1/R2), isolate continuity, raw codes/outputs
import json, os, statistics as st, glob
W = os.path.dirname(os.path.abspath(__file__))
T = {}
for l in open(os.path.join(W, "timings.ndjson")):
    j = json.loads(l); T[j["tag"]] = j
out = {}
for c, (r1, r2) in {"pass": (1, 11), "smoke": (1, 11), "imports": (1, 11), "cpu": (1, 4)}.items():
    v = []
    for n in (1, 2, 3):
        a, b = T.get(f"B-{c}-R{r1}-{n}"), T.get(f"B-{c}-R{r2}-{n}")
        if a and b: v.append(round((b["http"] - a["http"]) / (r2 - r1), 4))
    out[c] = {"runs": v, "median": st.median(v) if v else None}
    print(c, out[c])
tags = [t for t in T if t.startswith(("warm", "B-", "bis-"))]
isos = [(t, T[t]["iso"], T[t]["isolateRun"], T[t]["recycles"]) for t in tags]
print("requests", len(tags), "isolates", sorted(set(i[1] for i in isos)), "recycles", sorted(set(i[3] for i in isos)))
prev = None
for t, i, r, _ in isos:
    if prev and (i != prev[0] or r != prev[1] + 1): print("  isolate change/jump at", t, prev, (i, r))
    prev = (i, r)
bad, nat, outs = 0, 0, {}
for f in sorted(glob.glob(os.path.join(W, "raw", "[Bbw]*.json"))):
    j = json.load(open(f)); ml = sum("exceeded its memory limit" in str(x) for x in j.get("logs", []))
    if ml or j.get("error"): print("  !!", os.path.basename(f), ml, j.get("error"))
    for r in j.get("results", [])[1:]:
        for x in (r.get("wasmExec") or {}).get("runs", []):
            nat += 1; bad += (x.get("code") != 0 or not x.get("native"))
        if r.get("code") != 0: bad += 1
        o = str(r.get("out", "")).strip()
        if o != "prep": outs[o[:80]] = outs.get(o[:80], 0) + 1
print("native python runs", nat, "bad", bad); [print("  out", k, "x", v) for k, v in outs.items()]
json.dump(out, open(os.path.join(W, "an.json"), "w"), indent=1)
