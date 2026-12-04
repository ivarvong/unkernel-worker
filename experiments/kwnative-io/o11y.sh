#!/bin/bash
# o11y.sh MIN: VM DO invocations of unkernel-native in the last MIN minutes, oldest first: ts cpuMs wallMs
cd "$(dirname "$0")"; : "${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN}"; export TMPDIR=$PWD/tmp
NOW=$(python3 -c 'import time;print(int(time.time()*1000))')
python3 -c "
import json;n=$NOW
json.dump({'queryId':'adhoc','view':'events','limit':100,'timeframe':{'from':n-${1:-10}*60000,'to':n},'parameters':{'filters':[{'key':'\$metadata.service','operation':'eq','type':'string','value':'unkernel-native'},{'key':'\$workers.entrypoint','operation':'eq','type':'string','value':'VM'}]}},open('tmp/q.json','w'))"
cf o11y telemetry query --body @tmp/q.json > raw/o11y-last.json 2>&1
python3 -c "
import json;j=json.load(open('raw/o11y-last.json'))
ev=j['events']['events']
for e in sorted(ev,key=lambda e:e['timestamp']):
  w=e['\$workers']; print(e['timestamp'], w.get('cpuTimeMs'), w.get('wallTimeMs'))
"
