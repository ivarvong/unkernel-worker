#!/bin/bash
# start.sh i...: start cf dev in d<i> on port 9470+i (background, own registry); waits for Ready. Records PIDs in pid-<i>.
B=$S/memtier-devs
for i in "$@"; do P=$((9470+i)); [ -f $B/pid-$i ] && kill $(cat $B/pid-$i) 2>/dev/null; (cd $B/d$i && WRANGLER_REGISTRY_PATH=$B/.registry nohup npx cf dev --port $P --inspector-port $((9600+i)) > $B/dev-$i.log 2>&1 & echo $! > $B/pid-$i); done
for i in "$@"; do for t in $(seq 1 180); do grep -q "Ready on" $B/dev-$i.log && break; sleep 1; done; grep -q "Ready on" $B/dev-$i.log && echo "d$i ready :$((9470+i))" || { echo "d$i NOT ready"; tail -5 $B/dev-$i.log; }; done
