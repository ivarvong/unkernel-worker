#!/bin/bash
# local.sh <repo-dir-name> <native|wasm> [tag]: repack64 all + verify-pack + fsck --full; results in $W/local/<name>.<mode>.<tag>.*
set -uo pipefail
# W: scratch dir holding repos/<name>.git (required); E: experiments/repack64 of this checkout
W=${R64_LOCAL:?set R64_LOCAL to a scratch dir with repos/<name>.git}; export TMPDIR=$W/tmp
E=$(cd "$(dirname "$0")/../.." && pwd)
n=$1; m=$2; t=${3:-nh}; g=$W/repos/$n.git; g=$(cd "$g" && pwd -P); o=$W/local/$n.$m.$t; wk=$W/local/wk.$n.$m; out=$W/local/out.$n.$m
rm -rf "$wk" "$out"; mkdir -p "$wk" "$out"
if [ "$m" = native ]; then cmd="$E/build/repack64"; else cmd="node --no-warnings $E/run-wasm.mjs $E/build/repack64.min.wasm"; fi
REPACK64_ROOT=$HOME /usr/bin/time -l $cmd all "$g/objects/pack" "$wk" "$out" > "$o.out" 2> "$o.err"; echo "rc=$?" >> "$o.err"
pk=$(cat "$o.out"); ls -l "$out" >> "$o.err"
git verify-pack -v "$out/$pk.idx" > "$o.vp" 2>&1; echo "verify-pack rc=$?" >> "$o.err"; tail -3 "$o.vp" >> "$o.err"; rm -f "$o.vp"
f=$W/local/fsck.$n.$m; rm -rf "$f"; mkdir -p "$f/objects/pack" "$f/objects/info"
cp -R "$g/HEAD" "$g/config" "$g/refs" "$f/"; [ -f "$g/packed-refs" ] && cp "$g/packed-refs" "$f/"
cp "$out/$pk".* "$f/objects/pack/"
git --git-dir="$f" fsck --full --no-dangling > "$o.fsck" 2>&1; echo "fsck rc=$? lines=$(wc -l < "$o.fsck")" >> "$o.err"
rm -rf "$f" "$wk"
grep -E "^(plan|names|buckets|assemble|wasm|rc=|verify|fsck)|maximum resident|real" "$o.err"; ls -l "$out"/*.pack | awk '{print "pack_bytes", $5}'
