#!/bin/bash
# SPDX-License-Identifier: MIT
# bench.sh <step>: the measurements in README.md. Results go to $WORK/results (WORK defaults to ./work).
#   oomtest          malloc 1 MiB until NULL inside the 64 MiB-capped wasm (proves the cap is enforced)
#   real             commander.js, undici, zstd: native + wasm repack, stock git repack, verify-pack, fsck --full
#   big <name>       phased wasm repack of $WORK/<name>.git (mkbig.sh): plan, 8 processes x 32 buckets, assemble
#   negative         flip one bit in the undici output pack, then one in its idx CRC table: verify-pack must fail
# Needs build.sh first. macOS /usr/bin/time -l reports max RSS; on Linux use GNU time -v instead.
set -uo pipefail
E=$(cd "$(dirname "$0")" && pwd); WORK=${WORK:-$E/work}; R=$WORK/results; mkdir -p "$R"
export REPACK64_ROOT=$WORK
WASM="node --no-warnings $E/run-wasm.mjs $E/build/repack64.wasm"

# repo <name> <git dir> <native|wasm>: repack64 all, then verify-pack and fsck --full on a repo holding only our pack
repo() {
  local n=$1 g=$2 m=$3 o=$R/$1.$3 wk=$WORK/$1.work.$3 out=$WORK/$1.out.$3 cmd pk f
  rm -rf "$wk" "$out"; mkdir -p "$wk" "$out"
  if [ "$m" = native ]; then cmd="$E/build/repack64"; else cmd=$WASM; fi
  /usr/bin/time -l $cmd all "$g/objects/pack" "$wk" "$out" > "$o.out" 2> "$o.err"; echo "rc=$?" >> "$o.err"
  pk=$(cat "$o.out"); ls -l "$out" >> "$o.err"
  git verify-pack -v "$out/$pk.idx" > "$o.vp" 2>&1; echo "verify-pack rc=$?" >> "$o.err"; tail -3 "$o.vp" >> "$o.err"
  f=$WORK/$n.fsck.$m; rm -rf "$f"; mkdir -p "$f/objects/pack" "$f/objects/info"
  cp -R "$g/HEAD" "$g/config" "$g/refs" "$f/"; [ -f "$g/packed-refs" ] && cp "$g/packed-refs" "$f/"
  cp "$out/$pk".* "$f/objects/pack/"
  git --git-dir="$f" fsck --full --no-dangling > "$o.fsck" 2>&1; echo "fsck rc=$? lines=$(wc -l < "$o.fsck")" >> "$o.err"
  git --git-dir="$f" count-objects -v >> "$o.err"; rm -rf "$f" "$wk"
}

