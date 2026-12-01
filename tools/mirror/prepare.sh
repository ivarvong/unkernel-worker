#!/bin/sh
# SPDX-License-Identifier: MIT
# Prepare a static git mirror and publish it through the mirror upload sink (src/mirror.ts).
#   prepare.sh <source-url> <host>/<org>/<repo> [workdir]
# Env: MIRROR_TOKEN (required), SINK (default http://192.0.2.82, the guest's sink), GIT (default git).
# Steps: bare clone of branches and tags (or fetch into an existing mirror), repack, update-server-info, bundle, upload.
# Publish order: immutable files (packs, bundle) first, then objects/info/packs, packed-refs, info/refs, HEAD,
# manifest.json. A reader never sees refs that point at a pack that is not there yet.
# Incremental: a second run fetches into the same mirror, packs only the new objects (repack -d without -a),
# and uploads only packs the previous run has not uploaded (uploaded.txt in the workdir).
set -eu
src=$1; name=$2; wd=${3:-$HOME/mirror-work/$(echo "$name" | tr / _)}
: "${MIRROR_TOKEN:?}"; SINK=${SINK:-http://192.0.2.82}; GIT=${GIT:-git}
case "$name" in */*/*) ;; *) echo "name: <host>/<org>/<repo>" >&2; exit 2 ;; esac
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
size() { wc -c < "$1" | tr -d ' '; }
now() { date +%s; }
t0=$(now); mkdir -p "$wd"; repo=$wd/repo.git; up=$wd/uploaded.txt; touch "$up"; bytes=0; files=0
step() { echo "step $1 $(( $(now) - $2 ))s"; }
put() { # put <local file> <mirror path>
	s=$(sha256 "$1"); n=$(size "$1")
	r=$(curl -sS --fail-with-body -T "$1" -H "x-mirror-token: $MIRROR_TOKEN" -H "x-sha256: $s" "$SINK/$name.git/$2") || { echo "upload $2 failed: $r" >&2; exit 1; }
	echo "put $2 $n $s"; bytes=$((bytes + n)); files=$((files + 1))
}
t=$(now)
if [ -d "$repo" ]; then mode=fetch; $GIT -C "$repo" remote set-url origin "$src"; $GIT -C "$repo" fetch --prune --quiet origin
else mode=clone; $GIT init --bare --quiet "$repo"; $GIT -C "$repo" remote add origin "$src"
	# Branches and tags only, not a full --mirror: GitHub's refs/pull/* would make every dumb clone probe
	# (one request each) and download ~1000 more tips.
	$GIT -C "$repo" config remote.origin.fetch '+refs/heads/*:refs/heads/*'
	$GIT -C "$repo" config --add remote.origin.fetch '+refs/tags/*:refs/tags/*'
	$GIT -C "$repo" fetch --prune --quiet origin
	$GIT -C "$repo" symbolic-ref HEAD "$($GIT -C "$repo" ls-remote --symref origin HEAD | sed -n 's/^ref: \(refs\/heads\/[^[:space:]]*\).*/\1/p')"; fi
step "$mode" "$t"
t=$(now)
# First run: one pack (-a), deltas reused from the transfer (no -f: a full delta search is the expensive part).
# Refresh: pack the new objects only (no -a), so existing packs keep their names and clients keep their caches.
if [ "$mode" = clone ]; then $GIT -C "$repo" repack -a -d -q; else $GIT -C "$repo" repack -d -q; fi
$GIT -C "$repo" pack-refs --all
$GIT -C "$repo" update-server-info
step repack "$t"
t=$(now)
b=$wd/all.bundle; $GIT -C "$repo" bundle create "$b" --all 2>/dev/null
bs=$(sha256 "$b")
step bundle "$t"
t=$(now)
for idx in "$repo"/objects/pack/pack-*.idx; do
	p=${idx%.idx}; base=$(basename "$p")
	grep -qx "$base" "$up" && continue
	put "$p.pack" "objects/pack/$base.pack"; put "$idx" "objects/pack/$base.idx"; echo "$base" >> "$up"
done
grep -qx "bundle-$bs" "$up" || { put "$b" "bundles/$bs.bundle"; echo "bundle-$bs" >> "$up"; }
step upload-immutable "$t"
t=$(now)
heads=$($GIT -C "$repo" for-each-ref --format='"%(refname)":"%(objectname)"' | paste -sd, -)
packs=$(for i in "$repo"/objects/pack/pack-*.pack; do printf '{"name":"%s","bytes":%s,"sha256":"%s"},' "$(basename "$i")" "$(size "$i")" "$(sha256 "$i")"; done | sed 's/,$//')
count=$($GIT -C "$repo" count-objects -v | sed -n 's/^in-pack: //p')
printf '{"source":"%s","name":"%s","preparedAt":"%s","objects":%s,"packs":[%s],"bundle":{"sha256":"%s","bytes":%s},"refs":{%s}}\n' \
	"$src" "$name" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$count" "$packs" "$bs" "$(size "$b")" "$heads" > "$wd/manifest.json"
put "$repo/objects/info/packs" objects/info/packs
put "$repo/packed-refs" packed-refs
put "$repo/info/refs" info/refs
put "$repo/HEAD" HEAD
put "$wd/manifest.json" manifest.json
step upload-pointers "$t"
echo "done mode=$mode objects=$count files=$files bytes=$bytes bundle=$bs total=$(( $(now) - t0 ))s"
