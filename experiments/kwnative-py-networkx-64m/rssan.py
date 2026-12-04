# rssan.py: per shard first/last maxrss, and top per-test maxrss increments (container, KiB)
import glob, collections
inc = collections.Counter(); per = []
for f in sorted(glob.glob("o/rss-*.tsv"), key=lambda s: int(s.split("-")[1].split(".")[0])):
    rows = [l.rstrip("\n").split("\t") for l in open(f)]; prev = None
    for n, r in rows:
        r = int(r)
        if prev is not None and r > prev: inc[n] += r - prev
        prev = r
    per.append((f, int(rows[0][1]), int(rows[-1][1])))
for p in per: print(p)
print("top increments KiB:")
fi = collections.Counter()
for n, k in inc.items(): fi[n.split("::")[0]] += k
for n, k in fi.most_common(25): print(k, n)
