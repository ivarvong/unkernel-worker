# agg3.py [tags]: variant table from r3.ndjson (B and A; slow = first text > 5,000 ms).
import json, sys, statistics as st, collections
tags = set(sys.argv[1].split(",")) if len(sys.argv) > 1 and sys.argv[1] != "--all" else None
rs = [json.loads(l) for l in open("r3.ndjson")]
# Cold: the first clone of an image (it builds the range image and fills Workers Cache) or a clone that took > 20 s.
IMG = {"m112": "pi112", "m128": "pi128", "k112": "pk112", "n96": "pn96", "z128": "pz128"}  # pi2 (base, swp*, zonly): built and cached before
first = {}
for r in sorted(rs, key=lambda r: r.get("at", "")):
    if r.get("prompt") in ("A", "B", "C") and r["variant"] in IMG: first.setdefault(IMG[r["variant"]], r["vm"])
cold = lambda r: r["vm"] == first.get(IMG.get(r["variant"], "")) or (r["clone"].get("ms") or 0) > 20000
g = collections.defaultdict(list)
for r in rs:
    if "--all" not in sys.argv and r.get("prompt") in ("A", "B", "C") and cold(r): continue
    if r.get("done") or r.get("prompt") not in ("A", "B", "C") or (tags and r["tag"] not in tags): continue
    g[(r["variant"], r["prompt"])].append(r)
def q(xs, p): xs = sorted(xs); return xs[min(len(xs) - 1, int(round(p * (len(xs) - 1))))]
cols = ["saves", "syncMs", "r2Chunks", "d_pswpin", "d_pswpout", "d_pgmajfault", "d_workingset_refault_file", "pre_piVmRSS", "pre_piVmSwap", "pre_MemAvailable", "isoKernels"]
print("| variant | prompt | n | first text median | p90 | max | slow (>5 s) | " + " | ".join(c + " med" for c in cols) + " |")
print("|" + "---|" * (7 + len(cols)))
for (v, p), xs in sorted(g.items()):
    ft = [x["firstText"] for x in xs if x.get("firstText")]
    miss = len(xs) - len(ft)
    if not ft: print(f"| {v} | {p} | {len(xs)} | no text |"); continue
    c = [f"{st.median([x[k] for x in xs if x.get(k) is not None]):g}" if any(x.get(k) is not None for x in xs) else "-" for k in cols]
    print(f"| {v} | {p} | {len(ft)}{'+%dnotext' % miss if miss else ''} | {st.median(ft):,.0f} | {q(ft, .9):,} | {max(ft):,} | {sum(1 for f in ft if f > 5000)}/{len(ft)} | " + " | ".join(c) + " |")
