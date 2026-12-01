#!/bin/bash
# dev.sh: (re)start cf dev for the kperf tree only (port 8971, worker unkernel-kp2), own registry and state.
S=$S
K=$S/kperf-run; D=$K/cf-worker/dev-local; PORT=8971
[ -f $K/dev.pid ] && { pkill -TERM -g $(ps -o pgid= -p $(cat $K/dev.pid) 2>/dev/null | tr -d ' ') 2>/dev/null; }
for p in $(lsof -t -nP -iTCP:$PORT -sTCP:LISTEN); do kill $p; done
mkdir -p $K/.registry
cd $D && set -m && (WRANGLER_REGISTRY_PATH=$K/.registry exec npx cf dev --port $PORT --ip 127.0.0.1 --inspector-port 8972 > $K/dev.log 2>&1) &
echo $! > $K/dev.pid
for i in $(seq 1 240); do grep -q "Ready on" $K/dev.log && { echo ready; exit 0; }; perl -e 'select(undef,undef,undef,0.5)'; done; echo notready; tail -20 $K/dev.log
