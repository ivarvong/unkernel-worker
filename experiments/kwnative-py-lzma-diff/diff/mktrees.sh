#!/bin/bash
# mktrees.sh XZ564_TGZ XZ584_TGZ OUT.tar: a/ = xz-5.6.4/src/xz, b/ = xz-5.8.4/src/xz (original mtimes kept), c/ = two 8-byte binary files.
set -euo pipefail
S=$(mktemp -d "${TMPDIR:?}/mt.XXXX"); cd "$S"; mkdir a b c
tar xzf "$1" --strip-components=3 -C a xz-5.6.4/src/xz; tar xzf "$2" --strip-components=3 -C b xz-5.8.4/src/xz
printf '\x00\x01bin-a\xff' > c/blob_a.bin; printf '\x00\x01bin-b\xff' > c/blob_b.bin; TZ=UTC touch -t 202501010000.00 c/blob_a.bin c/blob_b.bin
COPYFILE_DISABLE=1 tar --format=ustar -cf "$3" a b c; cd /; rm -rf "$S"
