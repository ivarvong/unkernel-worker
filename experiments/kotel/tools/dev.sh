#!/bin/bash
# dev.sh: (re)start cf dev for the kotel tree only (port 8975, worker unkernel-ot), own registry and state.
S=$S
D=$S/kotel/cf-worker/dev-local; PORT=8975
for p in $(lsof -t -nP -iTCP:$PORT -sTCP:LISTEN); do kill $p; done
[ -f $S/kotel/dev.pid ] && pkill -P $(cat $S/kotel/dev.pid) ; [ -f $S/kotel/dev.pid ] && kill $(cat $S/kotel/dev.pid) 2>/dev/null
cd $D && WRANGLER_REGISTRY_PATH=$S/kotel/.registry nohup npx cf dev --port $PORT > $S/kotel/dev.log 2>&1 &
echo $! > $S/kotel/dev.pid
for i in $(seq 1 120); do grep -q "Ready on" $S/kotel/dev.log && { echo ready; exit 0; }; sleep 1; done; echo notready; tail -20 $S/kotel/dev.log
