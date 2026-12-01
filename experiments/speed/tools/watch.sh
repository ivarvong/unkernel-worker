#!/bin/bash
# watch.sh <runId> <tag>: poll the speed CI run every 30 s until done; keep the last summary in runs/<tag>-final.json
cd $S/speed
set -a; . deploy/vm/.env; set +a
for i in $(seq 1 400); do
  curl -s -m 60 "https://unkernel-speed.<account>.workers.dev/ci/$1" -H "authorization: Bearer $RUN_TOKEN" > runs/$2-cur.json.tmp && mv runs/$2-cur.json.tmp runs/$2-cur.json
  python3 -c "import json,sys;d=json.loads(open('runs/$2-cur.json').read(),strict=False);print(d.get('state'),d.get('counts'),d.get('wallMs'),d.get('rowsWritten',{}).get('total'))" >> runs/$2-watch.log 2>&1
  if grep -q '"state":"done"' runs/$2-cur.json; then cp runs/$2-cur.json runs/$2-final.json; echo done; exit 0; fi
  sleep 30
done
