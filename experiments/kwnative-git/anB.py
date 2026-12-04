import re, json, statistics as S
d = {}; cur = None
for l in open("benchB.out"):
    m = re.match(r"== (\S+) http ([\d.]+)s wallMs=(\d+) iso=(\S+) isolateRun=(\d+) err=(.*)", l)
    if m: cur = m.group(1); d[cur] = dict(http=float(m.group(2)), wall=int(m.group(3)), iso=m.group(4), run=int(m.group(5)), err=m.group(6).strip(), outs=[], codes=[]); continue
    m = re.match(r"  \[\d+\] code=(\S+) .*out='(.*)'$", l)
    if m and cur: d[cur]["codes"].append(m.group(1)); d[cur]["outs"].append(re.sub(r" us=\d+", "", m.group(2)).replace("\\t", " "))
print("requests", len(d), "errors", [k for k, v in d.items() if v["err"] != "None"], "nonzero codes", [k for k, v in d.items() if any(c != "0" for c in v["codes"])])
iso = {}
for k, v in d.items(): iso.setdefault(v["iso"], []).append(v["run"])
print("loader isolates:", {i: (min(r), max(r), len(r), r == sorted(r)) for i, r in iso.items()})
LX = {}
for l in open("lx/b1.out"):
    m = re.match(r"LX[BL] n=\d (\S+)\s+(.*?)\s+(?:us=)?(\d+)$", l.strip()) or re.match(r"LX[BL] n=\d (\S+) (ck=\S+) us=(\d+)", l.strip())
    if m: LX.setdefault(m.group(1), []).append((int(m.group(3)) / 1000, m.group(2)))
names = {"fib": "fib36", "nbody": "nbody5M", "qsort": "qsort2M", "sha": "sha256_8M", "chase": "chase5M", "LF": "luafib32", "LT": "luatab250k", "LS": "luastr100k"}
res = {}
for k, nm in names.items():
    per = []; outs = set()
    for n in (1, 2, 3):
        a, b = d[f"B-{k}-R1-{n}"], d[f"B-{k}-R4-{n}"]
        cold = a["run"] == 1 or b["run"] == 1 or a["iso"] != b["iso"]
        per.append(((b["wall"] - a["wall"]) / 3, cold)); outs |= set(a["outs"] + b["outs"])
    warm = [p for p, c in per if not c]; med = S.median(warm if warm else [p for p, c in per])
    lx = [x[0] for x in LX[nm]]; lm = S.median(lx)
    res[k] = dict(name=nm, per=per, med=med, lx=lx, lxmed=lm, ratio=med / lm, outs=sorted(outs), lxouts=sorted({x[1] for x in LX[nm]}))
    print(f"{nm:11s} prod per-run ms {[(round(p), 'cold' if c else 'warm') for p, c in per]} med(warm) {med:.0f} | linux ms {[round(x,1) for x in lx]} med {lm:.1f} | x{med/lm:.2f} | prod {sorted(outs)} | linux {sorted({x[1] for x in LX[nm]})}")
json.dump(res, open("anB.json", "w"), indent=1)
