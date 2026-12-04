# plan.py S T: LPT-shard networkx's collected items (o/nodeids.txt) by container time (o/nx0.xml) into S shards; files > T s split by test function
import xml.etree.ElementTree as ET, collections, os, json, sys, re
S, T = int(sys.argv[1]), float(sys.argv[2]); sp = "repos/spnx/networkx"
def modfile(cn):
    parts = cn.split(".")
    for i in range(len(parts), 0, -1):
        if os.path.isfile(os.path.join(sp, *parts[:i]) + ".py"): return "/".join(parts[:i]) + ".py", parts[i:]
    return None, None
tm = {}; skipmods = []
for tc in ET.parse("o/nx0.xml").iter("testcase"):
    cn, nm, t = tc.get("classname"), tc.get("name"), float(tc.get("time"))
    if cn == "": skipmods.append(nm.replace(".", "/") + ".py"); continue
    f, rest = modfile(cn); tm["::".join([f] + rest + [nm])] = t
ids = [l.strip() for l in open("o/nodeids.txt") if l.strip()]
miss = [i for i in ids if i not in tm]; print("nodeids", len(ids), "timed", len(ids) - len(miss), "missing", len(miss), miss[:3])
byfile = collections.defaultdict(list)
for i in ids: byfile[i.split("::")[0]].append(i)
units = []  # (cost, [args])
OV = 0.04
for f, its in byfile.items():
    c = sum(tm.get(i, 0) for i in its)
    if c <= T: units.append((c + OV, [f])); continue
    g = collections.defaultdict(list)
    for i in its: g[re.sub(r"\[.*$", "", i)].append(i)
    for k, v in g.items():
        cg = sum(tm.get(i, 0) for i in v)
        if cg <= T or len(v) == 1: units.append((cg + OV, [k]))
        else:  # split params
            for i in v: units.append((tm.get(i, 0) + 0.002, [i]))
for f in skipmods: units.append((OV, [f]))
units.sort(key=lambda u: -u[0]); sh = [[0.0, []] for _ in range(S)]
for c, a in units: m = min(sh, key=lambda s: s[0]); m[0] += c; m[1] += a
for s in sh: s[1].sort()
print("units", len(units), "max unit", round(units[0][0], 2), units[0][1][:1], "shard costs", [round(s[0], 2) for s in sh][:3], "...", round(min(s[0] for s in sh), 2), "argbytes max", max(len(" ".join(s[1])) for s in sh))
json.dump([s[1] for s in sh], open(f"shards{S}.json", "w"))
