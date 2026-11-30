#!/bin/bash
# kexport.sh: commit kpatch/ in /w/kp/linux (amending our own commit) and export it as 0059 into /host-out.
set -euo pipefail
cd /w/kp/linux
git config user.name "kernel-wasm"; git config user.email "kernel-wasm@localhost"
rsync -a /host/kpatch/ /w/kp/linux/
git add -A arch/wasm drivers/block/kwblk.c
MSG=/host/tools-kp/0059.msg
if git log -1 --format=%s | grep -q '^wasm: kwtel'; then git commit -q --amend -F $MSG; else git commit -q -F $MSG; fi
rm -f /host-out/0059-*.patch
git format-patch -q -N -1 -o /host-out --start-number 59 HEAD
ls /host-out
