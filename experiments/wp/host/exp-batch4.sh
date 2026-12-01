#!/bin/bash
# Remaining perf points, after the orphaned jit-function-12m exp.sh (pid in argv 1) ends. Do not edit exp.sh while this runs.
S=$S/wp
export TOKEN_FILE=$S/cf-worker/dev-local/.dev.vars
E=$S/host/exp.sh; G=wp-7.1.5-p1000-s1; O=$S/runs/perf
while kill -0 $1 2>/dev/null; do sleep 5; done
echo "jit-function-12m finished"
$E $G $O apcu WP_OBJCACHE=apcu
MEM=128 $E $G $O base-128
MEM=128 $E $G $O jit-function-128 WP_JIT=function WP_JIT_MB=32
$E $G $O all WP_PAGECACHE=1 WP_OBJCACHE=apcu
HOT=20 $E $G $O base-hot20
HOT=20 $E $G $O pagecache-hot20 WP_PAGECACHE=1 WP_PAGECACHE_TTL=300s
echo BATCH4_DONE
