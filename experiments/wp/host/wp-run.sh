#!/bin/bash
# SPDX-License-Identifier: MIT
# wp-run.sh: host-side driver for the wp-bench workload over the Worker's POST /run/<vm>.
#
#   wp-run.sh body golden [--mem 112] [--posts 1000] [--seed 1]            print the /run/ JSON body
#   wp-run.sh body bench  [--mem 96] [--swap 512M] [--conc 1] [--n 200] [--warm 20] [--seed 1]
#                         [--fpm 2] [--bp 16M] [--flush 1] [--opcache 1] [--jit off] [--zswap 1] [--label x]
#   wp-run.sh body golden --phase apk|download|build|all   (production: apk and download as /run/s, build as a job)
#   wp-run.sh body job-golden [--mem 112]      the /job/<vm> body for the build phase
#   wp-run.sh body serve [--mem 96] [--swap 1024M]   start the stack for browsing and pre-warm (wp-serve.sh)
#   wp-run.sh web-hooks <vm> [--swap 1024M]   write /data/web/{start,stop}.sh for the inbound route, smoke-test wp-serve.sh
#   wp-run.sh golden <vm> [golden options]     POST it, print the reply's golden.json line (+ host fields)
#   wp-run.sh bench  <vm> [bench options]      POST it, print the bench JSON (+ host fields)
#
# Env: BASE (default http://127.0.0.1:8931), RUN_TOKEN or TOKEN_FILE (a .dev.vars with RUN_TOKEN=...).
# The guest files (wp-golden.sh, wp-bench.sh, wp-start.sh, wp-stop.sh, bench-client.php, seed.php) are
# read from GUEST_DIR (default: ../guest next to this script) and shipped inside the first command.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
GUEST_DIR=${GUEST_DIR:-$HERE/../guest}
[ -d "$GUEST_DIR" ] || GUEST_DIR=$HERE/../pkg
mode=$1; shift
if [ "$mode" = body ]; then kind=$1; shift; vm=""; else kind=$mode; vm=$1; shift; fi

mem=""; phase=all; posts=1000; seed=1; swap=0; conc=1; n=200; warm=20; fpm=2; bp=16M; flush=1; opc=1; jit=off; zswap=1; label=""
while [ $# -gt 0 ]; do
	case "$1" in
	--mem) mem=$2;; --posts) posts=$2;; --seed) seed=$2;; --swap) swap=$2;; --conc) conc=$2;; --n) n=$2;;
	--warm) warm=$2;; --fpm) fpm=$2;; --bp) bp=$2;; --flush) flush=$2;; --opcache) opc=$2;; --jit) jit=$2;;
	--zswap) zswap=$2;; --phase) phase=$2;; --label) label=$2;;
	*) echo "wp-run: unknown option $1" >&2; exit 2;;
	esac; shift 2
done

b64=$(cd "$GUEST_DIR" && COPYFILE_DISABLE=1 tar czf - wp-golden.sh wp-bench.sh wp-start.sh wp-stop.sh wp-serve.sh bench-client.php seed.php object-cache-apcu.php 2>/dev/null | base64 | tr -d '\n')
install="sudo mkdir -p /data/wp/bin && echo $b64 | base64 -d | sudo tar xzf - -C /data/wp/bin && sudo chmod 755 /data/wp/bin/*.sh"
case "$kind" in
golden)
	mem=${mem:-112}
	cmds=("$install" "sudo env WP_PHASE=$phase WP_POSTS=$posts WP_SEED=$seed /data/wp/bin/wp-golden.sh 2>/tmp/wp-golden.err; rc=\$?; tail -c 1500 /tmp/wp-golden.err >&2; exit \$rc")
	;;
job-golden)
	# The build phase as a save-and-resume job (POST /job/<vm>): no network needed, more than 300 s of CPU in production.
	mem=${mem:-112}
	# No install command here: a job's script travels in one kwtty OPEN frame (at most 64 KiB), and the
	# base64 tar of the guest files does not fit. The apk/download /run/s installed them already.
	cmds=("sudo env WP_PHASE=build WP_POSTS=$posts WP_SEED=$seed /data/wp/bin/wp-golden.sh")
	;;
web-hooks)
	# The inbound-HTTP web kernel's hooks (/data/web/start.sh after boot, 120 s limit; /data/web/stop.sh at
	# idle stop), plus one foreground smoke test of wp-serve.sh (stack up, 7 warm requests, clean stop).
	mem=${mem:-96}; sw=$( [ "$swap" = 0 ] && echo 1024M || echo $swap )
	cmds=("$install" "sudo mkdir -p /data/web && echo 'WP_SWAP=$sw /data/wp/bin/wp-serve.sh' | sudo tee /data/web/start.sh && echo '/data/wp/bin/wp-stop.sh' | sudo tee /data/web/stop.sh" \
		"sudo env WP_SWAP=$sw WP_WARM_FG=1 /data/wp/bin/wp-serve.sh 2>&1 | tail -12; sudo /data/wp/bin/wp-stop.sh")
	;;
