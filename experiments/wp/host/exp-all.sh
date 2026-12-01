#!/bin/bash
# The perf experiment set (96 MiB, c1, n=100), one point at a time.
S=$S/wp
export TOKEN_FILE=$S/cf-worker/dev-local/.dev.vars
E=$S/host/exp.sh; G=wp-7.1.5-p1000-s1; O=$S/runs/perf
$E $G $O base
$E $G $O jit-tracing WP_JIT=tracing WP_JIT_MB=32
$E $G $O jit-function WP_JIT=function WP_JIT_MB=32
$E $G $O pagecache WP_PAGECACHE=1
$E $G $O apcu WP_OBJCACHE=apcu
echo ALL_DONE
