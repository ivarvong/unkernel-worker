#!/bin/bash
# SPDX-License-Identifier: MIT
# mkbig.sh <name> <binary_bytes> <text_files> <commits> <files_per_commit>: synthetic bare repo $WORK/<name>.git
# gen (gen.c) -> git fast-import (packs of at most 3 GiB), then a second, overlapping pack (everything reachable
# from commit 20) so the repacker must drop cross-pack duplicates. COMP=<0-9> sets the zlib level (default 1).
#   1 GB:  ./mkbig.sh r1g  1000000000  800 150 300
#   10 GB: COMP=0 ./mkbig.sh r10g 10300000000 2000 300 700
set -euo pipefail
E=$(cd "$(dirname "$0")" && pwd); WORK=${WORK:-$E/work}; mkdir -p "$WORK"
N=$1; G=$WORK/$N.git; rm -rf "$G"; git init -q --bare "$G"
t0=$(date +%s)
"$E/build/gen" "$2" "$3" "$4" "$5" 42 |
  git --git-dir="$G" -c core.compression="${COMP:-1}" -c pack.compression="${COMP:-1}" fast-import --quiet --max-pack-size=3g
t1=$(date +%s)
git --git-dir="$G" rev-list --objects "main~$(( $4 - 21 ))" | git --git-dir="$G" pack-objects -q "$G/objects/pack/pack" > /dev/null
echo "build_s=$((t1 - t0)) dup_pack_s=$(( $(date +%s) - t1 ))"
ls -l "$G/objects/pack"; du -sk "$G/objects"; git --git-dir="$G" count-objects -v
