#!/bin/bash
# dev.sh: (re)start cf dev for the kprof tree only (port 8961, worker unkernel-kp), own registry and state.
S=$S
D=$S/kprof/cf-worker/dev-local; PORT=8961
for p in $(lsof -t -nP -iTCP:$PORT -sTCP:LISTEN); do kill $p; done
[ -f $S/kprof/dev.pid ] && pkill -P $(cat $S/kprof/dev.pid) ; [ -f $S/kprof/dev.pid ] && kill $(cat $S/kprof/dev.pid) 2>/dev/null
mkdir -p $S/kprof/.registry
cd $D && WRANGLER_REGISTRY_PATH=$S/kprof/.registry nohup npx cf dev --port $PORT > $S/kprof/dev.log 2>&1 &
echo $! > $S/kprof/dev.pid
for i in $(seq 1 120); do grep -q "Ready on" $S/kprof/dev.log && { echo ready; exit 0; }; sleep 1; done; echo notready; tail -20 $S/kprof/dev.log
