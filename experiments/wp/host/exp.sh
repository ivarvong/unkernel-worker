#!/bin/bash
# SPDX-License-Identifier: MIT
# exp.sh <golden> <outdir> <label> [KEY=VAL wp-start knobs...]: one 96 MiB c1 n=100 point with the start,
# warm-up and measured phase as separate /run/ commands, so the measured phase's guest instruction
# count is exact. Local only (the wp tree's /disk import route); the point's VM is wiped afterwards.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); G=$1; OUT=$2; L=$3; shift 3; mkdir -p "$OUT"
BASE=${BASE:-http://127.0.0.1:8931}; tok=$(grep '^RUN_TOKEN=' "$TOKEN_FILE" | cut -d= -f2)
MEM=${MEM:-96}; N=${N:-100}; WARM=${WARM:-20}; vm="wp-x-$L"
knobs="WP_SWAP=1024M $*"
install=$(GUEST_DIR=${GUEST_DIR:-$HERE/../pkg} "$HERE/wp-run.sh" body bench | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).cmds[0]))')
pre="true"; case "$*" in *WP_OBJCACHE=apcu*) pre="sudo apk add -q --no-progress php84-pecl-apcu";; esac
status='<?php header("content-type: application/json"); echo json_encode(["jit" => function_exists("opcache_get_status") ? (opcache_get_status(false)["jit"] ?? null) : null, "apcu" => function_exists("apcu_cache_info") ? array_intersect_key(apcu_cache_info(true), array_flip(["num_slots","num_hits","num_misses","num_entries","mem_size"])) : null]);'
C="sudo php84 -d opcache.enable_cli=0 /data/wp/bin/bench-client.php --conc 1 --seed 1 --label $L ${HOT:+--hot $HOT}"
body=$(node -e 'const [mem, ...cmds] = process.argv.slice(1); console.log(JSON.stringify({ memoryMiB: Number(mem), timeoutSec: 3600, outMax: 65536, cmds }))' "$MEM" \
	"$install" "$pre" \
	"sudo env $knobs /data/wp/bin/wp-start.sh 2>&1 | tail -3; printf '%s' '$status' | sudo tee /data/wp/www/wpb-status.php >/dev/null" \
	"$C --n 0 --warm $WARM > /tmp/warm.json; tail -c 600 /tmp/warm.json" \
	"$C --skip $WARM --warm 0 --n $N 2>&1 | tail -1" \
	"wget -q -O- http://127.0.0.1/wpb-status.php; echo; sudo rm -f /data/wp/www/wpb-status.php; grep -ci 'fatal\|segfault\|error' /data/wp/log/php.err /data/wp/log/php-fpm.log 2>/dev/null; tail -c 800 /data/wp/log/php.err 2>/dev/null; dmesg | grep -iE 'segfault|killed process|traps:' | tail -5; sudo /data/wp/bin/wp-stop.sh")
curl -sS --noproxy '*' -m 900 -X POST "$BASE/disk/$vm/import/$G" -H "authorization: Bearer $tok" > "$OUT/$L.import.json"
curl -sS --noproxy '*' -m 4000 -X POST "$BASE/run/$vm" -H "authorization: Bearer $tok" -H 'content-type: application/json' --data "$body" | tr -d '\n' > "$OUT/$L.reply.json"
curl -sS --noproxy '*' -m 120 -X POST "$BASE/disk/$vm/wipe" -H "authorization: Bearer $tok" > /dev/null
node -e '
const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const res = r.results || [];
const m = res[4] || {}; let b = null; try { b = JSON.parse(String(m.out).split("\n").reverse().find((l) => l.startsWith("{\"bench\""))); } catch {}
let st = null; try { st = JSON.parse(String((res[5] || {}).out).split("\n")[0]); } catch {}
const w = res[3] || {};
console.log(JSON.stringify({ label: process.argv[2], done: !!r.done, error: r.error || null, codes: res.map((x) => x.code), startOut: String((res[2] || {}).out || "").slice(-300),
	warmMs: w.ms, warmMinsnPerReq: w.insns ? Math.round(w.insns / Number(process.argv[3]) / 1e6) : null,
	measuredMs: m.ms, measuredMinsnPerReq: m.insns ? Math.round(m.insns / Number(process.argv[4]) / 1e6) : null, mips: m.mips,
	bench: b, status: st, tail: String((res[5] || {}).out || "").slice(-900), console: b ? undefined : String(r.console || "").slice(-1500) }));
' "$OUT/$L.reply.json" "$L" "$WARM" "$N" > "$OUT/$L.json"
head -c 400 "$OUT/$L.json"; echo
