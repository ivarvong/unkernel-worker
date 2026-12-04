#!/bin/bash
# wobs.sh MIN: VM DO invocations of unkernel-aot2 in the last MIN minutes, oldest first: ts cpuMs wallMs
cd "$(dirname "$0")"; . ~/.pi/agent/work/2026-11-30-unkernel-envelope/acct.sh; export TMPDIR=$PWD/tmp
NOW=$(python3 -c 'import time;print(int(time.time()*1000))')
python3 -c "
import json;n=$NOW
json.dump({'queryId':'adhoc','view':'events','limit':100,'timeframe':{'from':n-${1:-10}*60000,'to':n},'parameters':{'filters':[{'key':'\$metadata.service','operation':'eq','type':'string','value':'unkernel-aot2'},{'key':'\$workers.entrypoint','operation':'eq','type':'string','value':'VM'}]}},open('tmp/q.json','w'))"
cf o11y telemetry query --body @tmp/q.json > raw/wobs-last.json 2>&1
python3 -c "
import json;j=json.load(open('raw/wobs-last.json'))
ev=j['events']['events']
for e in sorted(ev,key=lambda e:e['timestamp']):
  w=e['\$workers']; print(e['timestamp'], w.get('cpuTimeMs'), w.get('wallTimeMs'))
"
