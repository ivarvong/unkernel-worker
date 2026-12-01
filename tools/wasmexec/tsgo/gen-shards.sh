#!/bin/sh
# gen-shards.sh K [bytes|dir] : split a TypeScript program into K tsconfig shards for split-check.sh.
# Run in the project root. env: TSC (command, default tsc), CFG (default tsconfig.json), PLAN (out dir, default .tsgo-split).
#
# The plan partitions every source file of the whole program (from `--listFilesOnly`, so files that are only imported,
# e.g. examples/ pulled in by a test, are owned too) outside node_modules. Each shard is `extends` of CFG with
# `files` = the files it owns + every global file (.d.ts scripts, `declare global`, `declare module "x"`, files with no
# import/export), so ambient declarations and augmentations are the same in every shard. Ownership decides which shard's
# diagnostics count for a file (split-check.sh). bytes: greedy balance on file bytes; dir: whole directories, greedy.
# POSIX sh + awk (bash 3.2, busybox ash).
set -eu
K=${1:?K}; MODE=${2:-bytes}; TSC=${TSC:-tsc}; CFG=${CFG:-tsconfig.json}; PLAN=${PLAN:-.tsgo-split}
case $MODE in bytes|dir) ;; *) echo "gen-shards: mode bytes|dir" >&2; exit 2 ;; esac
mkdir -p "$PLAN"; rm -f "$PLAN"/s*.json "$PLAN"/s*.own
here=$(pwd)
# shellcheck disable=SC2086
$TSC -p "$CFG" --listFilesOnly > "$PLAN/list.raw"
awk -v h="$here/" 'index($0, h) == 1 { f = substr($0, length(h) + 1); if (f !~ /(^|\/)node_modules\//) print f }' "$PLAN/list.raw" | LC_ALL=C sort -u > "$PLAN/files"
[ -s "$PLAN/files" ] || { echo "gen-shards: no project files in --listFilesOnly output" >&2; exit 2; }
# Global files: in every shard.
: > "$PLAN/globals"
while IFS= read -r f; do
	if grep -qE "^[[:space:]]*declare[[:space:]]+(global|module[[:space:]]+[\"'])" "$f" || ! grep -qE '^[[:space:]]*(import|export)([[:space:]]|[{*]|$)' "$f"; then
		echo "$f" >> "$PLAN/globals"
	fi
done < "$PLAN/files"
# file<TAB>bytes<TAB>group
while IFS= read -r f; do printf '%s\t%s\n' "$f" "$(wc -c < "$f" | tr -d ' ')"; done < "$PLAN/files" |
awk -F'\t' -v k="$K" -v mode="$MODE" -v plan="$PLAN" -v cfg="$CFG" '
	FILENAME != "-" { glob[$1] = 1; next }
	{ n = split($1, p, "/"); g = (mode == "dir") ? (n > 2 ? p[1] "/" p[2] : p[1]) : $1
	  if (!(g in gb)) order[++ng] = g; gb[g] += $2; members[g] = members[g] "\n" $1 }
	END {
		# greedy: largest group first onto the lightest shard
		for (i = 1; i <= ng; i++) for (j = i + 1; j <= ng; j++) if (gb[order[j]] > gb[order[i]]) { t = order[i]; order[i] = order[j]; order[j] = t }
		for (s = 1; s <= k; s++) load[s] = 0
		for (i = 1; i <= ng; i++) { b = 1; for (s = 2; s <= k; s++) if (load[s] < load[b]) b = s; load[b] += gb[order[i]]; own[b] = own[b] members[order[i]] }
		up = cfg; gsub(/[^\/]+/, "..", up); nup = split(plan, q, "/"); rel = ""; for (i = 1; i <= nup; i++) rel = rel "../"
		for (s = 1; s <= k; s++) {
			js = plan "/s" s ".json"; ow = plan "/s" s ".own"; printf "" > ow
			printf "{\"extends\":\"%s%s\",\"include\":[],\"files\":[", rel, cfg > js; sep = ""
			for (gf in glob) { printf "%s\"%s%s\"", sep, rel, gf > js; sep = "," }
			m = split(own[s], fs, "\n")
			for (i = 1; i <= m; i++) if (fs[i] != "") { print fs[i] > ow; if (!(fs[i] in glob)) { printf "%s\"%s%s\"", sep, rel, fs[i] > js; sep = "," } }
			print "]}" > js; close(js); close(ow)
			printf "s%d\t%d bytes\n", s, load[s] > "/dev/stderr"
		}
	}' "$PLAN/globals" -
echo "$K" > "$PLAN/k"
echo "gen-shards: $(wc -l < "$PLAN/files" | tr -d ' ') files, $(wc -l < "$PLAN/globals" | tr -d ' ') global, $K shards ($MODE) in $PLAN" >&2
