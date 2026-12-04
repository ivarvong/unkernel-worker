#!/bin/bash
# fanout.sh TAG [SHARDFILE]: run every shard of lark's suite in its own 64 MiB VM (ci16sNN) in parallel; wall = first send -> last reply
cd "$(dirname "$0")"; export TMPDIR=$PWD/tmp; T=$1; F=${2:-shards.txt}; i=0
s=$(python3 -c 'import time;print(time.time())')
while read -r l; do V=$(printf ci16s%02d $i)
  C="cd /data/lark/lark && /data/py/bin/python3 -B -m unittest $l > /tmp/ut.out 2>&1; rc=\$?; grep -E '^(Ran|OK|FAILED|FAIL:|ERROR:)' /tmp/ut.out; exit \$rc"
  ./pr.py run $V $T-$V "sudo sh /data/wasm/install.sh >/dev/null" "$C" > raw/$T-$V.txt 2>&1 &
  i=$((i+1)); done < $F
wait; e=$(python3 -c 'import time;print(time.time())')
python3 - "$T" "$s" "$e" <<'PY'
import json, sys, glob, re
T, s, e = sys.argv[1], float(sys.argv[2]), float(sys.argv[3])
ran = fails = bad = se = ml = 0; isos = set(); codes = []; rec = 0
for f in sorted(glob.glob(f"raw/{T}-ci16s*.json")):
    j = json.load(open(f)); r = j.get("results", [])
    c = r[1].get("code") if len(r) > 1 else None; codes.append(c)
    out = str(r[1].get("out", "")) if len(r) > 1 else str(j.get("failed") or j.get("error"))
    m = re.search(r"Ran (\d+) tests", out); ran += int(m.group(1)) if m else 0
    fails += len(re.findall(r"^(FAIL|ERROR):", out, re.M)); se += (j.get("disk") or {}).get("saveErrors") or 0
    ml += sum("exceeded its memory limit" in str(l) for l in j.get("logs", [])); rec += (j.get("recycles") or 0) + (j.get("replays") or 0)
    isos.add((j.get("isolate") or {}).get("id"))
    if c != 0: print(" shard", f, "code", c, out[-300:])
res = {"tag": T, "wall_s": round(e - s, 3), "shards": len(codes), "ran": ran, "failLines": fails, "codes_nonzero": sum(1 for c in codes if c != 0), "saveErrors": se, "memLimitLogs": ml, "recycles_replays": rec, "isolates": len(isos), "rc": 0 if all(c == 0 for c in codes) else 1}
print(json.dumps(res)); open("fanout.ndjson", "a").write(json.dumps(res) + "\n")
sys.exit(res["rc"])
PY
