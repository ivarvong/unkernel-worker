#!/usr/bin/env python3
# summarize.py <sweeps dir>: one CSV of every point of every sweep (all.csv), and the $ vs wall Pareto front per sweep.
import json, sys, os, glob, csv
d = sys.argv[1]
rows = []
for f in sorted(glob.glob(os.path.join(d, "*.json"))):
    try: j = json.load(open(f))
    except Exception: continue
    if "rows" not in j or "grid" not in j: continue
    for r in j["rows"]:
        rows.append({"sweep": j["grid"]["name"], "workload": j["grid"]["workload"], "local": j.get("local"), **r})
if not rows: sys.exit("no sweeps")
cols = []
for r in rows:
    for k in r:
        if k not in cols: cols.append(k)
with open(os.path.join(d, "all.csv"), "w", newline="") as fh:
    w = csv.DictWriter(fh, fieldnames=cols); w.writeheader(); [w.writerow(r) for r in rows]
out = ["# Pareto fronts ($/run vs wall), per sweep and pass", ""]
for key in sorted({(r["sweep"], r["pass"]) for r in rows}):
    pts = [r for r in rows if (r["sweep"], r["pass"]) == key and r.get("passed") == r.get("jobs")]
    front = [p for p in pts if not any((q["usd"] <= p["usd"] and q["wall_s"] <= p["wall_s"]) and (q["usd"] < p["usd"] or q["wall_s"] < p["wall_s"]) for q in pts)]
    out.append(f"- {key[0]} ({key[1]}): " + ", ".join(f"{p['point']} (${p['usd']}, {p['wall_s']} s)" for p in sorted(front, key=lambda p: p["usd"])))
open(os.path.join(d, "pareto.md"), "w").write("\n".join(out) + "\n")
print("\n".join(out))
