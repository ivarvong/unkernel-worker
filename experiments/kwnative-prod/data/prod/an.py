#!/usr/bin/env python3
# an.py OUTFILE...: per-run warm time = (wall_hi - wall_lo)/(hi - lo) for each pair i, n=3 median; isolate ids seen
import re, sys, statistics as st, collections
R, iso = {}, []
for f in sys.argv[1:]:
    for m in re.finditer(r"== (\S+) http ([0-9.]+)s .*?iso=(\S+) isolateRun=(\S+) .*?memLimitLogs=(\d+)", open(f).read()):
        R[m.group(1)] = float(m.group(2)); iso.append((m.group(1), m.group(3), m.group(4), m.group(5)))
pairs = collections.defaultdict(dict)
for t, s in R.items():
    m = re.match(r"(w2?-\w+)-r(\d+)-(\d+)$", t)
    if m: pairs[m.group(1)].setdefault(m.group(3), {})[int(m.group(2))] = s
for w, by in sorted(pairs.items()):
    est = []
    for i, d in sorted(by.items()):
        if len(d) == 2: lo, hi = sorted(d); est.append((d[hi] - d[lo]) / (hi - lo))
    print(f"{w}: per-run s = {[round(e, 3) for e in est]} median {round(st.median(est), 3) if est else None} (pairs {dict(by)})")
ids = collections.Counter(i[1] for i in iso)
print("isolates:", dict(ids), "memLimitLogs total:", sum(int(i[3]) for i in iso), "requests:", len(iso))
