#!/bin/bash
# dev.sh: (re)start cf dev for the kfault tree only (port 8983, worker unkernel-kf), own registry and state.
K=$S/kfault
D=$K/cf-worker/dev-local; PORT=8983
[ -f $K/dev.pid ] && { pkill -P $(cat $K/dev.pid) 2>/dev/null; kill $(cat $K/dev.pid) 2>/dev/null; }
for p in $(lsof -t -nP -iTCP:$PORT -sTCP:LISTEN); do kill $p; done
mkdir -p $K/.registry
cd $D && X_LOCAL_OBSERVABILITY=false WRANGLER_REGISTRY_PATH=$K/.registry nohup npx cf dev --port $PORT > $K/dev.log 2>&1 &
echo $! > $K/dev.pid
for i in $(seq 1 120); do grep -q "Ready on" $K/dev.log && { echo ready; exit 0; }; sleep 1; done; echo notready; tail -20 $K/dev.log
