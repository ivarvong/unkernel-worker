#!/bin/bash
# kbuild.sh: build the kotel kernel in Docker (volume kwb): own src copy /w/ot/src, worktree /w/ot/linux
# (0057 + 0059 + kpatch/), outputs /w/ot/build. Runs in kwbuild with -v kwb:/w -v $S/kotel:/host:ro
set -euo pipefail
mkdir -p /w/ot/src/vendor/build /w/ot/build
rsync -a --delete --exclude vendor --exclude cf-worker --exclude node_modules --exclude web --exclude zig-out --exclude .zig-cache --exclude .git --exclude tools-ot --exclude kpatch --exclude .registry /host/ /w/ot/src/
cd /w/ot/src
ln -sfn /w/src/vendor/src vendor/src
ln -sfn /w/src/vendor/toolchain vendor/toolchain
ln -sfn /w/src/vendor/build/lld22 vendor/build/lld22
ln -sfn /w/src/vendor/downloads vendor/downloads
if [ ! -d /w/ot/linux ]; then
  git -C /w/src/vendor/src/linux-wasm-kernel worktree add -b ot-tel /w/ot/linux fb1d1958b
fi
rsync -a /host/kpatch/ /w/ot/linux/
export KSRC=/w/ot/linux KW_BUILD=/w/ot/build KOUT=/w/ot/build/kernel KW_SMP=0
kernel/build.sh kernel
ls -la /w/ot/build/kernel/vmlinux32.wasm
