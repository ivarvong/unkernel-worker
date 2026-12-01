#!/bin/bash
# clone_ask.sh <image> <vm> <tag> "<prompt>": clone, then first prompt (restore happens in the prompt request), then a second prompt; one line of JSON per call in results.ndjson
cd "${UK_DIR:-.}"
img=$1 vm=$2 tag=$3 p=$4
t0=$(python3 -c 'import time;print(time.time())')
python3 uk.py clone c-$tag $img $vm > /dev/null
python3 uk.py exec a1-$tag $vm "sh ~/ask.sh '$p'" > /dev/null
python3 uk.py exec h-$tag $vm "sh ~/hyg.sh" > /dev/null
python3 uk.py exec a2-$tag $vm "sh ~/ask.sh '$p'" > /dev/null
t1=$(python3 -c 'import time;print(time.time())')
python3 - "$tag" "$t0" "$t1" <<'PY'
import json,sys
tag,t0,t1=sys.argv[1],float(sys.argv[2]),float(sys.argv[3])
R={}
for l in open("results.ndjson"):
    j=json.loads(l)
    if j["name"] in (f"c-{tag}",f"a1-{tag}",f"a2-{tag}"): R[j["name"]]=j
c=json.loads(R[f"c-{tag}"]["body"]); a1=R[f"a1-{tag}"]; a2=R[f"a2-{tag}"]
hy=[l.split(" ",1)[1].strip() for l in open(f"raw/h-{tag}.ndjson") if "=" in l and '"event"' not in l]
print(json.dumps({"tag":tag,"cloneMs":R[f"c-{tag}"]["wallMs"],"cloneRows":c.get("rowsWritten"),"copyMs":c.get("copyMs"),
 "p1":{k:a1.get(k) for k in ["firstTokenMs","agentEndMs","readyMs","restoreMs","path","deltas","distinctArrivalMs","isolate"]},
 "p2":{k:a2.get(k) for k in ["firstTokenMs","agentEndMs","deltas"]},"hyg":hy,"hygiene":a1.get("hygiene")}))
PY
