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
	# shellcheck disable=SC2086
	( cd "$d" && s=$(date +%s); $TSC -p "$PLAN/s$i.json" "$@" > "$here/$R/s$i.out" 2> "$here/$R/s$i.err"; echo $? > "$here/$R/s$i.rc"; echo "$s $(date +%s)" > "$here/$R/s$i.t" ) &
	i=$((i + 1))
done
wait
rc=0; bad=0; i=1
while [ "$i" -le "$K" ]; do
	c=$(cat "$R/s$i.rc"); t=$(cat "$R/s$i.t")
	junk=$(grep -cvE '^([^ ].*\([0-9]+,[0-9]+\): |error |[[:space:]])' "$R/s$i.out")
	echo "split-check: s$i rc=$c secs=$(( ${t#* } - ${t% *} )) lines=$(wc -l < "$R/s$i.out" | tr -d ' ') stderr=$(wc -c < "$R/s$i.err" | tr -d ' ')B" >&2
	if [ "$c" -gt 2 ] || [ -s "$R/s$i.err" ] || [ "$junk" -ne 0 ]; then bad=1; head -c 600 "$R/s$i.err" >&2; fi
	[ "$c" -gt "$rc" ] && [ "$c" -le 2 ] && rc=$c
	i=$((i + 1))
done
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
