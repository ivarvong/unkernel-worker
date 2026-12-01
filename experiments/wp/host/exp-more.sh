#!/bin/bash
# Second perf batch: waits for exp-all.sh (pid in perf.pid), then JIT memory variants and the combination.
S=$S/wp
export TOKEN_FILE=$S/cf-worker/dev-local/.dev.vars
E=$S/host/exp.sh; G=wp-7.1.5-p1000-s1; O=$S/runs/perf
while kill -0 $(cat $S/perf.pid) 2>/dev/null; do sleep 5; done
$E $G $O jit-function-12m WP_JIT=function WP_JIT_MB=12
MEM=128 $E $G $O base-128 
MEM=128 $E $G $O jit-function-128 WP_JIT=function WP_JIT_MB=32
$E $G $O all WP_PAGECACHE=1 WP_OBJCACHE=apcu
echo MORE_DONE