serve)
	mem=${mem:-96}
	cmds=("$install" "sudo env WP_SWAP=$( [ "$swap" = 0 ] && echo 1024M || echo $swap ) /data/wp/bin/wp-serve.sh")
	;;
bench)
	mem=${mem:-96}
	[ -z "$label" ] && label="m${mem}-s${swap}-c${conc}-n${n}"
	# The installed bench files are refreshed (a no-op on a golden built with the same files).
	cmds=("$install" "sudo env WP_SWAP=$swap WP_ZSWAP=$zswap WP_FPM=$fpm WP_BP=$bp WP_FLUSH=$flush WP_OPCACHE=$opc WP_JIT=$jit /data/wp/bin/wp-bench.sh --n $n --warm $warm --conc $conc --seed $seed --label $label 2>/tmp/wp-bench.err; rc=\$?; [ \$rc -eq 0 ] || tail -c 1500 /tmp/wp-bench.err; exit \$rc")
	;;
*) echo "wp-run: golden or bench" >&2; exit 2;;
esac
if [ "$kind" = job-golden ]; then
	body=$(node -e 'const [mem, ...cmds] = process.argv.slice(1); console.log(JSON.stringify({ memoryMiB: Number(mem), budgetMs: 240000, timeoutSec: 7200, maxHops: 30, outMax: 65536, cmds }))' "$mem" "${cmds[@]}")
else
	body=$(node -e 'const [mem, ...cmds] = process.argv.slice(1); console.log(JSON.stringify({ memoryMiB: Number(mem), timeoutSec: 3600, outMax: 65536, cmds }))' "$mem" "${cmds[@]}")
fi
if [ "$mode" = body ]; then echo "$body"; exit 0; fi

tok=${RUN_TOKEN:-}
[ -z "$tok" ] && [ -n "${TOKEN_FILE:-}" ] && tok=$(grep '^RUN_TOKEN=' "$TOKEN_FILE" | cut -d= -f2)
[ -n "$tok" ] || { echo "wp-run: set RUN_TOKEN or TOKEN_FILE" >&2; exit 2; }
reply=$(curl -sS --noproxy '*' -m 4000 -X POST "${BASE:-http://127.0.0.1:8931}/run/$vm" -H "authorization: Bearer $tok" -H 'content-type: application/json' --data "$body" | tr -d '\n')
[ -n "${SAVE_REPLY:-}" ] && printf '%s\n' "$reply" > "$SAVE_REPLY"
step=""
if [ "$kind" = golden ] && [ "$phase" != all ] && [ "$phase" != build ]; then step="golden-$phase"; fi
if [ "$kind" = serve ] || [ "$kind" = web-hooks ]; then step=$kind; fi
# The guest's JSON is the last line of the last command's output that starts with {"bench" or {"name".
printf '%s' "$reply" | node -e '
	let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
		let r; try { r = JSON.parse(s); } catch { console.log(JSON.stringify({ error: "bad reply", head: s.slice(0, 300) })); process.exit(1); }
		const last = (r.results || []).at(-1) || {};
		const line = String(last.out || "").split("\n").reverse().find((l) => l.startsWith("{\"bench\"") || l.startsWith("{\"name\""));
		let g = null; try { g = line ? JSON.parse(line) : null; } catch {}
		// golden --phase apk|download and serve print no JSON line: their result is the exit code and the output tail.
		if (!g && process.argv[2] !== "") g = { step: process.argv[2], ok: last.code === 0, out: String(last.out || "").slice(-600) };
		const host = { vm: process.argv[1], done: !!r.done, error: r.error || null, memoryMiB: r.memoryMiB, bootMs: r.bootMs, elapsedMs: r.elapsedMs,
			cmdMs: last.ms, code: last.code, mips: last.mips, rowsWritten: r.rowsWritten, rowsRead: r.rowsRead ?? null, synced: r.synced ?? null, disk: r.disk ?? null };
		if (!g) host.outTail = String(last.out || "").slice(-1500), host.console = String(r.console || "").slice(-1500);
		console.log(JSON.stringify({ ...(g || { error: "no guest JSON" }), host }));
		process.exit(g && r.done && last.code === 0 ? 0 : 1);
	});' "$vm" "$step"
