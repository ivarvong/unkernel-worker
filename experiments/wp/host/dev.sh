#!/bin/bash
# dev.sh: (re)start cf dev for the wp tree only (port 8931), state in wp/cf-worker/dev-local/.cloudflare/state
S=$S
D=$S/wp/cf-worker/dev-local; PORT=8931
for p in $(lsof -t -nP -iTCP:$PORT -sTCP:LISTEN); do kill $p; done
[ -f $S/wp/dev.pid ] && pkill -P $(cat $S/wp/dev.pid) ; [ -f $S/wp/dev.pid ] && kill $(cat $S/wp/dev.pid) 2>/dev/null
cd $D && WRANGLER_REGISTRY_PATH=$S/wp/.registry nohup npx cf dev --port $PORT > $S/wp/dev.log 2>&1 &
echo $! > $S/wp/dev.pid
for i in $(seq 1 120); do grep -q "Ready on" $S/wp/dev.log && { echo ready; exit 0; }; sleep 1; done; echo notready; tail -20 $S/wp/dev.log
