#!/bin/bash
# kbuild-base.sh: the same worktree and kwemu without the kfault changes (git stash), into /w/kf/build-base; then restore.
set -euo pipefail
cd /w/kf/linux
git stash push -u -q -m kfault
trap 'cd /w/kf/linux && git stash pop -q' EXIT
cd /w/kf/src
export KSRC=/w/kf/linux KW_BUILD=/w/kf/build-base KOUT=/w/kf/build-base/kernel KW_SMP=0
mkdir -p /w/kf/build-base
kernel/build.sh kernel
ls -la /w/kf/build-base/kernel/vmlinux32.wasm
