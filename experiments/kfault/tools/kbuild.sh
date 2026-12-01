#!/bin/bash
# kbuild.sh: build the kfault kernel in Docker (volume kwb): own worktree /w/kf/linux (branch kf-fault, sparse),
# own outputs /w/kf/build. Runs in the kwbuild container with -v kwb:/w -v $S/kfault:/host:ro
set -euo pipefail
mkdir -p /w/kf/src/vendor/build /w/kf/build
rsync -a --delete --exclude vendor --exclude cf-worker --exclude node_modules --exclude web --exclude zig-out --exclude .zig-cache --exclude .git --exclude tools-kf --exclude kref --exclude kpatch --exclude runs /host/ /w/kf/src/
cd /w/kf/src
ln -sfn /w/src/vendor/src vendor/src
ln -sfn /w/src/vendor/toolchain vendor/toolchain
ln -sfn /w/src/vendor/build/lld22 vendor/build/lld22
ln -sfn /w/src/vendor/downloads vendor/downloads
rsync -a /host/kpatch/ /w/kf/linux/
export KSRC=/w/kf/linux KW_BUILD=/w/kf/build KOUT=/w/kf/build/kernel KW_SMP=0
kernel/build.sh kernel
ls -la /w/kf/build/kernel/vmlinux32.wasm
