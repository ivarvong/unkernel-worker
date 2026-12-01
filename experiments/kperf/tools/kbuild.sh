#!/bin/bash
# kbuild.sh [kernel|stats] <label>: build kperf's kernel in Docker (volume kwb): own worktree /w/kperf/linux
# (detached at 0059 = 61c0cfd33, plus kpatch/ mirrored in), own source copy /w/kperf/src-<label> and outputs
# /w/kperf/build-<label>; kwemu from /host/src. If /host/tools-kperf/var-<label>.sh exists it runs in the source
# copy after the rsync (a throwaway variant, e.g. pricing by doubling).
# Run: docker run --rm -v kwb:/w -v $S/kperf:/host:ro -v $S/kperf/kout:/out kwbuild bash /host/tools-kperf/kbuild.sh stats base
set -euo pipefail
WHAT=${1:-kernel} L=${2:-x}
SRC=/w/kperf/src-$L
B=/w/kperf/build-k; [ "$WHAT" = stats ] && B=/w/kperf/build-stats
mkdir -p $SRC/vendor/build $B
rsync -a --delete --exclude vendor --exclude cf-worker --exclude node_modules --exclude web --exclude zig-out --exclude .zig-cache --exclude tools-kperf --exclude kout --exclude kpatch --exclude runs --exclude wasm --exclude cmds /host/ $SRC/
cd $SRC
[ -f /host/tools-kperf/var-$L.sh ] && bash /host/tools-kperf/var-$L.sh
ln -sfn /w/src/vendor/src vendor/src
ln -sfn /w/src/vendor/toolchain vendor/toolchain
ln -sfn /w/src/vendor/build/lld22 vendor/build/lld22
ln -sfn /w/src/vendor/downloads vendor/downloads
if [ ! -d /w/kperf/linux ]; then
  git -C /w/src/vendor/src/linux-wasm-kernel worktree add --detach /w/kperf/linux 61c0cfd33
fi
if [ -d /host/kpatch ] && [ -n "$(ls -A /host/kpatch)" ]; then rsync -a /host/kpatch/ /w/kperf/linux/; fi
export KSRC=/w/kperf/linux KW_BUILD=$B KW_SMP=0
if [ "$WHAT" = stats ]; then kernel/build.sh stats || true; K=$B/kernel-stats
else kernel/build.sh kernel || true; K=$B/kernel; fi
ls -la $K/vmlinux32.wasm
cp $K/vmlinux32.wasm /out/vmlinux32-$L.wasm
cp $K/System.map /out/System-$L.map 2>/dev/null || true
