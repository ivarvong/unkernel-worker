#!/bin/sh
# SPDX-License-Identifier: MIT
# wp-bench.sh: one benchmark point on a disk made by wp-golden.sh. Starts the stack (wp-start.sh
# knobs: WP_BP, WP_FPM, WP_OPCACHE, WP_JIT, WP_FLUSH, WP_SWAP, WP_ZSWAP), runs the fixed, seeded
# request mix against 127.0.0.1:80 (warm-up, then the measured phase), stops the stack cleanly and
# prints ONE line of JSON on stdout (schema: README.md). Progress and errors go to stderr. Run as root:
#
#   sudo env WP_SWAP=512M /data/wp/bin/wp-bench.sh --n 200 --warm 20 --conc 2 --seed 1 [--label x]
#
# Exit status: 0 the point ran (errors inside the run are counted in the JSON), 1 the stack did not start.
set -u
W=/data/wp; B=$W/bin
N=200; WARM=20; CONC=1; SEED=1; LABEL=""; TMO=300
while [ $# -gt 0 ]; do
	case "$1" in
	--n) N=$2; shift 2;; --warm) WARM=$2; shift 2;; --conc) CONC=$2; shift 2;; --seed) SEED=$2; shift 2;;
	--label) LABEL=$2; shift 2;; --timeout) TMO=$2; shift 2;;
	*) echo "wp-bench: unknown argument $1" >&2; exit 2;;
	esac
done
[ -f $W/golden.json ] || { echo "wp-bench: $W/golden.json missing: not a wp-golden disk" >&2; exit 1; }
up() { cut -d' ' -f1 /proc/uptime; }
sub() { awk -v a="$1" -v b="$2" 'BEGIN { printf "%.2f", a - b }'; }
t0=$(up)
if ! $B/wp-start.sh >&2; then
	echo "{\"bench\":\"wp-bench\",\"version\":1,\"label\":\"$LABEL\",\"error\":\"stack did not start\"}"
	exit 1
fi
t1=$(up)
meta=$(printf '{"startSec":%s,"knobs":{"bp":"%s","fpm":%s,"opcache":%s,"jit":"%s","flush":%s,"swap":"%s","zswap":%s},"golden":%s}' \
	"$(sub $t1 $t0)" "${WP_BP:-16M}" "${WP_FPM:-2}" "${WP_OPCACHE:-1}" "${WP_JIT:-off}" "${WP_FLUSH:-1}" "${WP_SWAP:-0}" "${WP_ZSWAP:-1}" \
	"$(tr -d '\n' < $W/golden.json)")
php84 -d opcache.enable_cli=0 -d memory_limit=64M $B/bench-client.php --n "$N" --warm "$WARM" --conc "$CONC" --seed "$SEED" \
	--timeout "$TMO" --label "$LABEL" --meta "$meta" > /tmp/wp-bench.json
rc=$?
t2=$(up)
$B/wp-stop.sh >&2
t3=$(up)
if [ $rc -ne 0 ] || [ ! -s /tmp/wp-bench.json ]; then
	echo "{\"bench\":\"wp-bench\",\"version\":1,\"label\":\"$LABEL\",\"error\":\"client exited $rc\"}"
	exit 0
fi
# Append the phase timings (client wall includes warm-up) to the client's JSON.
sed "s/}\$/,\"phasesSec\":{\"start\":$(sub $t1 $t0),\"client\":$(sub $t2 $t1),\"stop\":$(sub $t3 $t2)}}/" /tmp/wp-bench.json
