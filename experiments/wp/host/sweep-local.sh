#!/bin/bash
# SPDX-License-Identifier: MIT
# sweep-local.sh <golden> <outdir> <point>...: the wp agent's own local sweep (not chunks' harness).
# Each point is "mem:swap:conc:n[:extra wp-run options]"; before each, the point's VM is reset to the
# golden with the wp tree's local-only /disk/<vm>/import/<golden> route.
#   TOKEN_FILE=... sweep-local.sh wp-7.1.5-p1000-s1 runs/sweep1 112:0:1:100 96:512M:2:100
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
G=$1; OUT=$2; shift 2; mkdir -p "$OUT"
BASE=${BASE:-http://127.0.0.1:8931}
tok=$(grep '^RUN_TOKEN=' "$TOKEN_FILE" | cut -d= -f2)
for p in "$@"; do
	IFS=: read -r mem swap conc n extra <<<"$p"
	label="m${mem}-s${swap}-c${conc}-n${n}$(echo "$extra" | tr -d " -" | sed "s/^./-&/")"
	vm="${VMPFX:-wp-pt}-$mem-$conc"
	imp=$(curl -sS --noproxy '*' -m 900 -X POST "$BASE/disk/$vm/import/$G" -H "authorization: Bearer $tok")
	echo "$imp" > "$OUT/$label.import.json"
	t0=$(date +%s)
	# shellcheck disable=SC2086
	SAVE_REPLY="$OUT/$label.reply.json" "$HERE/wp-run.sh" bench "$vm" --mem "$mem" --swap "$swap" --conc "$conc" --n "$n" --label "$label" $extra > "$OUT/$label.json"
	rc=$?
	# Keep local disk small: drop the point's VM state (the golden stays in local R2).
	curl -sS --noproxy '*' -m 120 -X POST "$BASE/disk/$vm/wipe" -H "authorization: Bearer $tok" > /dev/null
	echo "$label rc=$rc wall=$(( $(date +%s) - t0 ))s $(head -c 200 "$OUT/$label.json")"
done
