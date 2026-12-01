#!/bin/bash
# kexport.sh: commit kpatch/ in /w/ot/linux (amending our own commit) and export it as 0060 into /host-out.
set -euo pipefail
cd /w/ot/linux
git config user.name "kernel-wasm"; git config user.email "kernel-wasm@localhost"
rsync -a /host/kpatch/ /w/ot/linux/
git add -A arch/wasm
MSG=/host/tools-ot/0060.msg
if git log -1 --format=%s | grep -q 'payload heads'; then git commit -q --amend -F $MSG; else git commit -q -F $MSG; fi
rm -f /host-out/0060-*.patch
git format-patch -q -N -1 -o /host-out --start-number 60 HEAD
ls /host-out; git log --oneline -3
