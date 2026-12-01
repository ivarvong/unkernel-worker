#!/bin/bash
set -euo pipefail
ROOT=/workspace/unkernel-wp/out/repack
DIR="$ROOT/native-filter"
LOG="$ROOT/logs/native-filter.log"
REPO="$DIR/workerd"
mkdir -p "$DIR" "$ROOT/logs"
export GIT_TERMINAL_PROMPT=0
exec > >(tee -a "$LOG") 2>&1
now() { date +%s; }
now_iso() { date -Iseconds; }
echo "NATIVE_FILTER_START t=$(now) iso=$(now_iso) tz=America/New_York"
if [ ! -f "$DIR/clone.done" ]; then
  rm -rf "$REPO"
  t0=$(now)
  echo "CLONE_START t=$t0 iso=$(now_iso) mode=filter=blob:none"
  git clone --filter=blob:none --progress https://github.com/cloudflare/workerd.git "$REPO"
  t1=$(now)
  echo "CLONE_OK sec=$((t1-t0)) iso=$(now_iso)"
  echo "$((t1-t0))" > "$DIR/clone.sec"
  echo "filter=blob:none" > "$DIR/clone.mode"
  git -C "$REPO" count-objects -vH | tee "$DIR/count-after-clone.txt"
  git -C "$REPO" rev-parse --is-shallow-repository | tee "$DIR/shallow.txt"
  git -C "$REPO" rev-list --count HEAD | tee "$DIR/commits.txt"
  du -sh "$REPO" "$REPO/.git" | tee "$DIR/du-after-clone.txt"
  ls -lh "$REPO/.git/objects/pack/" | tee "$DIR/packs-after-clone.txt"
  touch "$DIR/clone.done"
else
  echo "CLONE_SKIP sec=$(cat "$DIR/clone.sec")"
fi
do_repack() {
  label="$1"; shift
  if [ -f "$DIR/${label}.done" ]; then echo "REPACK_SKIP label=$label"; return 0; fi
  t0=$(now)
  echo "REPACK_START label=$label t=$t0 iso=$(now_iso) args=$*"
  set +e
  git -C "$REPO" -c pack.threads=1 -c pack.windowMemory=16m -c pack.deltaCacheSize=8m repack "$@"
  rc=$?
  set -e
  t1=$(now)
  echo "REPACK_END label=$label sec=$((t1-t0)) rc=$rc iso=$(now_iso)"
  echo "$((t1-t0))" > "$DIR/${label}.sec"
  echo "$rc" > "$DIR/${label}.rc"
  git -C "$REPO" count-objects -vH | tee "$DIR/count-after-${label}.txt"
  ls -lh "$REPO/.git/objects/pack/" | tee "$DIR/packs-after-${label}.txt"
  du -sh "$REPO/.git" | tee "$DIR/du-after-${label}.txt"
  if [ "$rc" -eq 0 ]; then touch "$DIR/${label}.done"; return 0; fi
  return "$rc"
}
do_repack standard -a -d
if [ -f "$DIR/standard.done" ]; then
  do_repack aggressive -a -d -f --depth=50 --window=250 || echo "AGGRESSIVE_FAILED rc=$(cat "$DIR/aggressive.rc")"
fi
echo "NATIVE_FILTER_DONE iso=$(now_iso) clone=$(cat "$DIR/clone.sec") standard=$(cat "$DIR/standard.sec") aggressive=$(cat "$DIR/aggressive.sec" 2>/dev/null || echo na)"
