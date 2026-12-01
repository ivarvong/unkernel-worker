#!/bin/bash
# kbuild.sh: build the kprof kernel in Docker (volume kwb), own worktree /w/kp/linux and outputs /w/kp/build.
# Runs inside the kwbuild container with -v kwb:/w -v $S/kprof:/host:ro
set -euo pipefail
mkdir -p /w/kp/src/vendor/build /w/kp/build
rsync -a --delete --exclude vendor --exclude cf-worker --exclude node_modules --exclude web --exclude zig-out --exclude .zig-cache --exclude .git --exclude tools-kp /host/ /w/kp/src/
cd /w/kp/src
ln -sfn /w/src/vendor/src vendor/src
ln -sfn /w/src/vendor/toolchain vendor/toolchain
ln -sfn /w/src/vendor/build/lld22 vendor/build/lld22
ln -sfn /w/src/vendor/downloads vendor/downloads
if [ ! -d /w/kp/linux ]; then
  git -C /w/src/vendor/src/linux-wasm-kernel worktree add -b kp-tel /w/kp/linux c25acdb66
fi
# apply our patch(es) on top of 0057 if the tree lacks them
for p in /host/kernel/patches/linux/0059-*.patch; do
  [ -f "$p" ] || continue
  subj=$(sed -n 's/^Subject: \[PATCH\] //p' "$p" | head -1)
  if ! git -C /w/kp/linux log --format=%s -5 | grep -qxF "$subj"; then
     echo "apply $p"; git -C /w/kp/linux am "$p"
  fi
done
# our kernel changes (kpatch/ mirrors the tree)
rsync -a /host/kpatch/ /w/kp/linux/
export KSRC=/w/kp/linux KW_BUILD=/w/kp/build KOUT=/w/kp/build/kernel KW_SMP=0
kernel/build.sh kernel
ls -la /w/kp/build/kernel/vmlinux32.wasm
