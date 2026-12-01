#!/bin/bash
# ztest.sh: zig build test of the kperf tree in Docker (own copy /w/kperf/src-test).
set -uo pipefail
SRC=/w/kperf/src-test; mkdir -p $SRC
rsync -a --delete --exclude vendor --exclude cf-worker --exclude node_modules --exclude web --exclude zig-out --exclude .zig-cache --exclude tools-kperf --exclude kout --exclude kpatch --exclude runs --exclude wasm --exclude cmds /host/ $SRC/
cd $SRC && timeout 2400 zig build test 2>&1 | grep -E 'FAIL|fail|error|passed|skipped|tenured ring' | tail -20
echo RC ${PIPESTATUS[0]}
