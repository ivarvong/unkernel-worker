#!/bin/bash
# ci-run.sh <label> <body.json> : POST /ci/runs, follow /events to <label>.events, poll status until terminal (<= 16 min),
# save <label>.status.json and the client wall time. Plain curl through tools/ci-knode/uk.sh (UK_URL, UK_ENV). Outputs go to $OUT (default .).
W=${OUT:-.}; L=$1; B=$2; UK=$(cd "$(dirname "$0")/../.." && pwd)/tools/ci-knode/uk.sh
t0=$(python3 -c 'import time;print(time.time())')
id=$($UK POST /ci/runs "$B" | python3 -c 'import json,sys;print(json.load(sys.stdin)["runId"])') || exit 2
echo "$L runId $id"; echo "$id" > $W/$L.runid
TO=1000 $UK GET /ci/runs/$id/events > $W/$L.events 2>&1 &
ep=$!
for i in $(seq 1 192); do
  sleep 5
  st=$($UK GET /ci/runs/$id | tee $W/$L.status.json | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])' 2>/dev/null)
  case "$st" in passed|failed|unsupported|error) break;; esac
done
t1=$(python3 -c 'import time;print(time.time())')
sleep 3; kill $ep 2>/dev/null
python3 - "$W/$L.status.json" "$t0" "$t1" <<'PY'
import json,sys
d=json.load(open(sys.argv[1])); t=d['totals']
print(f"state={d['state']} serverWall={d['wallMs']/1000:.1f}s clientWall={float(sys.argv[3])-float(sys.argv[2]):.1f}s (5 s poll) versions={d['versions']}")
print({k:t[k] for k in t})
for x in d['tasks']:
  if x['state']!='passed': print(' ',x['id'],x['state'],x['rc'],x['placement'],x['name'][:70],x['reason'] or '')
PY
