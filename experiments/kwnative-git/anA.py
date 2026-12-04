import re, json, statistics as S, glob, os
def load(f):
    d = {}; cur = None
    for l in open(f):
        m = re.match(r"== (\S+) http ([\d.]+)s .*iso=(\S+) isolateRun=(\d+) recycles=(\S+) replays=(\S+) synced=(\S+) saveErrors=(\S+) memLimitLogs=(\d+)", l)
        if m: cur = m.group(1); d[cur] = dict(http=float(m.group(2)), iso=m.group(3), run=int(m.group(4)), rec=m.group(5), ml=int(m.group(9)), se=m.group(8), outs=[], mem=[]); continue
        m = re.match(r"  \[(\d+)\] ms=\S+ code=(\S+) runs=(.*) out=(.*)", l)
        if m and cur: d[cur]["outs"].append((m.group(2), m.group(4).strip())); d[cur]["mem"] += [int(x) for x in re.findall(r"'exit', \d+, (\d+)\)", m.group(3))]
    return d
A = load("benchA.out"); A2 = load("benchA2.out"); allr = {**A, **A2}
isos = sorted({v["iso"] for v in allr.values()}); print("isolates", isos, "requests", len(allr), "memLimitLogs", sum(v["ml"] for v in allr.values()), "recycles", {v["rec"] for v in allr.values()}, "saveErrors", {v["se"] for v in allr.values()})
print("isolateRun seq", [ (k, v["iso"][:4], v["run"]) for k, v in allr.items() if v["run"] == 1 ])
LX = {}
for l in open("lx/run3.out"):
    m = re.match(r"LX (\S+) n=\d s=([\d.]+) out=(.*)", l)
    if m: LX.setdefault(m.group(1), []).append((float(m.group(2)), m.group(3)))
res = {}
for c, (d, pre, R1, R2) in {"status": (A2, "A2", 1, 21), "log": (A2, "A2", 1, 21), "diff": (A2, "A2", 1, 21), "fsck": (A, "A", 1, 5), "repack": (A, "A", 1, 5)}.items():
    per = []; outs = set(); mem = []
    for n in (1, 2, 3):
        a, b = d[f"{pre}-{c}-R{R1}-{n}"], d[f"{pre}-{c}-R{R2}-{n}"]
        per.append((b["http"] - a["http"]) / (R2 - R1))
        for x in (a, b):
            outs |= {o for code, o in x["outs"][2:]}; mem += x["mem"]
    lx = [x[0] for x in LX[c]]; lxo = {x[1] for x in LX[c]}
    med = S.median(per); lm = S.median(lx)
    res[c] = dict(per=per, med=med, lx=lx, lxmed=lm, ratio=med / lm, outs=sorted(outs), lxouts=sorted(lxo), peakMem=max(mem))
    print(f"{c:7s} prod per-run {[round(x,3) for x in per]} med {med:.3f} s | linux {[round(x,4) for x in lx]} med {lm:.4f} s | x{med/lm:.1f} | prod outs {sorted(outs)} linux {sorted(lxo)} | peak memEnd {max(mem):,}")
json.dump(res, open("anA.json", "w"), indent=1)