case ${1:-} in
oomtest) $WASM oomtest 2>&1 | tee "$R/oomtest.txt" ;;
real)
  for r in commander:tj/commander.js undici:nodejs/undici zstd:facebook/zstd; do
    n=${r%%:*}; g=$WORK/$(echo "${r#*:}" | tr / _).git
    [ -d "$g" ] || git clone -q --bare "https://github.com/${r#*:}" "$g"
    repo "$n" "$g" native; repo "$n" "$g" wasm
    c=$WORK/$n.stock; rm -rf "$c"; cp -R "$g" "$c"
    ( cd "$c" && /usr/bin/time -l git -c pack.threads=1 repack -a -d -f --window=10 --depth=50 -q ) > "$R/$n.stock.err" 2>&1
    ls -l "$c"/objects/pack/*.pack >> "$R/$n.stock.err"; rm -rf "$c"
    git --git-dir="$g" fsck --full --no-dangling > "$R/$n.orig.fsck" 2>&1; echo "orig fsck rc=$?" >> "$R/$n.stock.err"
    echo "$n: native $(cat "$R/$n.native.out") wasm $(cat "$R/$n.wasm.out") (same name = byte-identical)"
    ( cd "$R" && grep -H 'rc=\|peak=' "$n".*.err )
  done ;;
big)
  n=$2; g=$WORK/$n.git; o=$R/$n.big; wk=$WORK/$n.work; out=$WORK/$n.out
  rm -rf "$wk" "$out"; mkdir -p "$wk" "$out"
  { echo "input:"; ls -l "$g/objects/pack"; du -sk "$g/objects"; } > "$o.summary"
  /usr/bin/time -l $WASM plan "$g/objects/pack" "$wk" > "$o.plan.out" 2> "$o.plan.err"; echo "plan rc=$?" >> "$o.summary"
  t0=$(date +%s); pids=""
  for i in 0 1 2 3 4 5 6 7; do
    /usr/bin/time -l $WASM bucket "$wk" $((i*32)) $((i*32+32)) > "$o.bucket$i.out" 2> "$o.bucket$i.err" & pids="$pids $!"
  done
  for p in $pids; do wait "$p"; echo "bucket rc=$?" >> "$o.summary"; done
  echo "bucket phase wall_s=$(( $(date +%s) - t0 )) (8 procs x 32 buckets)" >> "$o.summary"
  /usr/bin/time -l $WASM assemble "$wk" "$out" > "$o.asm.out" 2> "$o.asm.err"; echo "assemble rc=$?" >> "$o.summary"
  cat "$wk"/buckets-*.tsv > "$o.buckets.tsv"; rm -rf "$wk"
  pk=$(cat "$o.asm.out"); ls -l "$out" >> "$o.summary"
  ( time git verify-pack -v "$out/$pk.idx" > "$o.vp" 2>&1; echo "verify-pack rc=$?" ) >> "$o.summary" 2>&1
  tail -4 "$o.vp" >> "$o.summary"; shasum -a 256 "$out/$pk.pack" "$out/$pk.idx" >> "$o.summary"
  f=$WORK/$n.fsck; rm -rf "$f"; mkdir -p "$f/objects/pack" "$f/objects/info"; cp -R "$g/HEAD" "$g/config" "$g/refs" "$f/"
  ln "$out/$pk.pack" "$out/$pk.idx" "$f/objects/pack/"
  ( time git --git-dir="$f" fsck --full --no-dangling > "$o.fsck" 2>&1; echo "fsck rc=$? lines=$(wc -l < "$o.fsck")" ) >> "$o.summary" 2>&1
  git --git-dir="$f" count-objects -v >> "$o.summary"; rm -rf "$f"
  grep 'rc=\|wall_s' "$o.summary"; grep -h 'peak=' "$o".*.err ;;
negative)
  o=$WORK/undici.out.wasm; pk=$(ls "$o"/*.pack); d=$WORK/neg; rm -rf "$d"; mkdir -p "$d"
  python3 - "$pk" "$d" <<'EOF' 2>&1 | tee "$R/negative.txt"
import os, shutil, subprocess, sys
pk, d = sys.argv[1], sys.argv[2]
base = os.path.join(d, os.path.basename(pk)[:-5])
def run(what, path, off):
    shutil.copy(pk, base + '.pack'); shutil.copy(pk[:-5] + '.idx', base + '.idx')
    with open(path, 'r+b') as f:
        f.seek(off); b = f.read(1)[0]; f.seek(off); f.write(bytes([b ^ 1]))
    print(f'{what}: flip offset {off} byte {b:#04x} -> {b ^ 1:#04x}')
    p = subprocess.run(['git', 'verify-pack', base + '.idx'], capture_output=True, text=True)
    print((p.stdout + p.stderr).replace(d, '$WORK/neg').strip()); print(f'verify-pack rc={p.returncode}')
    return p.returncode
n = int.from_bytes(open(pk[:-5] + '.idx', 'rb').read()[8 + 255 * 4:8 + 256 * 4], 'big')
a = run('pack', base + '.pack', os.path.getsize(pk) // 2)
b = run('idx crc', base + '.idx', 8 + 1024 + 20 * n + 4 * (n // 2))
sys.exit(0 if a != 0 and b != 0 else 1)
EOF
  rc=${PIPESTATUS[0]}; rm -rf "$d"; echo "negative test: $([ "$rc" = 0 ] && echo PASS || echo FAIL)"; exit "$rc" ;;
*) sed -n '3,8p' "$0"; exit 2 ;;
esac
