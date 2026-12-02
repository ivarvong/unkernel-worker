#!/bin/sh
# split-check.sh [tsc args...] : typecheck a project as the K shards of a gen-shards.sh plan, all at once, one tsc
# process per shard, and print the union of their diagnostics. Run in the project root.
# env: TSC (command, default tsc; e.g. "kwrun tsgo.wasm"), CFG (default tsconfig.json), PLAN (default .tsgo-split).
#
# Each shard's output counts only for the files that shard owns (files of the plan); diagnostics for files no shard
# owns and file-less ones are kept from every shard. Output: those diagnostics, multi-line ones kept whole, sorted
# (LC_ALL=C) and de-duplicated; compare with `tsc -p . | <same sort>`. Exit: 0 clean; the shards' highest exit code
# (1 or 2) when there are diagnostics; 3 incomplete (a shard died: exit code not 0-2, anything on stderr, or a line
# that is not a diagnostic; or a shard failed with no diagnostic left after filtering); 4 the plan is stale (a root
# file of CFG that the plan does not own, or a plan file that is gone: run gen-shards.sh again). POSIX sh + awk (bash 3.2, busybox ash).
set -u
TSC=${TSC:-tsc}; CFG=${CFG:-tsconfig.json}; PLAN=${PLAN:-.tsgo-split}
[ -s "$PLAN/k" ] || { echo "split-check: no plan in $PLAN (run gen-shards.sh)" >&2; exit 4; }
K=$(cat "$PLAN/k"); R=$PLAN/run; rm -rf "$R"; mkdir -p "$R"
# Stale plan: every root of CFG must be owned (cheap: --showConfig builds no program).
# shellcheck disable=SC2086
$TSC -p "$CFG" --showConfig > "$R/config" 2> "$R/config.err" || { cat "$R/config.err" >&2; exit 3; }
awk '/^    "files": \[/ { on = 1; next } on && /^    \]/ { on = 0 } on { s = $0; sub(/^ *"(\.\/)?/, "", s); sub(/",?$/, "", s); print s }' "$R/config" | LC_ALL=C sort -u > "$R/roots"
cat "$PLAN"/s*.own | LC_ALL=C sort -u > "$R/owned"
if [ -n "$(LC_ALL=C comm -23 "$R/roots" "$R/owned" | head -1)" ]; then
	echo "split-check: plan is stale, not owned: $(LC_ALL=C comm -23 "$R/roots" "$R/owned" | head -5 | tr '\n' ' ')" >&2; exit 4
fi
while IFS= read -r f; do [ -f "$f" ] || { echo "split-check: plan is stale, missing: $f" >&2; exit 4; }; done < "$PLAN/files"
# NOCHECK=1 (default): each shard runs in its own copy of the project (node_modules linked) in which every file it does
# not own starts with `// @ts-nocheck`, so the shard type-checks only its own files (tsc checks every file of a program,
# and most shards' programs hold most of the project); types of the other files are still computed when used.
here=$(pwd); i=1; t0=$(date +%s)
while [ "$i" -le "$K" ]; do
	d=.; if [ "${NOCHECK:-1}" = 1 ]; then
		d=$R/t$i; mkdir -p "$d/$PLAN"
		# hard links (cheap; a symlink would make tsc print the target's path); the files that change are rewritten
		for e in * .[!.]*; do case $e in node_modules|.git|"${PLAN%%/*}"|'*'|'.[!.]*') ;; *) cp -Rl "$e" "$d/" 2>/dev/null || cp -R "$e" "$d/" ;; esac; done
		[ -e node_modules ] && ln -s "$here/node_modules" "$d/node_modules"
		cp "$PLAN/s$i.json" "$d/$PLAN/"
		LC_ALL=C sort "$PLAN/s$i.own" | LC_ALL=C comm -23 "$PLAN/files" - | while IFS= read -r f; do
			rm -f "$d/$f"; awk 'NR == 1 && /^#!/ { print; print "// @ts-nocheck"; next } NR == 1 { print "// @ts-nocheck" } { print }' "$f" > "$d/$f"
		done
	fi
	echo "$d" > "$R/s$i.dir"
	i=$((i + 1))
