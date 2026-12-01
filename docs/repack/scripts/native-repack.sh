#!/bin/bash
# Native clone + repack of cloudflare/workerd with the same pack.* knobs as the guest.
set -euo pipefail
ROOT=/workspace/unkernel-wp/out/repack
NATIVE="$ROOT/native"
LOG="$ROOT/logs/native.log"
REPO="$NATIVE/workerd"
mkdir -p "$NATIVE" "$ROOT/logs"
export GIT_TERMINAL_PROMPT=0
exec > >(tee -a "$LOG") 2>&1
now() { date +%s; }
now_iso() { date -Iseconds; }
echo "NATIVE_START t=$(now) iso=$(now_iso) tz=America/New_York"

git config --global --get pack.threads || true

if [ ! -f "$NATIVE/clone.done" ]; then
  rm -rf "$REPO"
  t0=$(now)
  echo "CLONE_START t=$t0 iso=$(now_iso)"
  git clone --progress https://github.com/cloudflare/workerd.git "$REPO"
  t1=$(now)
  echo "CLONE_OK sec=$((t1-t0)) iso=$(now_iso)"
  echo "$((t1-t0))" > "$NATIVE/clone.sec"
  echo full > "$NATIVE/clone.mode"
  git -C "$REPO" count-objects -vH | tee "$NATIVE/count-after-clone.txt"
  git -C "$REPO" rev-parse --is-shallow-repository | tee "$NATIVE/shallow.txt"
  git -C "$REPO" rev-list --count HEAD | tee "$NATIVE/commits.txt"
  du -sh "$REPO" "$REPO/.git" | tee "$NATIVE/du-after-clone.txt"
  ls -lh "$REPO/.git/objects/pack/" | tee "$NATIVE/packs-after-clone.txt"
  touch "$NATIVE/clone.done"
else
  echo "CLONE_SKIP sec=$(cat "$NATIVE/clone.sec")"
fi

do_repack() {
  label="$1"
  shift
  if [ -f "$NATIVE/${label}.done" ]; then
    echo "REPACK_SKIP label=$label"
    return 0
  fi
  t0=$(now)
  echo "REPACK_START label=$label t=$t0 iso=$(now_iso) args=$*"
  set +e
  git -C "$REPO" \
    -c pack.threads=1 \
    -c pack.windowMemory=16m \
    -c pack.deltaCacheSize=8m \
    repack "$@"
  rc=$?
  set -e
  t1=$(now)
  echo "REPACK_END label=$label sec=$((t1-t0)) rc=$rc iso=$(now_iso)"
  echo "$((t1-t0))" > "$NATIVE/${label}.sec"
  echo "$rc" > "$NATIVE/${label}.rc"
  git -C "$REPO" count-objects -vH | tee "$NATIVE/count-after-${label}.txt"
  ls -lh "$REPO/.git/objects/pack/" | tee "$NATIVE/packs-after-${label}.txt"
  du -sh "$REPO/.git" | tee "$NATIVE/du-after-${label}.txt"
  if [ "$rc" -eq 0 ]; then
    touch "$NATIVE/${label}.done"
    return 0
  fi
  return "$rc"
}

do_repack standard -a -d
if [ -f "$NATIVE/standard.done" ]; then
  do_repack aggressive -a -d -f --depth=50 --window=250 || echo "AGGRESSIVE_FAILED rc=$(cat "$NATIVE/aggressive.rc")"
fi
echo "NATIVE_DONE iso=$(now_iso) clone=$(cat "$NATIVE/clone.sec") standard=$(cat "$NATIVE/standard.sec") aggressive=$(cat "$NATIVE/aggressive.sec" 2>/dev/null || echo na)"
