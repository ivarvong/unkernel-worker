#!/bin/sh
# run each shard line as its own `python3 -B -m unittest` process, sum Ran counts
cd /w; tot=0; while read -r l; do o=$(python3 -B -m unittest $l 2>&1 >/dev/null | grep -E "^(Ran|OK|FAILED)" | tr '\n' ' '); echo "$o"; done < /lx/shards.txt