done
# A shard is incomplete when its exit code is not 0-2, it wrote to stderr, or a line is not a diagnostic (a crash, a
# memory kill of its isolate). RETRIES (default 2): incomplete shards run again (together); a rerun's output replaces the failed one's.
# shellcheck disable=SC2086
run() { n=$1; shift; ( cd "$(cat "$R/s$n.dir")" && s=$(date +%s); $TSC -p "$PLAN/s$n.json" "$@" > "$here/$R/s$n.out" 2> "$here/$R/s$n.err"; echo $? > "$here/$R/s$n.rc"; echo "$s $(date +%s)" > "$here/$R/s$n.t" ); }
ok() { c=$(cat "$R/s$1.rc"); [ "$c" -le 2 ] && [ ! -s "$R/s$1.err" ] && ! grep -qvE '^([^ ].*\([0-9]+,[0-9]+\): |error |[[:space:]])' "$R/s$1.out"; }
todo=$(i=1; while [ "$i" -le "$K" ]; do printf '%s ' "$i"; i=$((i + 1)); done); try=0
while [ -n "$todo" ]; do
	# JOBS (default K): at most JOBS shards at a time (a batch of JOBS, then the next batch)
	n=0; for i in $todo; do run "$i" "$@" & n=$((n + 1)); [ "$n" -lt "${JOBS:-$K}" ] || { wait; n=0; }; done
	wait
	left=
	for i in $todo; do
		t=$(cat "$R/s$i.t")
		echo "split-check: s$i try=$try rc=$(cat "$R/s$i.rc") secs=$(( ${t#* } - ${t% *} )) lines=$(wc -l < "$R/s$i.out" | tr -d ' ') stderr=$(wc -c < "$R/s$i.err" | tr -d ' ')B" >&2
		ok "$i" || { left="$left$i "; head -c 300 "$R/s$i.err" >&2; }
	done
	todo=$left; try=$((try + 1))
	[ -z "$todo" ] || [ "$try" -le "${RETRIES:-2}" ] || break
done
rc=0; i=1
while [ "$i" -le "$K" ]; do c=$(cat "$R/s$i.rc"); [ "$c" -gt "$rc" ] && [ "$c" -le 2 ] && rc=$c; i=$((i + 1)); done
bad=0; [ -z "$todo" ] || bad=1
echo "split-check: $K shards in $(( $(date +%s) - t0 )) s" >&2
[ "$bad" -eq 0 ] || { echo "split-check: incomplete" >&2; exit 3; }
# Union: a record = a header line + its indented continuation lines, joined with \001 for the sort.
i=1
while [ "$i" -le "$K" ]; do
	awk -v me="s$i" '
		FILENAME ~ /\.own$/ { n = FILENAME; sub(/^.*\//, "", n); sub(/\.own$/, "", n); owner[$0] = n; next }
		function flush() { if (rec != "" && keep) print rec; rec = "" }
		/^[[:space:]]/ { if (rec != "") rec = rec "\001" $0; next }
		{ flush(); rec = $0; f = $0; keep = 1
		  if (match(f, /\([0-9]+,[0-9]+\): /)) { f = substr(f, 1, RSTART - 1); keep = !(f in owner) || owner[f] == me } }
		END { flush() }' "$PLAN"/s*.own "$R/s$i.out"
	i=$((i + 1))
done | LC_ALL=C sort -u > "$R/union"
tr '\001' '\n' < "$R/union"
if [ -s "$R/union" ]; then exit "$rc"; fi
[ "$rc" -eq 0 ] || { echo "split-check: a shard failed but no diagnostic is left after filtering" >&2; exit 3; }
exit 0
